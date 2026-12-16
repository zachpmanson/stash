import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import Database from "better-sqlite3";
import { extensionPath } from "@vlcn.io/crsqlite";
import { Hono } from "hono";
import { SCHEMA_SQL } from "../schema.ts";
import { installApi } from "../src/api.ts";
import { initializeFeeds } from "../src/feeds.ts";
import { launch } from "./web-helpers.mjs";

const url = "https://example.org/article";
const found = { title: "The article", article_text: "First paragraph.\n\nLast paragraph." };
const rich = { ...found, article_html: "<p><strong>First paragraph.</strong></p><p>Last paragraph.</p>" };
function fixture(t) {
  const db = new Database(":memory:");
  db.loadExtension(extensionPath);
  db.exec(SCHEMA_SQL);
  initializeFeeds(db);
  const app = new Hono();
  const calls = [], commits = [];
  let held = false;
  const cache = { async use(_room, _schema, cb) {
    held = true;
    try { await cb({ getDB: () => db }); } finally { held = false; }
  } };
  const close = installApi(app, cache, "owner", () => commits.push({ held, tx: db.inTransaction }), "https://feeds.example", undefined, {
    article(link) {
      const { promise, resolve } = Promise.withResolvers();
      calls.push({ link, held, tx: db.inTransaction, resolve });
      return promise;
    },
  });
  t.after(async () => { await close(); db.prepare("SELECT crsql_finalize()").get(); db.close(); });
  const api = (path, method = "GET", body) => app.request("http://localhost/api" + path, {
    method, headers: { "X-Auth-User": "owner", "Content-Type": "application/json", "X-Stash-Request": "1" },
    body: JSON.stringify(body),
  });
  const json = async (...args) => {
    const res = await api(...args);
    assert.equal(res.status, args[1] === "POST" ? 201 : 200, await res.clone().text());
    return res.json();
  };
  const lookup = async (result, link = url) => {
    const pending = json("/link-article", "POST", { url: link });
    await setImmediate();
    const call = calls.shift();
    assert.deepEqual([call.link, call.held, call.tx], [new URL(link).href, false, false]);
    call.resolve(result);
    return pending;
  };
  return { db, calls, commits, api, json, close, lookup };
}

test("Web and Firefox link creation commit before retrieval and keep a supplied tab title", async t => {
  const { calls, commits, json, api, db } = fixture(t);
  const { id: folderId } = await json("/folders", "POST", { name: "Reading" });
  assert.equal((await api("/items", "POST", { type: "url", content: url, folderId: "missing" })).status, 404);
  await json("/items", "POST", { type: "text", content: url });
  assert.equal(calls.length, 0);
  for (const title of [url, "Firefox tab"]) {
    const { id } = await json("/items", "POST", { type: "url", content: url, title, folderId });
    const pending = await json(`/items/${id}`);
    assert.equal(pending.articlePending, true);
    assert.equal(pending.title, title);
    assert.deepEqual(pending.folderIds, [folderId]);
    assert.equal(calls.length, 1);
    const { link, held, tx, resolve } = calls.shift();
    assert.deepEqual([link, held, tx], [url, false, false]);
    const count = commits.length;
    resolve(rich);
    await setImmediate();
    const saved = await json(`/items/${id}`);
    assert.equal(saved.articlePending, undefined);
    assert.equal(saved.title, title === url ? found.title : title);
    assert.equal(saved.article_text, found.article_text);
    assert.equal(saved.articleHasHtml, true);
    assert.match(saved.articleHtmlHash, /^[0-9a-f]{64}$/);
    assert.ok(!("article_html" in saved));
    assert.deepEqual(db.prepare("SELECT article_text, article_html FROM sync_items WHERE id=?").get(id), {
      article_text: rich.article_text, article_html: rich.article_html,
    });
    assert.notEqual(saved.articleRevision, pending.articleRevision);
    assert.deepEqual(commits.slice(count), [{ held: true, tx: false }]);
  }
  const feed = await api(`/folders/${folderId}/feed/preview`);
  assert.equal(feed.status, 200);
  const xml = await feed.text();
  assert.equal(xml.match(/<content type="html">/g)?.length, 2);
  assert.match(xml, /&lt;strong&gt;First paragraph\.&lt;\/strong&gt;/);
  assert.doesNotMatch(xml, /<strong>|articleToken|articleHtmlHash/);
});

