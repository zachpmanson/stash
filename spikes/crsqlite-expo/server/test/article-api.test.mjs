import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import Database from "better-sqlite3";
import { extensionPath } from "@vlcn.io/crsqlite";
import { Hono } from "hono";
import { SCHEMA_SQL } from "../schema.ts";
import { installApi } from "../src/api.ts";
import { launch } from "./web-helpers.mjs";

const url = "https://example.org/article";
const found = { title: "The article", article_text: "First paragraph.\n\nLast paragraph." };
function fixture(t) {
  const db = new Database(":memory:");
  db.loadExtension(extensionPath);
  db.exec(SCHEMA_SQL);
  const app = new Hono();
  const calls = [], commits = [];
  let held = false;
  const cache = { async use(_room, _schema, cb) {
    held = true;
    try { await cb({ getDB: () => db }); } finally { held = false; }
  } };
  const close = installApi(app, cache, "owner", () => commits.push({ held, tx: db.inTransaction }), null, undefined, {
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
  return { db, calls, commits, api, json, close };
}

test("Web and Firefox link creation commit before retrieval and keep a supplied tab title", async t => {
  const { calls, commits, json, api } = fixture(t);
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
    resolve(found);
    await setImmediate();
    const saved = await json(`/items/${id}`);
    assert.equal(saved.articlePending, undefined);
    assert.equal(saved.title, title === url ? found.title : title);
    assert.equal(saved.article_text, found.article_text);
    assert.notEqual(saved.articleRevision, pending.articleRevision);
    assert.deepEqual(commits.slice(count), [{ held: true, tx: false }]);
  }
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
    calls.shift().resolve(found);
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
