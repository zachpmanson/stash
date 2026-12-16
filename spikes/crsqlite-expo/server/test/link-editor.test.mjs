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
const sample = { id: "link", type: "url", title: "Existing title", content: "https://example.com/old", description: null, article_text: "Previously saved text", articleRevision: "rev-1", created_at: 1, archived_at: null, folderIds: [], mediaUnavailable: false };
const found = { title: "Fetched & decoded page title", article_text: "Fresh article text with <b>literal markup</b>." };
const linkFields = { type: "url", content: "https://example.com/article" };
const lookup = ["/api/link-article", { url: sample.content }];
const articlePath = "/api/items/link/article";
function deferred() {
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  return { wait, release };
}

async function fixture(t, app = false, item = null, folderId = "") {
  const old = { fetch: globalThis.fetch, window: globalThis.window, document: globalThis.document, FormData: globalThis.FormData };
  globalThis.FormData = class extends Map { constructor(form) { super(Object.entries(form.fields)); } };
  const params = new URLSearchParams();
  if (app && item) params.set("item", item.id);
  if (folderId) params.set("folder", folderId);
  const timers = new Map();
  let nextTimer = 0;
  globalThis.window = {
    location: { search: `?${params}` }, addEventListener() {}, removeEventListener() {},
    setInterval: () => 1, clearInterval() {}, confirm: () => true,
    setTimeout(fn, delay) { timers.set(++nextTimer, { fn, delay }); return nextTimer; },
    clearTimeout(id) { timers.delete(id); },
  };
  globalThis.document = { hidden: false };
  const state = {
    calls: [], items: app && item ? [item] : [], saved: [], cancelled: 0,
    result: { ...found }, failLookup: false, failSave: false, createPending: false,
  };
  globalThis.fetch = async (url, options) => {
    state.calls.push({ url, ...options });
    if (url === "/api/link-article") {
      await state.lookupGate?.wait;
      if (state.failLookup) throw Error("Article lookup unavailable");
      return Response.json(state.result);
    }
    if (url === "/api/items" && options.method === "POST") {
      await state.saveGate?.wait;
      if (state.failSave) return Response.json({ error: "Save failed" }, { status: 503 });
      const { folderId, ...data } = JSON.parse(options.body);
      state.items.push({ ...sample, ...data, folderIds: folderId ? [folderId] : [], article_text: null,
        ...(state.createPending ? { articlePending: true } : {}) });
      return Response.json({ id: "link" });
    }
    if (url === "/api/items/link" && options.method === "PATCH") {
      const { ifArticleRevision, ...changes } = JSON.parse(options.body);
      const item = state.items[0];
      const moved = changes.content && new URL(changes.content).href.split("#")[0] !== new URL(item.content).href.split("#")[0];
      if (moved && (item.article_text || item.articleHasHtml) && ifArticleRevision !== item.articleRevision)
        return Response.json({ error: "The article changed. Reload before saving." }, { status: 409 });
      const { articleHasHtml, articleHtmlHash, ...updated } = { ...item, ...changes };
      state.items[0] = moved ? { ...updated, article_text: null, articleRevision: "rev-new-url" } :
        { ...item, ...changes };
      return Response.json({ id: "link" });
    }
    if (url === articlePath && options.method === "PATCH") {
      const { ifRevision, articleToken, ...changes } = JSON.parse(options.body);
      const item = state.items[0];
      if (!item) return Response.json({ error: "Not found" }, { status: 404 });
      if (item.articleRevision !== ifRevision) return Response.json({ error: "This link changed" }, { status: 409 });
      if (articleToken && (state.expiredToken || articleToken !== state.result.articleToken || changes.article_text !== state.result.article_text))
        return Response.json({ error: "The formatted copy is no longer available. Choose Refresh article to fetch it again." }, { status: 409 });
      const { articleHasHtml, articleHtmlHash, ...updated } = { ...item, ...changes, articleRevision: `${ifRevision}-updated` };
      state.items[0] = { ...updated, ...(articleToken ? { articleHasHtml: true, articleHtmlHash: state.result.articleHtmlHash } :
        !changes.article_text && articleHasHtml ? { articleHasHtml, ...(articleHtmlHash ? { articleHtmlHash } : {}) } : {}) };
      return Response.json({ id: "link" });
    }
    if (url === "/api/folders") return Response.json(folderId ? [{ id: folderId, name: "Saved", icon: "📁", created_at: 1, archived_at: null, layout: "list" }] : []);
    if (url.startsWith("/api/items?")) return Response.json({ items: state.items.map(i => ({ ...i, article_text: null })), hasMore: false });
    if (url === "/api/items/link" && options.method === "GET") {
      await state.detailGate?.wait;
      return state.items[0] ? Response.json(state.items[0]) : Response.json({ error: "Not found" }, { status: 404 });
    }
    throw Error(`Unexpected request: ${options.method} ${url}`);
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
  const text = node => node.children.filter(child => typeof child === "string").join("");
  const button = label => renderer.root.findAllByType("button").find(n => n.props["aria-label"] === label || text(n) === label);
  const click = label => flush(() => button(label).props.onClick(clickEvent()));
  if (app && !item) await click("New item");
  const editor = () => renderer.root.findByType(ItemEditor);
  const setType = type => flush(() => editor().findByType(Select.Root).props.onValueChange(type));
  const submit = fields => flush(() => editor().findByType("form").props.onSubmit(event(fields)));
  const nonReads = () => state.calls.filter(c => c.method !== "GET").map(c => [c.url, JSON.parse(c.body)]);
  const readerItem = () => renderer.root.findByType(ItemReader).props.item;
  const cardTitle = () => renderer.root.findByProps({ className: "card-title" }).children.join("");
  const status = () => text(renderer.root.findByProps({ role: "status", "aria-live": "polite" }));
  const pending = () => renderer.root.findAllByType("p").some(p => p.children.join("") === "Fetching article…");
  const fireTimer = async predicate => {
    const entry = [...timers].find(([, timer]) => predicate(timer.delay));
    assert.ok(entry, "expected scheduled timer");
    timers.delete(entry[0]);
    await flush(() => { void entry[1].fn(); });
  };
  return { state, renderer, button, click, editor, setType, submit, unmount, nonReads, readerItem, cardTitle, status, pending, timers, fireTimer };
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
  const help = input.parent.findByType(Field.Description);
  assert.equal(help.props.id, input.props["aria-describedby"]);
  assert.match(help.props.children, /saves the URL first, then fetches the title and article text/);
  assert.match(help.props.children, /public URL and path with the Wayback Machine, then archive\.is/);
  assert.match(help.props.children, /skips URLs with queries and strips fragments/);
  assert.equal(h.editor().findAllByProps({ name: "archiveFallback" }).length, 0);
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

test("changing an existing URL prompts for article removal; declining keeps the draft and confirming guards the write", async t => {
  const h = await fixture(t, true, { ...sample, articleHasHtml: true });
  await h.click("Edit item");
  const editor = h.editor();
  const draft = { title: "Draft title", content: "https://example.com/changed" };
  const prompts = [];
  let accept = false;
  window.confirm = message => { prompts.push(message); return accept; };
  await h.submit(draft);
  assert.equal(h.editor(), editor);
  assert.deepEqual(h.nonReads(), []);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /remove the saved article/);
  accept = true;
  await h.submit(draft);
  assert.equal(prompts.length, 2);
  assert.deepEqual(h.nonReads(), [["/api/items/link", { ...draft, ifArticleRevision: "rev-1" }]]);
  assert.equal(h.readerItem().content, draft.content);
  assert.equal(h.readerItem().article_text, null);
  assert.equal(h.readerItem().articleHasHtml, undefined);
});

test("normalizing to the same URL does not prompt or remove the saved article", async t => {
  const h = await fixture(t, true, sample);
  const content = "https://EXAMPLE.com:443/old#chapter-2";
  window.confirm = () => assert.fail("normalizing to the same URL should not prompt");
  await h.click("Edit item");
  await h.submit({ title: sample.title, content });
  assert.deepEqual(h.nonReads(), [["/api/items/link", { content }]]);
  assert.equal(h.readerItem().article_text, sample.article_text);
});

for (const existingCopy of [false, true]) test(`a copy changed after opening an editor is protected (${existingCopy ? "frozen revision" : "new copy"})`, async t => {
  const h = await fixture(t, true, { ...sample, article_text: existingCopy ? sample.article_text : null });
  await h.click("Edit item");
  const editor = h.editor();
  const prompts = [];
  window.confirm = message => { prompts.push(message); return true; };
  h.state.items[0] = { ...sample, articleRevision: "rev-concurrent", articleHasHtml: true };
  await h.click("Refresh"); // Reload the server state without changing the editor's observed copy.
  const draft = { title: sample.title, content: "https://example.com/changed" };
  await h.submit(draft);
  assert.equal(h.editor(), editor);
  assert.equal(prompts.length, existingCopy ? 1 : 0);
  assert.deepEqual(h.nonReads(), [["/api/items/link", { content: draft.content, ...(existingCopy ? { ifArticleRevision: "rev-1" } : {}) }]]);
  assert.match(h.renderer.root.findByProps({ role: "alert" }).children.join(""), /Reload before saving/);
  assert.equal(h.state.items[0].articleHasHtml, true);
  await h.click("Retry");
  assert.equal(h.editor(), editor);
  await h.submit(draft);
  assert.equal(prompts.length, existingCopy ? 2 : 1);
  assert.deepEqual(h.nonReads().at(-1), ["/api/items/link", { content: draft.content, ifArticleRevision: "rev-concurrent" }]);
  assert.equal(h.readerItem().content, draft.content);
});

test("new link saves the URL immediately in the current folder and shows pending until the detail completes", async t => {
  const h = await fixture(t, true, null, "reading");
  h.state.createPending = true;
  await h.setType("url");
  assert.deepEqual(h.nonReads(), []);
  await h.submit({ ...linkFields, title: "Stale text title" });
  assert.deepEqual(h.nonReads(), [["/api/items", { ...linkFields, title: linkFields.content, folderId: "reading" }]]);
  assert.equal(h.renderer.root.findAllByType(ItemEditor).length, 0);
  assert.equal(h.readerItem().title, linkFields.content);
  assert.equal(h.pending(), true);
  assert.equal(h.button("Refresh article").props["aria-disabled"], true);
  const { articlePending, ...saved } = h.state.items[0];
  h.state.items[0] = { ...saved, ...found, articleRevision: "rev-background" };
  h.state.calls.length = 0;
  await h.fireTimer(delay => delay === 2000);
  assert.deepEqual(h.state.calls.map(c => [c.method, c.url]), [["GET", "/api/items/link"]]);
  assert.equal(h.readerItem().article_text, found.article_text);
  assert.equal(h.cardTitle(), found.title);
  assert.equal(h.pending(), false);
  assert.equal(h.timers.size, 0);
});

test("direct save guards duplicate submits and cancel, and a save error retains the URL draft", async t => {
  const h = await fixture(t, true);
  await h.setType("url");
  h.state.saveGate = deferred();
  h.state.failSave = true;
  const submit = h.editor().findByType("form").props.onSubmit;
  await flush(() => { submit(event(linkFields)); submit(event(linkFields)); });
  assert.equal(h.editor().props.busy, true);
  assert.equal(h.button("Saving…").props.type, "submit");
  await h.click("Cancel");
  assert.equal(h.renderer.root.findAllByType(ItemEditor).length, 1);
  assert.deepEqual(h.nonReads(), [["/api/items", { ...linkFields, title: linkFields.content }]]);
  await flush(h.state.saveGate.release);
  assert.equal(h.editor().props.busy, false);
  assert.match(h.renderer.root.findByProps({ role: "alert" }).children.join(""), /Save failed/);
  assert.equal(h.editor().findByType(Select.Root).props.value, "url");
  assert.equal(h.editor().findByProps({ name: "content" }).props.type, "url");
  h.state.failSave = false;
  await h.submit(linkFields);
  assert.equal(h.state.items.length, 1);
  assert.equal(h.renderer.root.findAllByType(ItemEditor).length, 0);
});

test("one article refresh persists title and body, synchronizes the card, and renders text literally", async t => {
  const h = await fixture(t, true, sample);
  const refreshButton = h.button("Refresh article");
  const help = h.renderer.root.findByProps({ id: refreshButton.props["aria-describedby"] });
  assert.match(help.props.children, /title or article text is missing.*Wayback Machine, then archive\.is/);
  assert.match(help.props.children, /skips URLs with queries and strips fragments/);
  const prompts = [];
  window.confirm = message => { prompts.push(message); return true; };
  h.state.lookupGate = deferred();
  await flush(() => { refreshButton.props.onClick(clickEvent()); refreshButton.props.onClick(clickEvent()); });
  assert.equal(h.button("Refresh article").props["aria-disabled"], true);
  assert.equal(h.status(), "Fetching article…");
  assert.deepEqual(h.nonReads(), [lookup]);
  await flush(h.state.lookupGate.release);
  assert.deepEqual(h.nonReads(), [lookup, [articlePath, { ifRevision: "rev-1", ...found }]]);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /article text will update either way/);
  assert.equal(h.status(), "Title and article updated.");
  assert.equal(h.cardTitle(), found.title);
  assert.equal(h.readerItem().article_text, found.article_text);
  assert.equal(h.renderer.root.findByProps({ "aria-label": "Saved article" }).findByType("p").children.join(""), found.article_text);
  assert.equal(h.renderer.root.findAllByType("b").length, 0);
  assert.equal(h.button("Refresh title"), undefined);
  assert.equal(h.button("Retry with archives"), undefined);
});