test("changing a URL after enrichment needs the current saved copy's revision and clears stale body fields", async t => {
  const { json, api, db, calls } = fixture(t);
  const { id } = await json("/items", "POST", { type: "url", content: url });
  const path = `/items/${id}`;
  const pending = await json(path);
  calls.shift().resolve(found);
  await setImmediate();
  const content = "https://other.example.org/new";
  assert.equal((await api(path, "PATCH", { content })).status, 409);
  assert.equal((await api(path, "PATCH", { content, ifArticleRevision: pending.articleRevision })).status, 409);
  db.prepare("UPDATE sync_items SET article_html='<p>New native text</p>' WHERE id=?").run(id);
  await json(path, "PATCH", { content: url + "#conclusion" });
  const previous = await json(path);
  assert.equal(previous.article_text, "New native text");
  assert.equal(previous.content, url + "#conclusion");
  db.prepare("UPDATE sync_items SET recipe_json=? WHERE id=?").run('{"name":"Saved recipe"}', id);
  assert.equal((await api(path, "PATCH", { content, ifArticleRevision: previous.articleRevision })).status, 409);
  const latest = await json(path);
  assert.equal(latest.articleHasRecipe, true);
  assert.ok(!("recipe_json" in latest));
  await json(path, "PATCH", { content, ifArticleRevision: latest.articleRevision });
  const updated = await json(path);
  assert.equal(updated.content, content);
  assert.equal(updated.article_text, null);
  assert.equal(updated.articleHasHtml, undefined);
  assert.equal(updated.articleHasRecipe, undefined);
  assert.equal(calls.length, 0);
});

test("late enrichment cannot undo edits, overwrite native HTML, resurrect a deletion, or use a closed cache", async t => {
  const { calls, db, commits, json, close } = fixture(t);
  for (const change of ["title='edited'", "content='https://other.example/'", "article_html='<p>Native</p>'", "delete", "shutdown"]) {
    const { id } = await json("/items", "POST", { type: "url", content: url });
    if (change === "shutdown") await close();
    else db.prepare(change === "delete" ? "DELETE FROM sync_items WHERE id=?" : `UPDATE sync_items SET ${change} WHERE id=?`).run(id);
    const before = db.prepare("SELECT * FROM sync_items WHERE id=?").get(id);
    const count = commits.length;
    calls.shift().resolve(rich);
    await setImmediate();
    assert.deepEqual(db.prepare("SELECT * FROM sync_items WHERE id=?").get(id), before);
    assert.equal(commits.length, count);
  }
});

test("HTML-only Android copies project as text; refresh checks raw versions and writes only provided fields atomically", async t => {
  const { db, json, api, commits, calls } = fixture(t);
  db.prepare(`INSERT INTO sync_items(id,type,content,title,article_html,description,archived_at)
    VALUES ('a','url',?,'Saved','<p>One &amp; two</p><p>Three</p><script>secret()</script>','Notes',1)`).run(url);
  const detail = () => json("/items/a");
  const patch = data => api("/items/a/article", "PATCH", data);
  const before = await detail();
  assert.match(before.article_text, /One & two\s+Three/);
  assert.ok(before.articleHasHtml && !("article_html" in before));
  assert.doesNotMatch(JSON.stringify(before), /secret|<p>/);
  assert.equal((await json("/items?archived=true")).items[0].article_text, null);
  assert.equal(calls.length, 0);
  db.exec("UPDATE sync_items SET article_html='<p>Native edit</p>' WHERE id='a'");
  assert.equal((await patch({ ifRevision: before.articleRevision, ...found })).status, 409);
  const ifRevision = (await detail()).articleRevision;
  for (const payload of [{}, { article_html: "<b>unsafe</b>" }, { article_text: "  " }, { article_text: "x".repeat(100001) }, { title: "" }])
    assert.equal((await patch({ ifRevision, ...payload })).status, 400);
  assert.equal((await patch({ ifRevision, article_text: "x".repeat(700000) })).status, 413);
  assert.equal((await patch({ ifRevision, title: "Rolled back", article_text: null })).status, 400);
  assert.equal(commits.length, 0);
  assert.equal((await patch({ ifRevision, title: "Title only" })).status, 200);
  const changed = await detail();
  assert.equal(changed.article_text, "Native edit");
  assert.equal(changed.articleHasHtml, true);
  assert.equal((await patch({ ifRevision, ...found })).status, 409);
  const article_text = "雪".repeat(50000);
  assert.equal((await patch({ ifRevision: changed.articleRevision, article_text })).status, 200);
  const saved = await detail();
  assert.equal(saved.articleHasHtml, undefined);
  assert.equal(saved.title, "Title only");
  assert.equal(saved.article_text, article_text);
  assert.equal((await patch({ ifRevision: saved.articleRevision, ...found })).status, 200);
  const latest = await detail();
  assert.deepEqual(latest, { ...saved, ...found, articleRevision: latest.articleRevision });
  assert.equal(commits.length, 3);
});

