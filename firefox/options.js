"use strict";

const signIn = document.getElementById("sign-in");
const load = document.getElementById("load");
const form = document.getElementById("settings");
const folder = document.getElementById("folder");
const save = document.getElementById("save-default");
const status = document.getElementById("status");

function placeholder(text) {
  folder.replaceChildren(new Option(text, ""));
  folder.disabled = true;
  save.disabled = true;
}

signIn.addEventListener("click", async () => {
  signIn.disabled = true;
  try {
    await browser.runtime.sendMessage("sign-in");
    status.textContent = "Finish signing in to Stash in the new tab, then load your folders here.";
  } catch {
    status.textContent = "Couldn't open Stash. Open https://stash.zachmanson.com/ in a regular Firefox tab, sign in, then load folders.";
  } finally {
    signIn.disabled = false;
  }
});

load.addEventListener("click", async () => {
  load.disabled = true;
  placeholder("Loading folders…");
  status.textContent = "Loading folders…";
  try {
    const [result, { defaultFolderId }] = await Promise.all([
      browser.runtime.sendMessage("folders"),
      browser.storage.local.get("defaultFolderId")
    ]);
    if (result?.error) throw new Error(result.error);
    if (!Array.isArray(result?.folders)) throw new Error("Couldn't load folders. Sign in to Stash and try again.");
    if (!result.folders.length) {
      placeholder("No active folders");
      status.textContent = "Create or unarchive a folder in Stash, then load folders again.";
      return;
    }
    folder.replaceChildren(new Option("Choose a folder…", ""), ...result.folders.map(
      ({ id, name }) => new Option(name, id)
    ));
    const current = result.folders.find(({ id }) => id === defaultFolderId);
    folder.value = current?.id ?? "";
    folder.disabled = false;
    status.textContent = current ? `Current default: ${current.name}.` : defaultFolderId ?
      "The old default folder was removed or archived. Choose a new default." : "Choose a default folder.";
  } catch (error) {
    placeholder("Load folders first");
    status.textContent = error.message || "Couldn't load folders. Sign in to Stash and try again.";
  } finally {
    load.disabled = false;
  }
});

folder.addEventListener("change", () => { save.disabled = !folder.value; });
form.addEventListener("submit", async event => {
  event.preventDefault();
  if (save.disabled || !folder.value) return;
  const selected = folder.selectedOptions[0];
  folder.disabled = true;
  save.disabled = true;
  load.disabled = true;
  try {
    await browser.storage.local.set({ defaultFolderId: selected.value });
    status.textContent = `Default folder set to ${selected.textContent}. You can now save links with the toolbar button.`;
  } catch {
    save.disabled = false;
    status.textContent = "Couldn't store the default folder. Try setting it again.";
  } finally {
    folder.disabled = false;
    load.disabled = false;
  }
});
