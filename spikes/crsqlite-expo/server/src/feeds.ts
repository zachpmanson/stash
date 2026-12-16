import { createHash, randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { Feed } from "feed";
import { js2xml, xml2js, type ElementCompact } from "xml-js";
import { MAX_ARTICLE_INPUT, feedArticle } from "./article-text.js";

// Server-local state: deliberately NOT CRRs, and not part of native backup replay.
// Legacy enabled column/triggers remain for non-destructive compatibility;
// publication depends only on active logical folder eligibility, never flags.
export function initializeFeeds(db: Database.Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS folder_feeds (
    folder_id TEXT PRIMARY KEY, feed_id TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0,
    hash TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS feed_entries (
    item_id TEXT PRIMARY KEY, entry_id TEXT NOT NULL, hash TEXT NOT NULL,
    published_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TRIGGER IF NOT EXISTS feed_folder_archive AFTER UPDATE ON sync_folders
    WHEN NEW.archived_at IS NOT NULL OR (NEW.deleted=1 AND NOT EXISTS (
      SELECT 1 FROM sync_item_folders m JOIN sync_items i ON i.id=m.item_id WHERE m.folder_id=NEW.id))
    BEGIN UPDATE folder_feeds SET enabled=0 WHERE folder_id=NEW.id; END;
    CREATE TRIGGER IF NOT EXISTS feed_folder_delete AFTER DELETE ON sync_folders
    BEGIN UPDATE folder_feeds SET enabled=0 WHERE folder_id=OLD.id; END;
    CREATE TRIGGER IF NOT EXISTS feed_membership_delete AFTER DELETE ON sync_item_folders
    BEGIN UPDATE folder_feeds SET enabled=0 WHERE folder_id=OLD.folder_id AND EXISTS (
      SELECT 1 FROM sync_folders f WHERE f.id=OLD.folder_id AND f.deleted=1 AND NOT EXISTS (
        SELECT 1 FROM sync_item_folders m JOIN sync_items i ON i.id=m.item_id WHERE m.folder_id=f.id)); END;
    CREATE TRIGGER IF NOT EXISTS feed_item_delete AFTER DELETE ON sync_items
    BEGIN UPDATE folder_feeds SET enabled=0 WHERE folder_id IN (
      SELECT f.id FROM sync_folders f WHERE f.deleted=1 AND NOT EXISTS (
        SELECT 1 FROM sync_item_folders m JOIN sync_items i ON i.id=m.item_id WHERE m.folder_id=f.id)); END;`);
}

export function canonicalFeedBase(value: string | undefined): string | null {
  if (value === undefined || value === "") return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/") throw new Error();
    return url.origin;
  } catch { throw new Error("FEED_BASE_URL must be a credential-free HTTPS origin, without path/query/fragment"); }
}

export class FeedError extends Error {
  constructor(public status: 400 | 404 | 409 | 503, message: string) { super(message); }
}
function folder(db: Database.Database, id: string) {
  const f = db.prepare(`SELECT f.name FROM sync_folders f WHERE f.id=? AND f.archived_at IS NULL
    AND (f.deleted=0 OR (f.deleted=1 AND EXISTS (SELECT 1 FROM sync_item_folders m
      JOIN sync_items i ON i.id=m.item_id WHERE m.folder_id=f.id)))`).get(id) as { name: string } | undefined;
  if (!f) throw new FeedError(404, "Feed unavailable");
  return f;
}
type State = { feed_id: string; enabled: number; hash: string; updated_at: number };
const state = (db: Database.Database, id: string) => db.prepare("SELECT * FROM folder_feeds WHERE folder_id=?").get(id) as State | undefined;
const clean = (value: string) => value.replace(/[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, "");
function clipped(value: string | null, max: number) {
  if (!value) return "";
  return clean(value.length > max ? `${value.slice(0, max)}\n[Truncated]` : value);
}
function sourceUrl(value: string | null) {
  try {
    if (!value || value.length > 4096) return null;
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
    return url.href;
  } catch { return null; }
}
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const feedUrl = (base: string, id: string) => `${base}/feeds/folders/${encodeURIComponent(id)}.atom`;
export function feedSettings(db: Database.Database, id: string, base: string | null, enabled?: boolean) {
  if (!base) throw new FeedError(503, "Backend feed hosting is not configured");
  folder(db, id);
  if (enabled !== undefined) throw new FeedError(409, "Folder feeds are always available for active folders and are read-only; enable/disable is no longer supported");
  return { version: 1, policy: "always-on", enabled: true, url: feedUrl(base, id), backend: base, limit: 50 };
}

// Leave a little headroom below readers' 2 MiB limit. Count the serialized
// UTF-8 XML, not the source characters or the compressed HTTP response.
export const MAX_FEED_BYTES = 2 * 1024 * 1024 - 1024;
const escapeHtml = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
// xml-js deliberately treats literal '&amp;' as already escaped. Preserve it
// across the XML layer so a second, HTML parse can't turn text into markup.
const xmlText = (s: string) => s.replaceAll("&amp;", "&amp;amp;");
type Row = { id: string; type: string; content: string | null; title: string | null; description: string | null; created_at: number };
type Metadata = { entry_id: string; hash: string; published_at: number; updated_at: number };

// Conditional polls must still observe native edits. Cache only derived content,
// not eligibility, by exact source URL and markup. Process-local: a sanitizer
// upgrade starts cold. Count input too, as slices may retain a larger string.
export function cacheFeedArticles(project = feedArticle) {
  const cache = new Map<string, { article: ReturnType<typeof feedArticle>; size: number }>();
  let used = 0;
  return (html: string, link: string) => {
    const key = createHash("sha256").update(link).update("\0").update(html).digest("hex");
    const hit = cache.get(key);
    if (hit) return hit.article;
    const article = project(html, link, MAX_FEED_BYTES);
    const size = 2 * (html.length + (article.article_html?.length ?? 0) + (article.article_text?.length ?? 0));
    cache.set(key, { article, size });
    used += size;
    while (cache.size > 100 || used > 16 * 1024 * 1024) {
      const oldest = cache.keys().next().value!;
      used -= cache.get(oldest)!.size;
      cache.delete(oldest);
    }
    return article;
  };
}
const projectArticle = cacheFeedArticles();

function linkContent(link: string, description: string, html: string | null, readText: () => string | null, budget: number) {
  const article = html ? projectArticle(html, link) : null;
  if (article?.article_html) {
    const intro = description ? `<p>${escapeHtml(description)}</p>` : "";
    // The alternate link is already on the Atom entry. Keep the reader body
    // free of a duplicate bare URL before the first paragraph. If escaping a
    // huge rich fragment alone would overflow, fall back to its readable text.
    const content = intro + article.article_html;
    if (content.length * 5 <= budget || Buffer.byteLength(escapeHtml(content)) <= budget)
      return { content, type: "html" };
  }
  const body = article?.article_html ? article.article_text || readText() : readText() || article?.article_text;
  return { content: [link, description, clean(body || "")].filter(Boolean).join("\n\n"), type: "text" };
}

// A legacy plaintext copy might not fit even in an otherwise empty feed.
// Reserve fixed header space so sharing that item across folders with different
// names never causes the common entry hash to flap. Don't split Unicode scalars.
function fitText(text: string, bytes: number) {
  if (text.length * 5 <= bytes) return text;
  const marker = "\n[Truncated]";
  let end = 0;
  for (const c of text) {
    bytes -= c === "&" ? 5 : c === "<" || c === ">" ? 4 : Buffer.byteLength(c);
    if (bytes < 0) return text.slice(0, end) + marker;
    if (bytes >= marker.length) end += c.length;
  }
  return text;
}

export function renderFeed(db: Database.Database, id: string, base: string | null, _preview = false) {
  if (!base) throw new FeedError(503, "Backend feed hosting is not configured");
  const f = folder(db, id);
  let s = state(db, id);
  // Preview and fetch assign stable metadata lazily without content/CRR writes.
  if (!s) {
    db.prepare("INSERT INTO folder_feeds (folder_id,feed_id,updated_at) VALUES (?,?,?)").run(id, `urn:uuid:${randomUUID()}`, Date.now());
    s = state(db, id)!;
  }
  const rows = db.prepare(`SELECT i.id,i.type,substr(i.content,1,8001) AS content,
    substr(i.title,1,501) AS title,substr(i.description,1,2001) AS description,i.created_at
    FROM sync_items i WHERE i.archived_at IS NULL AND i.type IN ('text','url') AND i.id IN (
      SELECT m.item_id FROM sync_item_folders m WHERE m.folder_id=?)
    ORDER BY i.created_at DESC,i.id LIMIT 50`).all(id) as Row[];
  // Read one bounded body at a time, only for eligible links in this window.
  const htmlFor = db.prepare(`SELECT article_html FROM sync_items WHERE id=? AND length(CAST(article_html AS BLOB)) <= ?`).pluck();
  const textFor = db.prepare(`SELECT substr(article_text,1,?) FROM sync_items WHERE id=?`).pluck();
  const title = clipped(f.name, 200) || "Stash folder";
  const favicon = `${base}/assets/favicon.svg`;
  const feed = new Feed({ id: s.feed_id, title: "Stash", updated: new Date(s.updated_at), copyright: "", link: base,
    favicon, image: favicon, feedLinks: { atom: feedUrl(base, id) }, author: { name: "Stash" },
    description: "Up to 50 recent active text/link items. Not a full export." });
  const document = xml2js(feed.atom1(), { compact: true }) as ElementCompact;
  document.feed.title = { _text: xmlText(title) };
  const serialize = (element: ElementCompact) => js2xml(element, { compact: true });
  const headerBytes = Buffer.byteLength(serialize(document));
  let remaining = MAX_FEED_BYTES - headerBytes;
  const now = Date.now();
  const entries: ElementCompact[] = [];
  const metadata: Metadata[] = [];
  for (const row of rows) {
    const link = row.type === "url" ? sourceUrl(row.content) : null;
    if (row.type === "url" && !link) continue;
    const note = clipped(row.content, 8000);
    const title = clipped(row.title, 500) || (row.type === "text" ? clipped(note.split(/\r?\n/)[0], 200) : link) || "Untitled note";
    const previous = db.prepare("SELECT * FROM feed_entries WHERE item_id=?").get(row.id) as Metadata | undefined;
    const entryId = previous?.entry_id ?? `urn:uuid:${randomUUID()}`;
    const published = previous?.published_at ?? (Number.isSafeInteger(row.created_at) && row.created_at >= 0 && row.created_at <= now ? row.created_at : now);
    const entry = {
      title: { _attributes: { type: "text" }, _text: xmlText(title) },
      id: { _text: entryId },
      // xml-js escapes quotes but not ampersands in attributes.
      link: { _attributes: { href: escapeHtml(link ?? base) } },
      updated: { _text: new Date(now).toISOString() },
      content: { _attributes: { type: "text" }, _text: "" },
      published: { _text: new Date(published).toISOString() },
    };
    let body = { content: note, type: "text" };
    if (link) {
      // Atom 'html' and 'text' cost the same number of bytes in the envelope.
      const budget = MAX_FEED_BYTES - Math.max(8192, headerBytes) - Buffer.byteLength(serialize({ entry }));
      const html = htmlFor.get(row.id, MAX_ARTICLE_INPUT) as string | undefined;
      body = linkContent(link, clipped(row.description, 2000), html ?? null,
        () => textFor.get(MAX_FEED_BYTES + 1, row.id) as string | null, budget);
      if (body.type === "text") body.content = fitText(body.content, budget);
    }
    entry.content._attributes.type = body.type;
    entry.content._text = xmlText(body.content);
    const bytes = Buffer.byteLength(serialize({ entry }));
    // A shared item has one identity and revision across folders. Never vary
    // its body based on its neighbours: drop the oldest tail as a unit.
    if (bytes > remaining) break;
    remaining -= bytes;
    const digest = hash({ title, content: body.content, link, type: body.type === "html" ? "html" : undefined });
    const updated = !previous ? now : previous.hash === digest ? previous.updated_at : Math.max(now, previous.updated_at + 1);
    if (!previous) db.prepare("INSERT INTO feed_entries VALUES (?,?,?,?,?)").run(row.id, entryId, digest, published, updated);
    else if (previous.hash !== digest) db.prepare("UPDATE feed_entries SET hash=?,updated_at=? WHERE item_id=?").run(digest, updated, row.id);
    entry.updated._text = new Date(updated).toISOString();
    entries.push(entry);
    metadata.push({ entry_id: entryId, hash: digest, published_at: published, updated_at: updated });
  }
  const digest = hash({ title, base, favicon, metadata });
  if (digest !== s.hash) {
    db.prepare("UPDATE folder_feeds SET hash=?,updated_at=? WHERE folder_id=?").run(digest, Math.max(now, s.updated_at + 1), id);
    s = state(db, id)!;
  }
  document.feed.updated = { _text: new Date(s.updated_at).toISOString() };
  document.feed.entry = entries;
  const xml = serialize(document);
  if (Buffer.byteLength(xml) > MAX_FEED_BYTES) throw new FeedError(503, "Feed exceeds maximum size");
  return { xml, etag: `"${createHash("sha256").update(xml).digest("hex")}"`, modified: new Date(s.updated_at).toUTCString() };
}
