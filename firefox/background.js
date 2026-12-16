"use strict";

const STASH_ORIGIN = "https://stash.zachmanson.com";
const STASH_PAGE = `${STASH_ORIGIN}/`;
const LOAD_TIMEOUT = 10000;
const REQUEST_TIMEOUT = 8000;
const REPEAT_DELAY = 2000;
const SETTINGS_MENU = "stash-default-folder";
const LOGIN = "Open the extension settings, choose Sign in to Stash, then try again.";
const CHOOSE = "Choose an active default folder in the extension settings.";
const UNKNOWN_SAVE = "Couldn't confirm the save. Check Stash before clicking again.";
const TAB_UNAVAILABLE = `Couldn't open Stash for the request. ${LOGIN}`;
const RESTORE_ACCESS = `Open Firefox's about:addons → Save to Stash → Permissions and Data, enable access to ${STASH_ORIGIN}, then try again.`;

function capture(tab) {
  if (typeof tab.url !== "string" || tab.url.length > 4096 || tab.url.includes("\0")) return null;
  let url;
  try { url = new URL(tab.url); } catch { return null; }
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.href.length > 4096) {
    return null;
  }
  const title = typeof tab.title === "string"
    ? tab.title.replace(/\0/g, "").trim().slice(0, 500).replace(/[\uD800-\uDBFF]$/, "")
    : "";
  return { type: "url", content: url.href, title: title || null };
}

// This function runs in Firefox's default ISOLATED world in the top frame.
// MV3 content-script fetch uses the document's origin and Firefox's HTTP auth cache.
// No extension-origin request, page scripts, credentials, or redirect targets are used.
async function stashRequest(page, operation, item, timeout) {
  if (location.href !== page || location.origin !== new URL(page).origin) return { kind: "wrong-page" };
  if (operation !== "folders" && operation !== "save") return { kind: "wrong-page" };
  const write = operation === "save";
  const endpoint = new URL(write ? "/api/items" : "/api/folders", page).href;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(endpoint, {
      method: write ? "POST" : "GET",
      mode: "same-origin",
      credentials: "same-origin",
      // Stash's document defaults to no-referrer, which can make Firefox send
      // Origin: null on a same-origin POST. Keep a same-origin referrer only.
      referrerPolicy: "same-origin",
      redirect: "error",
      cache: "no-store",
      signal: controller.signal,
      ...(write ? {
        headers: { "Content-Type": "application/json", "X-Stash-Request": "1" },
        body: JSON.stringify(item)
      } : {})
    });
    if (response.redirected || response.url !== endpoint) return { kind: "failed" };
    if (!response.ok) return { kind: "http", status: response.status };
    if (!/^application\/json(?:;|$)/i.test(response.headers.get("Content-Type") || "")) {
      return { kind: "failed" };
    }
    const data = await response.json();
    if (!write && response.status === 200 && Array.isArray(data)) {
      const folders = data.filter(folder => folder?.archived_at === null &&
        typeof folder.id === "string" && folder.id.length > 0 && folder.id.length <= 200 &&
        !folder.id.includes("\0") && typeof folder.name === "string")
        .map(({ id, name }) => ({ id, name }));
      return { kind: "ok", folders };
    }
    if (write && response.status === 201 && typeof data?.id === "string" && data.id) {
      return { kind: "ok" };
    }
    return { kind: "failed" };
  } catch {
    return { kind: "failed" };
  } finally {
    clearTimeout(timer);
  }
}

