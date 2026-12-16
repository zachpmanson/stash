import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../background.js", import.meta.url), "utf8");
const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));
const origin = "https://stash.zachmanson.com";
const root = `${origin}/`;
const optionsURL = "moz-extension://unit-test/options.html";
const tab = { id: 1, url: "https://example.org/story#part", title: "The <real> title \u0000  " };
const folders = [
  { id: "active", name: "Reading", archived_at: null },
  { id: "archive", name: "Archive", archived_at: 123 },
  { id: "missing-status", name: "Not known active" }
];

function event() {
  const listeners = new Set();
  return {
    addListener: fn => listeners.add(fn),
    removeListener: fn => listeners.delete(fn),
    fire: (...args) => [...listeners].map(fn => fn(...args)),
    get count() { return listeners.size; }
  };
}

function harness({ defaultFolderId = "active", docURL = root, createdURL = root,
  createdStatus = "complete", hostGranted = true, sourceURL = tab.url, blocked = false } = {}) {
  const calls = { requests: [], creates: [], removes: [], titles: [], badges: [], notices: [], injections: [],
    permissionChecks: [], options: 0, toasts: [] };
  const held = new Map();
  let nextId = 9;
  let now = 0;
  const browser = {
    action: {
      onClicked: event(),
      setTitle: async ({ title }) => calls.titles.push(title),
      setBadgeText: async ({ text }) => calls.badges.push(text),
      setBadgeBackgroundColor: async () => {}
    },
    notifications: { create: async (_, { message }) => calls.notices.push(message) },
    storage: { local: { get: async () => ({ defaultFolderId }) } },
    permissions: { contains: async ({ origins }) => {
      calls.permissionChecks.push([...origins]);
      return hostGranted;
    } },
    tabs: {
      onUpdated: event(), onActivated: event(), onRemoved: event(), onDetached: event(),
      create: async ({ url, active }) => {
        calls.creates.push({ url, active });
        const created = { id: nextId++, windowId: 4, url: createdURL, active, status: createdStatus };
        held.set(created.id, created);
        return { ...created };
      },
      get: async id => {
        if (!held.has(id)) throw new Error("Tab closed");
        return { ...held.get(id) };
      },
      remove: async id => {
        calls.removes.push(id);
        held.delete(id);
        browser.tabs.onRemoved.fire(id);
      }
    },
    scripting: {
      executeScript: async ({ target, func, args }) => {
        calls.injections.push({ tabId: target.tabId, frameIds: [...target.frameIds] });
        if (target.tabId === tab.id) {
          if (blocked) throw Error("Page does not permit injection");
          const invokeToast = runInNewContext(`(${func.toString()})`, {
            location: new URL(sourceURL),
            document: {
              contentType: "text/html",
              createElement: () => ({ style: {}, setAttribute() {}, remove() { calls.toasts.pop(); } }),
              body: { append: node => calls.toasts.push(node) }
            },
            setTimeout: fn => { calls.dismiss = fn; }
          });
          return [{ frameId: 0, result: invokeToast(...args) }];
        }
        const invoke = runInNewContext(`(${func.toString()})`, {
          URL, AbortController, setTimeout, clearTimeout,
          location: new URL(docURL),
          fetch: async (url, init) => {
            const { signal, ...rest } = init;
            assert.ok(signal instanceof AbortSignal);
            calls.requests.push({ url, ...JSON.parse(JSON.stringify(rest)) });
            return api(url, init);
          }
        });
        return [{ frameId: 0, result: await invoke(...args) }];
      }
    },
    runtime: {
      id: "save-to-stash@zachmanson.com",
      onInstalled: event(), onMessage: event(),
      getURL: path => `moz-extension://unit-test/${path}`,
      openOptionsPage: async () => { calls.options++; }
    },
    menus: { onClicked: event(), create: () => {} }
  };
  const responses = {
    folders: [200, folders],
    items: [201, { id: "saved" }],
    beforeResponse: async () => {}
  };
  async function api(url, init) {
    await responses.beforeResponse(url, init);
    const [status, data, overrides] = responses[new URL(url).pathname.split("/").pop()];
    return {
      status, url, redirected: false, ok: status >= 200 && status < 300,
      headers: new Headers({ "Content-Type": "application/json; charset=UTF-8" }),
      json: async () => data,
      ...overrides
    };
  }
  runInNewContext(source, { browser, setTimeout, clearTimeout, URL, Date: { now: () => now } });
  return {
    browser, calls, responses, held,
    advance: delay => { now += delay; },
    click: (source = tab) => browser.action.onClicked.fire(source)[0],
    message: (request, sender = { id: browser.runtime.id, url: optionsURL }) =>
      browser.runtime.onMessage.fire(request, sender)[0],
    writes: () => calls.requests.filter(request => request.method === "POST")
  };
}

function plain(value) { return JSON.parse(JSON.stringify(value)); }

const expectedTitle = "The <real> title";

