import { createHash, randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type { attachWebsocketServer } from "@vlcn.io/ws-server";
import { DATABASE_ROOM, SCHEMA_NAME } from "../schema.js";
import { MAX_ARTICLE_TEXT, savedArticleText } from "./article-text.js";
import { MAX_HTML_BYTES } from "./article-html.js";
import type { LinkArticleResult } from "./contracts.js";
import type { ResolvedArticle } from "./link-title.js";

type Link = { id: string; content: string | null; title: string | null; article_text: string | null };
type RichArticle = { article_text: string; html: string };
const MAX_ARTICLE_TOKENS = 8;
const ARTICLE_TOKEN_TTL = 5 * 60 * 1000;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

// The resolver sanitizes markup. Do not retain unpaired or oversized copies.
function richArticle({ article_text, article_html }: ResolvedArticle): RichArticle | null {
  if (!article_text?.trim() || article_text.length > MAX_ARTICLE_TEXT || article_text.includes("\0") ||
      !article_html?.trim() || Buffer.byteLength(article_html) > MAX_HTML_BYTES) return null;
  return { article_text, html: article_html };
}

export function articleTokens() {
  const tokens = new Map<string, RichArticle & { url: string; expires: number }>();
  function prune(now: number) {
    for (const [token, entry] of tokens) {
      if (entry.expires <= now) tokens.delete(token);
    }
  }
  return {
    preview(url: string, result: ResolvedArticle): LinkArticleResult {
      const now = Date.now();
      prune(now);
      const { title, article_text } = result;
      const rich = richArticle(result);
      if (!rich) return { title, article_text };
      if (tokens.size >= MAX_ARTICLE_TOKENS) tokens.delete(tokens.keys().next().value!);
      const articleToken = randomUUID();
      tokens.set(articleToken, { ...rich, url, expires: now + ARTICLE_TOKEN_TTL });
      return { title, article_text, articleToken, articleHtmlHash: hash(rich.html) };
    },
    html(token: string, url: string, copy: string) {
      prune(Date.now());
      const entry = tokens.get(token);
      return entry?.url === url && entry.article_text === copy ? entry.html : undefined;
    },
  };
}

// Detail reads and conditional writes run inside the caller's transaction. Include
// the native copy in the comparison without exposing HTML to the browser.
export function articleSnapshot(db: Database.Database, link: Link) {
  const { html, recipe } = db.prepare("SELECT article_html AS html, recipe_json AS recipe FROM sync_items WHERE id=?")
    .get(link.id) as { html: string | null; recipe: string | null };
  const revision = hash(JSON.stringify([
    link.id, link.content, link.title, link.article_text, html, recipe,
  ]));
  return { revision, html, recipe };
}

export function articleDetail(db: Database.Database, link: Link) {
  const { revision, html, recipe } = articleSnapshot(db, link);
  return {
    articleRevision: revision,
    ...(html ? { articleHasHtml: true as const, articleHtmlHash: hash(html) } : {}),
    ...(recipe ? { articleHasRecipe: true as const } : {}),
    // Match Android's HTML-first reader if offline peers updated the two
    // replicated fields independently. Never send markup to the browser.
    article_text: (html && savedArticleText(html)) || link.article_text || null,
  };
}

// Background enrichment is best-effort. The new link is already committed and
// usable even if the process is stopped, all fetch slots are busy, or a site fails.
export function articleJobs(
  cache: ReturnType<typeof attachWebsocketServer>,
  notify: () => void,
  resolve: (url: string) => Promise<ResolvedArticle>,
) {
  const pending = new Set<string>();
  const writes = new Set<Promise<void>>();
  let closing = false;

  async function fetchAndSave(id: string, url: string, title: string | null) {
    const result = await resolve(url);
    if (closing) return;
    // Respect the visible tab title provided by Firefox and any later edits.
    const headline = !title?.trim() || title === url.slice(0, 500) ? result.title : null;
    if (!headline && !result.article_text) return;
    const html = richArticle(result)?.html ?? null;
    const write = cache.use(DATABASE_ROOM, SCHEMA_NAME, async peer => {
      const db = peer.getDB();
      // Single atomic statement: never revive a deleted link, attach an old
      // article to a changed URL, or replace a new native/explicitly fetched copy.
      const { changes } = db.prepare(`UPDATE sync_items
        SET title=coalesce(?,title), article_text=?, article_html=?
        WHERE id=? AND type='url' AND content=? AND title IS ?
          AND article_text IS NULL AND article_html IS NULL`).run(headline, result.article_text, html, id, url, title);
      if (changes) notify();
    });
    writes.add(write);
    try { await write; } finally { writes.delete(write); }
  }
  return {
    pending: (id: string) => pending.has(id),
    start(id: string, url: string, title: string | null) {
      if (closing) return;
      pending.add(id);
      void fetchAndSave(id, url, title)
        .catch(() => console.warn("Background article retrieval failed"))
        .finally(() => pending.delete(id));
    },
    async close() {
      closing = true;
      // Don't await external HTTP. Late responses cannot acquire the cache.
      await Promise.allSettled(writes);
    },
  };
}