test("rich lookups expose only text and hints; a guarded save binds the markup to the exact URL and body", async t => {
  const { db, json, api, commits, lookup } = fixture(t);
  const native = "<p>First paragraph.</p><p>Last paragraph.</p>";
  db.prepare(`INSERT INTO sync_items(id,type,content,title,article_html) VALUES
    ('a','url',?,'Native text',?), ('b','url',?,'Other URL',?)`).run(url, native, url + "/other", native);
  const before = await json("/items/a");
  const other = await json("/items/b");
  const preview = await lookup(rich, "https://EXAMPLE.org:443/article");
  const { articleToken, articleHtmlHash } = preview;
  assert.equal(typeof articleToken, "string");
  assert.match(articleHtmlHash, /^[0-9a-f]{64}$/);
  assert.deepEqual(preview, { ...found, articleToken, articleHtmlHash });
  assert.equal(before.article_text, preview.article_text);
  assert.notEqual(before.articleHtmlHash, articleHtmlHash);
  const patch = (payload, id = "a", ifRevision = before.articleRevision) =>
    api(`/items/${id}/article`, "PATCH", { ifRevision, ...payload });
  const payload = { ...found, articleToken };
  assert.equal((await patch({ ...payload, article_html: native })).status, 400);
  assert.equal((await patch({ title: found.title, articleToken })).status, 400);
  assert.equal((await patch({ ...payload, article_text: "Modified body" })).status, 409);
  assert.equal((await patch(payload, "b", other.articleRevision)).status, 409);
  assert.deepEqual(await json("/items/a"), before);
  assert.deepEqual(await json("/items/b"), other);
  db.prepare("UPDATE sync_items SET article_html=? WHERE id='a'").run("<div>First paragraph.</div><p>Last paragraph.</p>");
  assert.equal((await patch(payload)).status, 409, "formatting-only native change conflicts");
  assert.equal(commits.length, 0);
  const changed = await json("/items/a");
  assert.equal(changed.article_text, before.article_text);
  assert.equal((await patch(payload, "a", changed.articleRevision)).status, 200);
  const saved = await json("/items/a");
  assert.deepEqual(saved, { ...before, ...found, articleHtmlHash, articleRevision: saved.articleRevision });
  assert.notEqual(saved.articleRevision, changed.articleRevision);
  assert.deepEqual(db.prepare("SELECT article_text, article_html FROM sync_items WHERE id='a'").get(), {
    article_text: rich.article_text, article_html: rich.article_html,
  });
  assert.ok(!("articleToken" in saved));
  const listed = (await json("/items")).items.find(item => item.id === "a");
  assert.equal(listed.article_text, null);
  for (const name of ["article_html", "articleHtmlHash", "articleToken"]) assert.ok(!(name in listed));
  assert.deepEqual(commits, [{ held: true, tx: false }]);
});

test("only bounded rich lookups occupy token slots, and eviction or expiry cannot erase saved markup", async t => {
  const { db, json, api, commits, lookup } = fixture(t);
  db.prepare(`INSERT INTO sync_items(id,type,content,title,article_html) VALUES
    ('a','url',?,'Original','<p>Native</p>'), ('verify','url',?,'Verify','<p>Native</p>')`).run(url, url);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const before = await json("/items/a");
  const patch = ({ articleToken }, detail = before) => api(`/items/${detail.id}/article`, "PATCH", {
    ifRevision: detail.articleRevision, ...found, articleToken,
  });
  const first = await lookup(rich);
  const second = await lookup(rich);
  const third = await lookup(rich);
  for (let i = 0; i < 6; i++) await lookup(rich);
  for (const result of [found, { ...rich, article_text: null }, { ...rich, article_html: "雪".repeat(100000) }]) {
    assert.deepEqual(await lookup(result), { title: result.title, article_text: result.article_text });
  }
  const evicted = await patch(first);
  assert.equal(evicted.status, 409);
  assert.match((await evicted.json()).error, /Choose Refresh article/);
  now += 5 * 60 * 1000 - 1;
  assert.equal((await patch(second, await json("/items/verify"))).status, 200);
  now++;
  assert.equal((await patch(third)).status, 409);
  assert.deepEqual(await json("/items/a"), before);
  assert.equal(commits.length, 1);
});

test("article lookup and guarded save enforce auth, CSRF, JSON field and distinct payload limits", async t => {
  const h = await launch(t);
  for (const [path, method] of [["/link-article", "POST"], ["/items/a/article", "PATCH"]]) {
    assert.equal((await fetch(h.base + "/api" + path, { method })).status, 401);
    assert.equal((await h.api(path, method, {}, { "X-Stash-Request": "" })).status, 403);
    assert.equal((await h.api(path, method, {}, { Origin: "https://other.example" })).status, 403);
  }
  assert.equal((await h.api("/link-article", "POST", { url: "x".repeat(70000) })).status, 413);
  for (const input of [{ url: "file:///tmp/story" }, { url: "https://user:pw@example.com/" }, { url, extra: 1 }])
    assert.equal((await h.api("/link-article", "POST", input)).status, 400);
  assert.deepEqual(await h.json("/link-article", "POST", { url: "http://127.0.0.1/" }), { title: null, article_text: null });
});
