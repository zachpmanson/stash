import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import type { attachWebsocketServer } from "@vlcn.io/ws-server";
import { DATABASE_ROOM, SCHEMA_NAME } from "../schema.js";
import { savedArticleText } from "./article-text.js";
import type { resolveLinkArticle } from "./link-title.js";

type Link = { id: string; content: string | null; title: string | null; article_text: string | null };

// Detail reads and conditional writes run inside the caller's transaction. Include
// the native copy in the comparison without exposing HTML to the browser.
export function articleSnapshot(db: Database.Database, link: Link) {
  const { html, recipe } = db.prepare("SELECT article_html AS html, recipe_json AS recipe FROM sync_items WHERE id=?")
    .get(link.id) as { html: string | null; recipe: string | null };
  const revision = createHash("sha256").update(JSON.stringify([
    link.id, link.content, link.title, link.article_text, html, recipe,
  ])).digest("hex");
  return { revision, html, recipe };
}

export function articleDetail(db: Database.Database, link: Link) {
  const { revision, html, recipe } = articleSnapshot(db, link);
  return {
    articleRevision: revision,
    ...(html ? { articleHasHtml: true as const } : {}),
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
  resolve: typeof resolveLinkArticle,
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
    const write = cache.use(DATABASE_ROOM, SCHEMA_NAME, async peer => {
      const db = peer.getDB();
      // Single atomic statement: never revive a deleted link, attach an old
      // article to a changed URL, or replace a new native/explicitly fetched copy.
      const { changes } = db.prepare(`UPDATE sync_items
        SET title=coalesce(?,title), article_text=?
        WHERE id=? AND type='url' AND content=? AND title IS ?
          AND article_text IS NULL AND article_html IS NULL`).run(headline, result.article_text, id, url, title);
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
