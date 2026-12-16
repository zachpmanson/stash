import { Field } from "@base-ui/react/field";
import { Select } from "@base-ui/react/select";
import { Input } from "@base-ui/react/input";
import { clickEvent } from "./renderer-base-ui.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { act, create } from "react-test-renderer";
import { App, ItemEditor, ItemReader } from "../web/App.tsx";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const flush = async fn => act(async () => { await fn?.(); await new Promise(resolve => setImmediate(resolve)); });
const event = fields => ({ preventDefault() {}, currentTarget: { fields } });
const sample = { id: "link", type: "url", title: "Existing title", content: "https://example.com/old", description: null, article_text: null, created_at: 1, archived_at: null, folderIds: [], mediaUnavailable: false };

async function fixture(t, app = false, item = null) {
  const old = { fetch: globalThis.fetch, window: globalThis.window, document: globalThis.document, FormData: globalThis.FormData };
  globalThis.FormData = class extends Map { constructor(form) { super(Object.entries(form.fields)); } };
  globalThis.window = { addEventListener() {}, removeEventListener() {}, setInterval: () => 1, clearInterval() {}, confirm: () => true };
  globalThis.document = { hidden: false };
  const state = { calls: [], items: [], saved: [], cancelled: 0, title: "Fetched & decoded page title", failMetadata: false, failSave: false, pending: null };
  globalThis.fetch = async (url, options) => {
    state.calls.push({ url, ...options });
    if (url === "/api/link-title") {
      if (state.pending) await state.pending;
      if (state.failMetadata) throw Error("Metadata unavailable");
      return Response.json({ title: state.title });
    }
    if (url === "/api/items" && options.method === "POST") {
      if (state.failSave) return Response.json({ error: "Save failed" }, { status: 503 });
      state.items.push({ ...sample, ...JSON.parse(options.body) });
      return Response.json({ id: "link" });
    }
    if (url === "/api/items/link" && options.method === "PATCH") {
      const { title, ifLink } = JSON.parse(options.body);
      const item = state.items[0];
      if (!item) return Response.json({ error: "Not found" }, { status: 404 });
      if (ifLink && (item.content !== ifLink.url || item.title !== ifLink.title))
        return Response.json({ error: "This link changed" }, { status: 409 });
      state.items[0] = { ...item, title };
      return Response.json({ id: "link" });
    }
    if (url === "/api/folders") return Response.json([]);
    if (url.startsWith("/api/items?")) return Response.json({ items: state.items, hasMore: false });
    return state.items[0] ? Response.json(state.items[0]) : Response.json({ error: "Not found" }, { status: 404 });
  };
  let renderer;
  const editorProps = { item, busy: false, onSave: data => state.saved.push(data), onCancel: () => state.cancelled++ };
  await flush(() => { renderer = create(React.createElement(app ? App : ItemEditor, app ? {} : editorProps)); });
  let mounted = true;
  const unmount = async () => {
    if (!mounted) return;
    mounted = false;
    await flush(() => renderer.unmount());
  };
  t.after(async () => { await unmount(); Object.assign(globalThis, old); });
  const button = label => renderer.root.findAllByType("button").find(n => n.props["aria-label"] === label || n.children.join("") === label);
  if (app) await flush(() => button("New item").props.onClick(clickEvent()));
  const editor = () => renderer.root.findByType(ItemEditor);
  const setType = type => flush(() => editor().findByType(Select.Root).props.onValueChange(type));
  const submit = fields => flush(() => editor().findByType("form").props.onSubmit(event(fields)));
  return { state, renderer, button, editor, setType, submit, editorProps, unmount };
}