test("manifest scopes persistent access to Stash and discloses URL and title transmission", () => {
  assert.deepEqual(manifest.host_permissions, [`${origin}/*`]);
  assert.ok(manifest.permissions.includes("activeTab"));
  assert.ok(!manifest.permissions.some(permission => ["tabs", "cookies", "webRequest"].includes(permission)));
  assert.equal(manifest.action.default_popup, undefined);
  assert.equal(manifest.content_scripts, undefined);
  assert.equal(manifest.externally_connectable, undefined);
  assert.equal(manifest.incognito, "not_allowed");
  assert.deepEqual(manifest.browser_specific_settings.gecko.data_collection_permissions.required,
    ["browsingActivity", "websiteContent"]);
});

test("one click sends one same-origin JSON save in the owned Stash tab", async () => {
  const h = harness();
  await h.click();
  assert.deepEqual(h.calls.creates, [{ url: root, active: false }]);
  assert.deepEqual(h.calls.requests.map(r => [r.method, r.url]), [
    ["GET", `${origin}/api/folders`], ["POST", `${origin}/api/items`]
  ]);
  assert.deepEqual(h.calls.injections, [
    { tabId: 9, frameIds: [0] }, { tabId: 9, frameIds: [0] }, { tabId: tab.id, frameIds: [0] }
  ]);
  assert.deepEqual(h.calls.removes, [9]);
  assert.equal(h.browser.tabs.onUpdated.count, 0);
  assert.equal(h.calls.toasts[0].textContent, "✓ Saved to Stash");
  h.calls.dismiss();
  assert.equal(h.calls.toasts.length, 0);
  assert.deepEqual(h.calls.notices, [], "no duplicate system notification");
  assert.equal(h.calls.badges.at(-1), "✓");
  for (const { mode, credentials, referrerPolicy, redirect, cache } of h.calls.requests) {
    assert.deepEqual({ mode, credentials, referrerPolicy, redirect, cache }, {
      mode: "same-origin", credentials: "same-origin", referrerPolicy: "same-origin",
      redirect: "error", cache: "no-store"
    });
  }
  assert.deepEqual(h.writes()[0].headers, { "Content-Type": "application/json", "X-Stash-Request": "1" });
  assert.deepEqual(JSON.parse(h.writes()[0].body), {
    type: "url", content: tab.url, title: expectedTitle, folderId: "active"
  });
});

test("a restricted or navigated tab falls back to system notification without retrying the save", async () => {
  for (const options of [{ blocked: true }, { sourceURL: tab.url + "-changed" }]) {
    const h = harness(options);
    await h.click();
    assert.equal(h.calls.toasts.length, 0);
    assert.deepEqual(h.calls.notices, ["Saved to Reading."]);
    assert.equal(h.calls.badges.at(-1), "✓");
    assert.equal(h.writes().length, 1);
  }
});

test("missing host access prevents a transport tab or write and explains how to restore it", async () => {
  const h = harness({ hostGranted: false });
  await h.click();
  assert.equal(h.calls.badges.at(-1), "!");
  const instruction = h.calls.notices.at(-1);
  assert.match(instruction, /about:addons → Save to Stash → Permissions and Data/);
  assert.ok(instruction.includes(`enable access to ${origin}`));
  assert.deepEqual(plain(await h.message("folders")), { error: instruction });
  assert.deepEqual(h.calls.permissionChecks, [manifest.host_permissions, manifest.host_permissions]);
  assert.deepEqual(h.calls.creates, []);
  assert.deepEqual(h.calls.injections, []);
  assert.deepEqual(h.calls.requests, []);
});

test("a loading transport tab waits for completion before saving", async () => {
  const h = harness({ createdStatus: "loading" });
  const saving = h.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.calls.creates, [{ url: root, active: false }]);
  assert.deepEqual(h.calls.injections, []);
  const transport = h.held.get(9);
  transport.status = "complete";
  h.browser.tabs.onUpdated.fire(9, { status: "complete" }, { ...transport });
  await saving;
  assert.deepEqual(h.calls.requests.map(r => r.method), ["GET", "POST"]);
  assert.deepEqual(h.calls.removes, [9]);
  assert.equal(h.calls.toasts.length, 1);
});

test("login is native navigation; loading folders and untrusted messages cannot write", async () => {
  const h = harness();
  assert.equal(h.message({ url: tab.url, title: "Forged title" }), undefined);
  assert.equal(h.message("folders", { id: h.browser.runtime.id, url: root }), undefined);
  assert.equal(h.message("folders", { id: "other-extension", url: optionsURL }), undefined);
  assert.equal(h.message("save"), undefined);
  assert.deepEqual(plain(await h.message("sign-in")), { ok: true });
  assert.deepEqual(plain(await h.message("folders")), { folders: [{ id: "active", name: "Reading" }] });
  assert.deepEqual(h.calls.creates, [{ url: root, active: true }, { url: root, active: false }]);
  assert.deepEqual(h.calls.removes, [10]);
  assert.deepEqual(h.calls.requests.map(r => r.method), ["GET"]);
});