for (const outcome of ["missing", "unchanged", "error"]) test(`article refresh does not write when lookup is ${outcome}`, async t => {
  const h = await fixture(t, true, sample);
  window.confirm = () => assert.fail("no confirmation for a miss or no-op");
  if (outcome === "missing") h.state.result = { title: null, article_text: " \n" };
  if (outcome === "unchanged") h.state.result = { title: sample.title, article_text: sample.article_text };
  if (outcome === "error") h.state.failLookup = true;
  await h.click("Refresh article");
  assert.deepEqual(h.nonReads(), [lookup]);
  assert.match(h.status(), { missing: /No title or article text found/, unchanged: /already up to date/, error: /lookup unavailable.*Try again/ }[outcome]);
  assert.deepEqual(h.readerItem(), sample);
});

for (const outcome of ["body only", "title only", "declined title"]) test(`article refresh writes only usable accepted fields (${outcome})`, async t => {
  const titleOnly = outcome === "title only";
  const item = titleOnly ? { ...sample, title: sample.content } : sample;
  const h = await fixture(t, true, item);
  if (titleOnly) h.state.result.article_text = null;
  if (outcome === "body only") h.state.result.title = null;
  window.confirm = message => {
    assert.equal(outcome, "declined title", "only prompt before replacing a meaningful title");
    assert.match(message, /article text will update either way/);
    return false;
  };
  await h.click("Refresh article");
  const changed = titleOnly ? { title: found.title } : { article_text: found.article_text };
  assert.deepEqual(h.nonReads(), [lookup, [articlePath, { ifRevision: "rev-1", ...changed }]]);
  assert.deepEqual(h.readerItem(), { ...item, ...changed, articleRevision: "rev-1-updated" });
  if (outcome === "declined title") assert.match(h.status(), /Kept the saved title/);
  if (titleOnly) assert.match(h.status(), /Title updated. No article text found/);
});