async function withStashTab(use) {
  if (!await browser.permissions.contains({ origins: [`${STASH_ORIGIN}/*`] })) {
    throw new Error(RESTORE_ACCESS);
  }
  // Never reuse a pre-existing tab, including the separate, visible sign-in tab.
  const owned = await browser.tabs.create({ url: STASH_PAGE, active: false });
  let revoked = false;
  let loaded = false;
  let settle;
  const ready = new Promise(resolve => { settle = resolve; });
  const timeout = setTimeout(() => settle(false), LOAD_TIMEOUT);

  function revoke() {
    revoked = true;
    settle(false);
  }
  function usable(tab) {
    return !revoked && !tab.active && tab.windowId === owned.windowId && tab.url === STASH_PAGE;
  }
  function inspect(tab) {
    if (tab.active || tab.windowId !== owned.windowId ||
        (tab.url && tab.url !== STASH_PAGE && tab.url !== "about:blank")) {
      revoke();
    } else if (usable(tab) && tab.status === "complete") {
      loaded = true;
      settle(true);
    }
  }
  function updated(id, changes, tab) {
    if (id !== owned.id) return;
    if (loaded && (changes.status === "loading" || changes.url !== undefined)) revoke();
    else if (changes.status !== undefined || changes.url !== undefined) inspect(tab);
  }
  function activated({ tabId }) { if (tabId === owned.id) revoke(); }
  function removed(id) { if (id === owned.id) revoke(); }
  browser.tabs.onUpdated.addListener(updated);
  browser.tabs.onActivated.addListener(activated);
  browser.tabs.onRemoved.addListener(removed);
  browser.tabs.onDetached.addListener(removed);

  try {
    const current = await browser.tabs.get(owned.id).catch(() => null);
    if (current) inspect(current);
    else revoke();
    if (!await ready) throw new Error(TAB_UNAVAILABLE);
    clearTimeout(timeout);
    return await use(async (operation, item = null) => {
      const tab = await browser.tabs.get(owned.id).catch(() => null);
      if (!tab || !usable(tab) || tab.status !== "complete") throw new Error(TAB_UNAVAILABLE);
      let result;
      try {
        [result] = await browser.scripting.executeScript({
          target: { tabId: owned.id, frameIds: [0] },
          func: stashRequest,
          args: [STASH_PAGE, operation, item, REQUEST_TIMEOUT]
        });
      } catch {
        // A navigation or connection loss after dispatch may conceal a committed write.
        result = null;
      }
      return result?.frameId === 0 && result.result ? result.result : { kind: "failed" };
    });
  } finally {
    clearTimeout(timeout);
    if (!revoked) {
      const tab = await browser.tabs.get(owned.id).catch(() => null);
      if (tab && usable(tab)) await browser.tabs.remove(owned.id).catch(() => {});
    }
    browser.tabs.onUpdated.removeListener(updated);
    browser.tabs.onActivated.removeListener(activated);
    browser.tabs.onRemoved.removeListener(removed);
    browser.tabs.onDetached.removeListener(removed);
  }
}

async function activeFolders(request) {
  const result = await request("folders");
  if (result.kind === "ok") return result.folders;
  if (result.status === 401 || result.status === 403) throw new Error(LOGIN);
  throw new Error(`Couldn't load Stash folders. ${LOGIN}`);
}

function saveStatus(result) {
  if (result.kind === "ok") return;
  if (result.kind === "wrong-page") throw new Error(TAB_UNAVAILABLE);
  if (result.status === 401) throw new Error(LOGIN);
  if (result.status === 404) throw new Error(`The default folder is no longer available. ${CHOOSE}`);
  if (result.status >= 400 && result.status < 500) {
    throw new Error(`Stash rejected the save (HTTP ${result.status}). Check your access and default folder.`);
  }
  throw new Error(UNKNOWN_SAVE);
}

// Runs in the clicked tab, not Stash. The page can observe DOM changes, so
// never include the folder name, extension URL or any other private data here.
function showSavedToast(url) {
  if (location.href !== url || document.hidden || document.contentType !== "text/html" || !document.body) return false;
  const toast = document.createElement("div");
  toast.setAttribute("role", "status");
  toast.style.cssText = `all: initial; position: fixed; top: 16px; right: 16px; z-index: 2147483647;
    pointer-events: none; padding: 10px 16px; border-radius: 10px; background: #16161c;
    color: white; box-shadow: 0 2px 12px #0004; font: 600 14px/20px system-ui, sans-serif;`;
  document.body.append(toast);
  toast.textContent = "✓ Saved to Stash";
  setTimeout(() => toast.remove(), 2400);
  return true;
}