test("new link has a required URL field, hides/disables title, preserves content/title drafts across modes and never submits stale title", async t => {
  const h = await fixture(t);
  assert.equal(h.editor().findByProps({ name: "title" }).parent.props.hidden, false);
  assert.equal(h.editor().findByType("textarea").props.maxLength, 48000);
  assert.equal(h.editor().findAllByProps({ name: "archiveFallback" }).length, 0);
  await flush(() => h.editor().findByType("textarea").props.onChange({ target: { value: "https://example.com/draft" } }));
  await h.setType("url");
  const input = h.editor().findByProps({ name: "content" });
  assert.equal(input.type, Input);
  assert.equal(input.findByType("input").props.type, "url");
  assert.equal(input.props.type, "url");
  assert.equal(input.props.required, true);
  assert.equal(input.props.maxLength, 4096);
  assert.equal(input.props.defaultValue, "https://example.com/draft");
  assert.equal(input.parent.findByType(Field.Label).props.children, "URL (required)");
  const title = h.editor().findByProps({ name: "title" });
  assert.equal(title.parent.props.hidden, true);
  assert.equal(title.props.disabled, true);
  assert.match(h.editor().findAllByProps({ className: "field-help" }).map(n => n.children.join("")).join(""), /title is fetched when you save/);
  await h.submit({ type: "url", content: "https://example.com/draft", title: "Must not leak from Text" });
  assert.deepEqual(h.state.saved, [{ type: "url", content: "https://example.com/draft" }]);
  await h.setType("text");
  assert.equal(h.editor().findByType("textarea").props.defaultValue, "https://example.com/draft");
  assert.equal(h.editor().findByProps({ name: "title" }), title, "same title control retains its draft");
  assert.equal(title.props.disabled, false);
  await h.setType("image");
  assert.equal(h.editor().findByProps({ name: "title" }).parent.props.hidden, false);
  assert.equal(h.editor().findAllByType("textarea").length, 0);
  assert.equal(h.editor().findByProps({ type: "file" }).props.accept, "image/jpeg,image/png,image/webp");
});

test("editing an existing link retains editable title and dirty-only content/title patches", async t => {
  const h = await fixture(t, false, sample);
  assert.equal(h.editor().findAllByType(Select.Root).length, 0);
  assert.equal(h.editor().findByProps({ name: "title" }).parent.props.hidden, false);
  assert.equal(h.editor().findAllByProps({ name: "archiveFallback" }).length, 0);
  await h.submit({ title: sample.title, content: sample.content });
  await h.submit({ title: "Edited title", content: sample.content });
  assert.deepEqual(h.state.saved, [{}, { title: "Edited title" }]);
  assert.equal(h.state.calls.length, 0);
});

for (const failMetadata of [false, true]) test(`App saves fetched title or URL fallback, never hidden stale title (metadata failure=${failMetadata})`, async t => {
  const h = await fixture(t, true);
  h.state.failMetadata = failMetadata;
  await h.setType("url");
  await h.submit({ type: "url", content: "https://example.com/article", title: "Stale text title" });
  const writes = h.state.calls.filter(c => c.method === "POST");
  assert.deepEqual(writes.map(c => c.url), ["/api/link-title", "/api/items"]);
  assert.deepEqual(JSON.parse(writes[0].body), { url: "https://example.com/article" });
  assert.deepEqual(JSON.parse(writes[1].body), { type: "url", content: "https://example.com/article", title: failMetadata ? "https://example.com/article" : h.state.title });
  assert.equal(h.renderer.root.findAllByType(ItemEditor).length, 0);
  assert.equal(h.renderer.root.findByType(ItemReader).props.item.title, failMetadata ? "https://example.com/article" : h.state.title);
});

