# Save to Stash for Firefox

Saves the current tab’s URL and visible title to your default folder on
`https://stash.zachmanson.com/`. No confirmation step after setup.

## Install locally

1. In desktop Firefox **140 or newer**, open `about:debugging#/runtime/this-firefox`.
2. Choose **Load Temporary Add-on…** and select `firefox/manifest.json` from this
   checkout (or select the unsigned XPI built below).
3. Open Firefox’s Extensions panel and pin **Save to Stash** to the toolbar.

Temporary add-ons are removed on Firefox restart. An ordinary permanent install
requires a Mozilla-signed XPI; the local build does not sign or publish anything.

## Set up and save

1. Click the toolbar button with a normal web page open. If no default is set,
   the extension opens settings without saving. You can also right-click its
   toolbar button → **Default folder settings…**.
2. In settings, choose **Sign in to Stash**. The regular Stash page opens in
   Firefox’s default container. Sign in using Firefox’s native HTTP login dialog
   if prompted; the add-on does not see or store the username or password.
3. Return to settings, choose **Load folders**, select an active folder, and
   choose **Set default**.
4. On any HTTP(S) page you want to save, click the toolbar button once. A **✓**
   badge and brief **Saved to Stash** toast confirm success. If Firefox cannot
   display the toast on that page, the extension requests a system notification
   instead. **!** indicates an error. Hover over the toolbar icon for details.

If the default goes away or is archived, choose another one in settings. If
access expires, sign in again and click again; logging in does not retry a save.
If Firefox site access was revoked, open `about:addons` → **Save to Stash** →
**Permissions and Data**, enable access to `https://stash.zachmanson.com`, and try again.
If Firefox couldn’t confirm a save, **check Stash before retrying** (the connection
may have been lost after Stash saved it).

## Build and test

From the repo root, in the repository devshell (`direnv allow` once):

```sh
direnv exec . node --test firefox/test/*.test.mjs
direnv exec . sh firefox/package.sh
direnv exec . jar --list --file firefox/dist/save-to-stash.xpi
```

The tests use fake browser APIs and fetch responses, not a live Stash instance.
For a browser smoke test use a disposable Firefox profile and a mock server, and
change `STASH_ORIGIN` in `background.js` and the corresponding `host_permissions`
entry in `manifest.json` **in a disposable add-on copy only**. Never click to save
against the production origin in the test profile.

## Data and safeguards

- The add-on only reads the clicked tab’s URL/title on toolbar invocation
  (`activeTab`). It sends those two fields (and the selected folder ID) only to
  Stash. No analytics, all-sites access, or private-window support. Extension
  storage contains only the locally selected default folder ID.
- After a confirmed save, the add-on uses `activeTab` to display a temporary,
  non-interactive message on the original page. The page can observe that this
  happened. The message does not include the folder name or any Stash data.
- A short-lived, add-on-created tab at the fixed Stash origin makes same-origin
  requests using Firefox’s existing login in the default container. The add-on
  never reads credentials or sends them itself. It refuses redirects for API
  fetches and uses Stash’s existing JSON and `X-Stash-Request` CSRF checks. Options
  and web pages cannot trigger writes. Sign in outside a custom Firefox container
  to share the default-container login used by the add-on. For safety, the
  add-on may leave a transport tab open if it can no longer verify the tab or
  if you switch to it, move it, or navigate it.
- A save checks the folder before issuing one POST, suppresses overlapping saves
  and quick repeat clicks for the same URL, and never retries automatically. A
  subsequent distinct click can save the same link again: the server does not
  provide an idempotency key. If a folder is archived exactly between the check
  and the POST, the existing server API may still accept the save.