for (const [scenario, accept] of [["both", true], ["both", false], ["body", true], ["placeholder", false], ["same body", true]]) {
  test(`formatted Android article uses at most one prompt (${scenario}, accept=${accept})`, async t => {
    const item = { ...sample, articleHasHtml: true, ...(scenario === "placeholder" ? { title: sample.content } : {}) };
    const h = await fixture(t, true, item);
    if (scenario === "body") h.state.result.title = null;
    if (scenario === "same body") h.state.result.article_text = sample.article_text;
    const prompts = [];
    window.confirm = message => { prompts.push(message); return accept; };
    await h.click("Refresh article");
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0].includes("formatted article with plain text"), scenario !== "same body");
    assert.equal(prompts[0].includes(`Replace the saved title with “${found.title}”`), scenario === "both" || scenario === "same body");
    if (scenario === "placeholder") assert.match(prompts[0], /title will update either way/);
    const changes = {
      ...((accept && scenario !== "body") || scenario === "placeholder" ? { title: found.title } : {}),
      ...(accept && scenario !== "same body" ? { article_text: found.article_text } : {}),
    };
    assert.deepEqual(h.nonReads(), [lookup, ...(Object.keys(changes).length ? [[articlePath, { ifRevision: "rev-1", ...changes }]] : [])]);
    assert.equal(h.readerItem().articleHasHtml, changes.article_text ? undefined : true);
    assert.equal(h.readerItem().article_text, changes.article_text ?? item.article_text);
    assert.equal(h.readerItem().title, changes.title ?? item.title);
  });
}