test("new link has an unchecked, disclosed archive opt-in and sends it only to metadata on Save", async t => {
  const h = await fixture(t, true);
  await h.setType("url");
  const checkbox = h.editor().findByProps({ name: "archiveFallback" });
  assert.equal(checkbox.props.type, "checkbox");
  assert.ok(!checkbox.props.defaultChecked && !checkbox.props.checked);
  assert.match(checkbox.parent.children.filter(c => typeof c === "string").join(""), /existing archived copies/);
  assert.match(h.editor().findByProps({ id: checkbox.props["aria-describedby"] }).props.children, /share this URL with the Wayback Machine and archive\.is/);
  assert.equal(h.state.calls.filter(c => c.method === "POST").length, 0);
  const url = "https://example.com/article";
  await h.submit({ type: "url", content: url, archiveFallback: "on" });
  const writes = h.state.calls.filter(c => c.method === "POST");
  assert.deepEqual(writes.map(c => [c.url, JSON.parse(c.body)]), [
    ["/api/link-title", { url, archiveFallback: true }],
    ["/api/items", { type: "url", content: url, title: h.state.title }],
  ]);
});

test("metadata waits within App mutation lock, ignores duplicate submits/cancel, and save error retains draft for retry", async t => {
  const h = await fixture(t, true);
  await h.setType("url");
  let release;
  h.state.pending = new Promise(resolve => { release = resolve; });
  h.state.failSave = true;
  const fields = { type: "url", content: "https://example.com/article" };
  const originalSubmit = h.editor().findByType("form").props.onSubmit;
  await flush(() => { originalSubmit(event(fields)); originalSubmit(event(fields)); });
  assert.equal(h.editor().props.busy, true);
  assert.equal(h.button("Looking up title…").props.type, "submit");
  await flush(() => h.button("Cancel").props.onClick(clickEvent()));
  assert.equal(h.renderer.root.findAllByType(ItemEditor).length, 1);
  assert.equal(h.state.calls.filter(c => c.url === "/api/link-title").length, 1);
  assert.equal(h.state.calls.filter(c => c.url === "/api/items").length, 0);
  await flush(() => release());
  assert.equal(h.editor().props.busy, false);
  assert.match(h.renderer.root.findByProps({ role: "alert" }).children.join(""), /Save failed/);
  assert.equal(h.editor().findByType(Select.Root).props.value, "url");
  assert.equal(h.editor().findByProps({ name: "content" }).props.type, "url", "failed save retains link mode");
  h.state.failSave = false;
  await h.submit(fields);
  assert.equal(h.state.items.length, 1);
  assert.equal(h.renderer.root.findAllByType(ItemEditor).length, 0);
});

test("refresh keeps existing titles on lookup failure, no change or declined replacement", async t => {
  const h = await fixture(t, true);
  const url = "https://example.com/" + "x".repeat(500) + "?private";
  await h.setType("url");
  await h.submit({ type: "url", content: url });
  const saved = h.state.title;
  const refresh = () => flush(() => h.button("Refresh title").props.onClick(clickEvent()));
  const prompts = [];
  window.confirm = message => { prompts.push(message); return false; };
  const status = () => h.renderer.root.findByProps({ role: "status" }).children.join("");
  await refresh();
  assert.match(status(), /Title already up to date/);
  h.state.title = url.slice(0, 500);
  await refresh();
  assert.match(status(), /No title found/);
  assert.equal(h.button("Retry with archives"), undefined);
  h.state.failMetadata = true;
  await refresh();
  assert.match(status(), /Metadata unavailable.*Try again/);
  h.state.failMetadata = false;
  h.state.title = "New headline";
  await refresh();
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /New headline/);
  assert.equal(h.state.calls.some(c => c.method === "PATCH"), false);
  assert.equal(h.renderer.root.findByType(ItemReader).props.item.title, saved);
});