async function report(tabId, state, message, savedUrl) {
  const badge = { busy: "…", saved: "✓", error: "!" }[state];
  const color = { busy: "#46576b", saved: "#17663c", error: "#a22929" }[state];
  // Firefox blocks injection on some pages (e.g. its PDF viewer). Fall back
  // to a system notification there, without turning a saved link into an error.
  let shown = false;
  if (state === "saved") {
    try {
      const [result] = await browser.scripting.executeScript({
        target: { tabId, frameIds: [0] }, func: showSavedToast, args: [savedUrl]
      });
      shown = result?.result === true;
    } catch { /* Restricted, closed or navigated tab. */ }
  }
  await Promise.allSettled([
    browser.action.setBadgeText({ tabId, text: badge }),
    browser.action.setBadgeBackgroundColor({ tabId, color }),
    browser.action.setTitle({ tabId, title: `Save to Stash — ${message}` }),
    ...(state === "busy" || shown ? [] : [browser.notifications.create("stash-save-status", {
      type: "basic", iconUrl: browser.runtime.getURL("stash.svg"), title: "Save to Stash", message
    })])
  ]);
}

let inFlight = null;
const recent = new Map();

async function onSave(tab) {
  const item = capture(tab);
  if (!item) {
    await report(tab.id, "error", "Open an HTTP or HTTPS page with a URL Stash can save.");
    return;
  }
  const now = Date.now();
  for (const [url, until] of recent) if (until <= now) recent.delete(url);
  if (inFlight === item.content || recent.has(item.content)) return;
  if (inFlight !== null) {
    await report(tab.id, "error", "Another link is being saved. Try again when it finishes.");
    return;
  }
  inFlight = item.content;
  let attemptedWrite = false;
  try {
    const { defaultFolderId } = await browser.storage.local.get("defaultFolderId");
    if (!defaultFolderId) {
      await report(tab.id, "error", `Link not saved. ${CHOOSE}`);
      await browser.runtime.openOptionsPage().catch(() => {});
      return;
    }
    await report(tab.id, "busy", "Saving…");
    const folder = await withStashTab(async request => {
      const folders = await activeFolders(request);
      const target = folders.find(folder => folder.id === defaultFolderId);
      if (!target) throw new Error(`The default folder was removed or archived. ${CHOOSE}`);
      attemptedWrite = true;
      saveStatus(await request("save", { ...item, folderId: target.id }));
      return target;
    });
    await report(tab.id, "saved", `Saved to ${folder.name}.`, tab.url);
  } catch (error) {
    await report(tab.id, "error", error.message || "Couldn't save. Check Stash before trying again.");
  } finally {
    if (attemptedWrite) recent.set(item.content, Date.now() + REPEAT_DELAY);
    inFlight = null;
  }
}

browser.action.onClicked.addListener(onSave);
browser.runtime.onInstalled.addListener(() => {
  browser.menus.create({ id: SETTINGS_MENU, title: "Default folder settings…", contexts: ["action"] });
});
browser.menus.onClicked.addListener(({ menuItemId }) => {
  if (menuItemId === SETTINGS_MENU) return browser.runtime.openOptionsPage();
});

browser.runtime.onMessage.addListener((message, sender) => {
  if (sender.id !== browser.runtime.id || sender.url !== browser.runtime.getURL("options.html")) return;
  if (message === "sign-in") {
    return browser.tabs.create({ url: STASH_PAGE, active: true }).then(() => ({ ok: true }));
  }
  if (message === "folders") {
    return withStashTab(activeFolders).then(
      folders => ({ folders }), error => ({ error: error.message || "Couldn't load folders." })
    );
  }
  // No message, navigation, or settings action can dispatch a write.
});