for (const scenario of ["upgrade", "replace formatting", "decline formatting", "same copy", "expired"]) {
  test(`refresh with unchanged text compares markup and sends only a token for HTML (${scenario})`, async t => {
    const item = scenario === "upgrade" ? sample : { ...sample, articleHasHtml: true, articleHtmlHash: "original-format" };
    const h = await fixture(t, true, item);
    const articleToken = "opaque-reference";
    const articleHtmlHash = scenario === "same copy" ? item.articleHtmlHash : "new-format";
    h.state.result = { title: item.title, article_text: item.article_text, articleToken, articleHtmlHash };
    h.state.expiredToken = scenario === "expired";
    const prompts = [];
    window.confirm = message => { prompts.push(message); return scenario !== "decline formatting"; };
    await h.click("Refresh article");
    const writes = scenario !== "same copy" && scenario !== "decline formatting";
    assert.deepEqual(h.nonReads(), [lookup, ...(writes ? [[articlePath, { ifRevision: "rev-1", article_text: item.article_text, articleToken }]] : [])]);
    assert.deepEqual(prompts, scenario === "upgrade" || scenario === "same copy" ? [] :
      ["Replace the formatted article with a new formatted copy?"]);
    if (!writes || scenario === "expired") assert.deepEqual(h.readerItem(), item);
    else assert.deepEqual(h.readerItem(), { ...item, articleRevision: "rev-1-updated", articleHasHtml: true, articleHtmlHash });
    assert.match(h.status(), {
      upgrade: /Article updated/, "replace formatting": /Article updated/, "decline formatting": /Kept the formatted article/,
      "same copy": /Article already up to date/, expired: /formatted copy is no longer available.*Refresh article/,
    }[scenario]);
  });
}

