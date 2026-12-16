import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../options.js", import.meta.url), "utf8");

function optionsHarness({ stored, response }) {
  const status = {};
  const messages = [];
  const saves = [];
  class Element {
    constructor() { this.handlers = new Map(); }
    addEventListener(type, fn) { this.handlers.set(type, fn); }
    async fire(type) { await this.handlers.get(type)({ preventDefault() {} }); }
    replaceChildren(...children) { this.children = children; }
    get selectedOptions() { return this.children.filter(child => child.value === this.value); }
  }
  class Option {
    constructor(textContent, value) { Object.assign(this, { textContent, value }); }
  }
  const elements = new Map(["sign-in", "load", "settings", "folder", "save-default"].map(id => [id, new Element()]));
  elements.set("status", status);
  runInNewContext(source, {
    document: { getElementById: id => elements.get(id) },
    Option,
    browser: {
      runtime: { sendMessage: async message => { messages.push(message); return response; } },
      storage: { local: {
        get: async () => ({ defaultFolderId: stored }),
        set: async prefs => saves.push({ ...prefs })
      } }
    }
  });
  return {
    signIn: elements.get("sign-in"), load: elements.get("load"),
    form: elements.get("settings"), folder: elements.get("folder"),
    save: elements.get("save-default"), status, messages, saves
  };
}

test("options does nothing on load, restores a preference after loading and persists only the selected ID", async () => {
  const displayName = "<img src=x onerror=alert(1)>";
  const h = optionsHarness({ stored: "old", response: {
    folders: [{ id: "old", name: "Old" }, { id: "new", name: displayName }]
  } });
  assert.deepEqual(h.messages, []);
  assert.deepEqual(h.saves, []);
  await h.signIn.fire("click");
  await h.load.fire("click");
  assert.deepEqual(h.messages, ["sign-in", "folders"]);
  assert.equal(h.folder.value, "old");
  assert.equal(h.save.disabled, true);
  assert.equal(h.folder.children[2].textContent, displayName);
  h.folder.value = "new";
  await h.folder.fire("change");
  await h.form.fire("submit");
  assert.deepEqual(h.saves, [{ defaultFolderId: "new" }]);
  assert.equal(h.status.textContent, `Default folder set to ${displayName}. You can now save links with the toolbar button.`);
  assert.deepEqual(h.messages, ["sign-in", "folders"]);
});

test("options does not substitute a different folder if the stored folder is gone", async () => {
  const h = optionsHarness({ stored: "removed", response: { folders: [{ id: "active", name: "Active" }] } });
  await h.load.fire("click");
  assert.equal(h.folder.value, "");
  assert.equal(h.save.disabled, true);
  assert.match(h.status.textContent, /removed or archived/);
  assert.deepEqual(h.saves, []);
});

test("options leaves no selectable default if no active folders exist or sign-in fails", async () => {
  for (const response of [{ folders: [] }, { error: "Sign in to Stash" }]) {
    const h = optionsHarness({ stored: "old", response });
    await h.load.fire("click");
    assert.equal(h.folder.disabled, true);
    assert.equal(h.save.disabled, true);
    assert.match(h.status.textContent, /Create or unarchive|Sign in/);
    assert.deepEqual(h.saves, []);
  }
});