test("refresh confirms a replacement and reloads a concurrent edit before a manual retry", async t => {
  const h = await fixture(t, true);
  const url = "https://example.com/article";
  await h.setType("url");
  await h.submit({ type: "url", content: url });
  const saved = h.state.title;
  const refresh = () => h.button("Refresh title").props.onClick(clickEvent());
  const prompts = [];
  window.confirm = message => { prompts.push(message); return true; };
  h.state.calls.length = 0;
  h.state.title = "New headline";
  let release;
  h.state.pending = new Promise(resolve => { release = resolve; });
  await flush(() => { refresh(); refresh(); });
  assert.equal(h.button("Looking up title…").props["aria-disabled"], true);
  assert.deepEqual(h.state.calls.map(c => c.url), ["/api/link-title"]);
  h.state.items[0] = { ...h.state.items[0], title: "Native edit" };
  await flush(() => release());
  assert.match(h.renderer.root.findByProps({ role: "status" }).children.join(""), /This link changed/);
  assert.equal(h.renderer.root.findByType(ItemReader).props.item.title, "Native edit");
  assert.ok(h.button("Refresh title"));
  await flush(refresh);
  assert.equal(prompts.length, 2);
  assert.deepEqual(h.state.calls.filter(c => c.method === "PATCH").map(c => JSON.parse(c.body)), [
    { title: "New headline", ifLink: { url, title: saved } },
    { title: "New headline", ifLink: { url, title: "Native edit" } },
  ]);
  assert.equal(h.renderer.root.findByType(ItemReader).props.item.title, "New headline");
});

for (const creating of [false, true]) test(`workspace unmount prevents late ${creating ? "creation POST" : "saved-title confirmation and PATCH"}`, async t => {
  const h = await fixture(t, true);
  const fields = { type: "url", content: "https://example.com/article" };
  await h.setType("url");
  if (!creating) await h.submit(fields);
  let confirmations = 0;
  window.confirm = () => { confirmations++; return true; };
  h.state.calls.length = 0;
  h.state.title = "Late headline";
  h.state.failMetadata = creating; // Also exercise the fallback after a failed lookup.
  let release;
  h.state.pending = new Promise(resolve => { release = resolve; });
  if (creating) await h.submit(fields);
  else await flush(() => h.button("Refresh title").props.onClick(clickEvent()));
  assert.deepEqual(h.state.calls.map(c => c.url), ["/api/link-title"]);
  // Cross-tab logout removes App from Session while the lookup is in progress.
  await h.unmount();
  await flush(release);
  assert.equal(confirmations, 0);
  assert.deepEqual(h.state.calls.map(c => c.url), ["/api/link-title"]);
});

for (const outcome of ["miss", "unchanged", "replacement"]) test(`refresh reloads the saved link after a concurrent ${outcome === "miss" ? "edit" : "deletion"} (${outcome})`, async t => {
  const h = await fixture(t, true);
  const url = "https://example.com/article";
  await h.setType("url");
  await h.submit({ type: "url", content: url });
  h.state.calls.length = 0;
  if (outcome === "miss") h.state.title = url;
  if (outcome === "replacement") h.state.title = "New headline";
  let release;
  h.state.pending = new Promise(resolve => { release = resolve; });
  await flush(() => h.button("Refresh title").props.onClick(clickEvent()));
  if (outcome === "miss") h.state.items[0] = { ...h.state.items[0], title: "Native edit" };
  else h.state.items = [];
  await flush(release);
  const status = h.renderer.root.findByProps({ role: "status" }).children.join("");
  if (outcome === "miss") {
    assert.match(status, /This link changed/);
    assert.equal(h.renderer.root.findByType(ItemReader).props.item.title, "Native edit");
  } else {
    assert.match(status, /That item is no longer available/);
    assert.equal(h.renderer.root.findAllByType(ItemReader).length, 0);
  }
  assert.equal(h.button("Retry with archives"), undefined);
  assert.equal(h.state.calls.filter(c => c.method === "PATCH").length, outcome === "replacement" ? 1 : 0);
  assert.ok(h.state.calls.some(c => c.url === "/api/items/link" && c.method === "GET"));
});

test("Cancel before Save performs no metadata request or item write", async t => {
  const h = await fixture(t, true);
  await h.setType("url");
  await flush(() => h.button("Cancel").props.onClick(clickEvent()));
  assert.equal(h.state.calls.filter(c => c.method !== "GET").length, 0);
  assert.equal(h.renderer.root.findAllByType(ItemEditor).length, 0);
});