for (const outcome of ["conflict", "miss", "unchanged", "deleted"]) test(`refresh reloads a concurrent change (${outcome}) without retrying`, async t => {
  const h = await fixture(t, true, sample);
  if (outcome === "miss") h.state.result = { title: null, article_text: null };
  if (outcome === "unchanged") h.state.result = { title: sample.title, article_text: sample.article_text };
  h.state.lookupGate = deferred();
  await h.click("Refresh article");
  if (outcome === "deleted") h.state.items = [];
  // A change invisible in the plaintext projection (e.g. Android formatting) still changes the revision.
  else h.state.items[0] = { ...sample, articleRevision: "rev-concurrent", articleHasHtml: true };
  await flush(h.state.lookupGate.release);
  const attemptedPatch = outcome === "conflict" || outcome === "deleted";
  assert.deepEqual(h.nonReads(), [lookup, ...(attemptedPatch ? [[articlePath, { ifRevision: "rev-1", ...found }]] : [])]);
  if (outcome === "deleted") {
    assert.match(h.status(), /That item is no longer available/);
    assert.equal(h.renderer.root.findAllByType(ItemReader).length, 0);
  } else {
    assert.match(h.status(), /This link changed/);
    assert.equal(h.readerItem().articleRevision, "rev-concurrent");
    assert.equal(h.readerItem().title, sample.title);
    assert.equal(h.readerItem().article_text, sample.article_text);
  }
});

test("workspace unmount prevents a late refresh confirmation or PATCH", async t => {
  const h = await fixture(t, true, sample);
  let confirmations = 0;
  window.confirm = () => { confirmations++; return true; };
  h.state.lookupGate = deferred();
  await h.click("Refresh article");
  assert.deepEqual(h.nonReads(), [lookup]);
  // Cross-tab logout removes App from Session while the lookup is in progress.
  await h.unmount();
  await flush(h.state.lookupGate.release);
  assert.equal(confirmations, 0);
  assert.deepEqual(h.nonReads(), [lookup]);
});

for (const stop of ["back", "edit", "logout", "timeout"]) test(`selected article polling aborts outstanding reads on ${stop}`, async t => {
  const h = await fixture(t, true, { ...sample, articlePending: true });
  h.state.calls.length = 0;
  h.state.detailGate = deferred();
  await h.fireTimer(delay => delay === 2000);
  const [poll] = h.state.calls;
  assert.equal(poll.url, "/api/items/link");
  assert.equal(poll.signal.aborted, false);
  if (stop === "back") await h.click("Back to collection");
  else if (stop === "edit") await h.click("Edit item");
  else if (stop === "logout") await h.unmount();
  else await h.fireTimer(delay => delay > 2000);
  assert.equal(poll.signal.aborted, true);
  const editor = stop === "edit" ? h.editor() : null;
  h.state.items[0] = { ...sample, ...found, articleRevision: "rev-late" };
  await flush(h.state.detailGate.release);
  assert.equal([...h.timers.values()].some(timer => timer.delay >= 2000), false);
  if (stop === "back") assert.equal(h.renderer.root.findAllByType(ItemReader).length, 0);
  if (editor) assert.equal(h.editor(), editor);
  if (stop !== "logout") assert.equal(h.cardTitle(), sample.title);
});

test("Cancel before Save performs no article lookup or item write", async t => {
  const h = await fixture(t, true);
  await h.setType("url");
  await h.click("Cancel");
  assert.deepEqual(h.nonReads(), []);
  assert.equal(h.renderer.root.findAllByType(ItemEditor).length, 0);
});