test("unsupported, credential-bearing, and oversized URL captures never open Stash", async () => {
  for (const url of ["about:blank", "file:///test", "javascript:alert(1)",
    "https://user:pass@example.org/", `https://example.org/${"a".repeat(4096)}`]) {
    const h = harness();
    await h.click({ ...tab, url });
    assert.equal(h.calls.creates.length, 0);
    assert.match(h.calls.notices[0], /HTTP or HTTPS/);
  }
});

test("title can be empty or trimmed to the API limit without splitting a surrogate pair", async () => {
  for (const [title, expected] of [[undefined, null], ["x".repeat(499) + "😀", "x".repeat(499)]]) {
    const h = harness();
    await h.click({ ...tab, title });
    assert.equal(JSON.parse(h.writes()[0].body).title, expected);
  }
});

test("no default opens settings without saving; missing or archived default does not fall back", async () => {
  const unset = harness({ defaultFolderId: null });
  await unset.click();
  assert.equal(unset.calls.creates.length, 0);
  assert.equal(unset.calls.options, 1);
  assert.match(unset.calls.notices.at(-1), /Link not saved/);
  for (const defaultFolderId of ["archive", "removed", "missing-status"]) {
    const h = harness({ defaultFolderId });
    await h.click();
    assert.equal(h.calls.requests.length, 1);
    assert.equal(h.writes().length, 0);
    assert.match(h.calls.notices.at(-1), /removed or archived/);
  }
});

test("401, redirects, and invalid folder responses never fall through to a write", async () => {
  const cases = [
    [[401, {}], /Sign in to Stash/],
    [[200, folders, { redirected: true, url: `${origin}/somewhere-else` }], /Couldn't load/],
    [[200, "not a folder list"], /Couldn't load/],
    [[200, folders, { headers: new Headers({ "Content-Type": "text/html" }) }], /Couldn't load/]
  ];
  for (const [response, notice] of cases) {
    const h = harness();
    h.responses.folders = response;
    await h.click();
    assert.equal(h.writes().length, 0);
    assert.match(h.calls.notices.at(-1), notice);
  }
});

test("refuses redirected, navigated, or user-activated transport tabs", async () => {
  const redirected = harness({ createdURL: "https://example.org/redirected" });
  await redirected.click();
  assert.equal(redirected.calls.injections.length, 0);
  assert.equal(redirected.calls.removes.length, 0);

  for (const docURL of [`${root}#incoming-capture`, "https://example.org/other-origin"]) {
    const navigated = harness({ docURL });
    await navigated.click();
    assert.equal(navigated.calls.requests.length, 0);
  }

  for (const takeOver of [
    h => h.browser.tabs.onActivated.fire({ tabId: 9 }),
    h => h.browser.tabs.onUpdated.fire(9, { status: "loading" }, { ...h.held.get(9), status: "loading" }),
    h => h.browser.tabs.onDetached.fire(9)
  ]) {
    const h = harness();
    h.responses.beforeResponse = takeOver.bind(null, h);
    await h.click();
    assert.equal(h.calls.injections.length, 1);
    assert.equal(h.writes().length, 0);
    assert.equal(h.calls.removes.length, 0);
  }
});

test("overlapping and immediately repeated clicks never dispatch a second POST", async () => {
  const h = harness();
  let unblock;
  let arrived;
  const postArrived = new Promise(resolve => { arrived = resolve; });
  const block = new Promise(resolve => { unblock = resolve; });
  h.responses.beforeResponse = async (_url, { method }) => {
    if (method === "POST") { arrived(); await block; }
  };
  const saving = h.click();
  await postArrived;
  await h.click({ ...tab, title: "Changed after clicking" });
  await h.click({ ...tab, id: 2, url: "https://other.example/" });
  assert.match(h.calls.notices.at(-1), /Another link is being saved/);
  unblock();
  await saving;
  await h.click();
  assert.equal(h.writes().length, 1);
  h.advance(2500);
  await h.click();
  assert.equal(h.writes().length, 2);
});

test("failed or ambiguous writes are not retried and do not show success", async () => {
  for (const [status, hint] of [[401, /Sign in/], [404, /no longer available/],
    [403, /rejected the save/], [503, /Check Stash before clicking again/],
    [201, /Check Stash before clicking again/], [null, /Check Stash before clicking again/]]) {
    const h = harness();
    h.responses.items = [status, {}];
    if (status === null) h.responses.beforeResponse = async (_, { method }) => {
      if (method === "POST") throw new Error("Lost response after dispatch");
    };
    await h.click();
    await h.click();
    assert.equal(h.writes().length, 1);
    assert.equal(h.calls.toasts.length, 0);
    assert.match(h.calls.notices.at(-1), hint);
    assert.equal(h.calls.badges.at(-1), "!");
  }
});
