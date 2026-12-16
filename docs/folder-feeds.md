# Private folder Atom feeds (review candidate)

Implements the explicit owner always-on policy in [zpm/stash#68](https://github.com/zachpmanson/stash/issues/68), superseding the earlier opt-in and restore-disable publication policy. **Not deployed by this change.** Every existing, new, restored or unarchived active logical folder automatically has a **private authenticated** Atom feed when backend hosting is configured. The feed policy introduced no public access, new listener or auth exception. Android sync is now available by default in all builds under [zpm/stash#86](https://github.com/zachpmanson/stash/issues/86); no build flag is required.

## Operator configuration — future owner-approved deployment only

The **existing** Hono/Node HTTP + raw WS service generates Atom on its existing port/database. No new listener, database, content schema/version or public exception. All paths, including feeds, **must remain behind existing Caddy Basic authentication**. Caddy alone validates passwords, overwrites `X-Auth-User`, preserves public Host and overwrites forwarded scheme. Do not expose the loopback origin or change the existing WS Origin protections. There is no Hono Basic checker, secret URL, token, signing key, JWT or reader-specific account.

Set **`FEED_BASE_URL=https://stash.zachmanson.com`** in the service environment *when* the owner approves deployment. It must be an explicit credential-free HTTPS **origin** (optional trailing slash, no path/query/fragment); invalid values fail startup, absent configuration leaves feed operations unavailable (503). Host/forwarding headers never construct feed links. The existing Caddy catch-all should require no feed exception. This document does not authorize editing/activating the host configuration.

Reader credentials are account-wide: provide the existing login only to a trusted reader/aggregator **at the component actually fetching** the feed. Copy only the clean HTTPS URL, never embed credentials in it. Archiving a folder blocks subsequent fetches; unarchiving restores availability at the same URL/IDs. Reader caches cannot be recalled. There is no per-folder enable/disable control.

## Android

Edit Folder → **Feed** is read-only status, clean URL copy and plaintext XML preview/refresh. Local folders become available after syncing to the backend; opening or saving a folder needs no publication command. Settings → Sync is available in every Android build, including releases, with its existing preparation, authentication and recovery barriers. iOS and web-native sync remain unavailable. Only a live authenticated session after a complete initial exchange can read feeds. Sign out cancels/drains requests, clears identity/confirmation and blocks late results. Network credentials remain private to the active session, never public status, logs, URLs or WebViews. Verified mobile logins are remembered only in platform secure storage; see [mobile saved login](mobile-sync-login.md).

The page shows Pending until backend confirmation; failures/unprepared/offline/recovery/unsupported states are Unavailable, not optimistic availability. It requires the explicit `policy:"always-on"` capability, so legacy backends cannot falsely promise automatic feeds even when a legacy feed was enabled. Refresh/Retry reads current state. Copy validates the matching folder's credential-free HTTPS URL. Preview displays **plaintext Atom XML in native Text**, not a WebView. Local changes/future eligible additions appear after sync; the phone need not stay online thereafter.

## HTTP contract

Every API/feed request independently requires exact trusted owner identity, before existence or conditional-cache checks. Legacy mutation requests retain existing JSON, CSRF marker/Origin, 64 KiB body and unknown-field/type validation. Errors are generic and contain no SQL/private paths.

- `GET /api/folders/:id/feed`: `{version:1, policy:"always-on", enabled:true, url, backend, limit:50}` for an active logical folder. `enabled` is a compatibility status, never a saved publication gate.
- `PUT /api/folders/:id/feed`: **only** `{enabled:boolean}` is accepted for validation, then rejected with **409** and a clear read-only/always-on error (both true and false). No state changes and no false success. Existing auth/CSRF/body/unknown-field/query checks still apply; unconfigured hosting → 503, ineligible/missing folder → 404.
- `GET /api/folders/:id/feed/preview`: read-only Atom; no-store.
- `GET` / `HEAD /feeds/folders/:id.atom`: **Atom 1.0 only**, `application/atom+xml; charset=utf-8`. Missing/ineligible folder → authenticated 404. No `.rss`, query overrides, generic SQL or HTML note viewer.

Feeds use private/no-cache + Vary Authorization, semantic ETags and Last-Modified. If-None-Match (including weak tags) can return 304 **only after auth/configuration/eligibility checks**. Date-only If-Modified-Since is deliberately ignored: second precision must not conceal sub-second edits. Poll no more often than every five minutes in readers; 304 still recomputes a bounded current projection rather than serving stale content. No content/membership/read/listening writes occur on feed reads.

## Content and publication metadata

Every folder feed and preview advertises the Stash favicon as both Atom `icon` and `logo`: `${FEED_BASE_URL}/assets/favicon.svg`. Empty feeds use it too; folder emoji and linked-site favicons do not override feed branding. The URL uses only the configured canonical origin, never request headers or embedded credentials. The existing favicon route stays authenticated, so readers must authenticate image fetches as well as feed fetches; reader-side icon caches may need refreshing. Introducing this metadata advances existing feed metadata once without changing feed/entry identities, entry dates or replicated data.

At most the newest **50 active text/link candidates**, `created_at DESC, id ASC`, in the selected logical folder. Membership generation duplicates collapse via indexed ID selection; orphan rows and other folders cannot leak. Invalid legacy link URLs are omitted, without unbounded backfill. This is **not** full export/backfill.

The entire serialized UTF-8 Atom document, including XML escapes and metadata, must fit in **2 MiB minus 1 KiB**. Include complete entries newest first; stop before the next one would overflow. This keeps the same story intact across multiple folders, never cuts an HTML tag and lets a long article use space left by shorter ones. There is no 12,000-character article cutoff. Only a legacy plaintext article too large for an otherwise empty feed needs clipping (reserve 8 KiB for feed metadata). Title, note, description and source URL limits remain 500, 8,000, 2,000 and 4,096 respectively; clipped text shows `[Truncated]`. A reader may impose its own storage limit or ignore updates to an already imported ID.

Notes remain plaintext, with title or first line / Untitled note. Links use a credential-free HTTP(S) alternate URL. When available, the server rebuilds the saved article HTML into allowed headings, paragraphs, lists, quotes, links, images and other reading markup. Saved HTML uses a bounded parser (up to 1 MiB of input, independent of Web’s 100,000-character extraction and 256 KiB formatting limits). A process-local cache holds at most 100 derived article projections with a 16 MiB string budget, keyed by the exact URL and HTML; every poll still checks current membership and source data. Descriptions are escaped as text. HTML is XML-escaped inside `content type="html"`, not passed through as raw XML or CDATA. Otherwise the entry uses `content type="text"` with the URL, description and available plaintext. The feed and preview use the same renderer. Reading them never fetches articles or images, runs scripts or includes Stash media, enclosures, device paths, location, settings or listening progress. **External images** reference the original remote hosts: readers that load them can disclose the reader's request to those hosts. Local/private literal addresses and obvious tracking pixels are filtered, but Stash cannot verify DNS, redirects or every tracker on the reader's behalf.

`folder_feeds` and `feed_entries` are **server-only, non-CRR tables in the same SQLite file**. Stable UUID URNs and the folder URL survive rename/edit/archive/unarchive/restore. Entries retain creation/published time and record server-observed significant exported-content changes using hashes and stable publication dates; they do not invent precise offline edit times from db_version. Polling/unexported fields do not advance them. Folder rename advances feed metadata only. Metadata records are retained to preserve identities when items return to the bounded window; they contain hashes/IDs/times, not extra content copies.

Publication uses the existing logical folder predicate, including add-wins survival: an archived folder is unavailable; a deleted tombstone is unavailable unless surviving item membership keeps the logical folder active. Missing/physically deleted folders are unavailable. Unarchiving or restoring logical membership automatically restores availability. Removed memberships, deleted/archived items disappear from output, not reader caches. The obsolete `enabled` column and its legacy maintenance triggers remain for non-destructive compatibility but have **no effect on publication**; no bulk metadata rewrite or CRDT/schema version bump is needed. Feed/entry IDs, semantic hashes and publication times are retained. GET status does not allocate or rewrite metadata; render/preview allocate it lazily as before.

## Backup/recovery

Private whole-DB snapshots include IDs/hashes/timestamps and obsolete flags. **Stop the service** and use the existing `pnpm db backup …` / `pnpm db restore …` helper. Restore preserves metadata exactly and **active folders immediately resume private authenticated feeds** when the service starts. Restoring no longer clears flags or promises publication-disablement; review the snapshot **before** restarting if restored content is sensitive. Keep the service stopped until recovery review completes. Native backup replay never carries server feed metadata; logical active content follows the same automatic policy after sync.

Do not restore by copying a SQLite file over live state. A raw filesystem copy cannot be distinguished from ordinary restart; no false raw-copy detection is claimed. Existing schema/identity/clock validation, rollback backups, private permissions, CRSQLite finalization, replacement-file journaling, atomic rename and stale-WAL removal remain intact. Ordinary restarts retain identities/dates. Existing private-backup/rollback discipline remains mandatory.

## Validation (disposable only)

From `spikes/crsqlite-expo/server` (Node 24 devshell; retains the pinned 24.18 header workaround):

```sh
nix develop --command pnpm install --frozen-lockfile
nix develop --command pnpm typecheck
nix develop --command pnpm build
nix develop --command pnpm test
nix develop --command env NODE_PATH="$PWD/node_modules" node --test ../../../scripts/test-restore-merge.mjs
package=$(nix build .#crsqlite-sync --cores 2 --max-jobs 1 --no-link --print-out-paths)
STASH_TEST_SERVER_ENTRY="$package/dist/src/server.js" nix develop --command pnpm test
STASH_TEST_SERVER_ENTRY="$package/dist/src/server.js" nix develop --command bash -c \
  'CADDY_BIN=$(command -v caddy) CHROMIUM_BIN=$(command -v chromium) node test/browser-smoke.mjs'
```

The devshell supplies disposable Caddy, Chromium and Python feedparser. Tests use fresh loopback ephemeral ports/temp profiles/synthetic credentials/records; Python actually fetches authenticated Atom through Caddy. Missing/wrong credentials cannot distinguish missing/active feeds or obtain 304. Existing browser cached-Basic cross-origin WS regression remains. Real native replica helpers test HTTP↔WS content, membership and archive behavior; Android tests invoke actual TSX hooks/handlers with controlled native/session boundaries, not a physical-device E2E claim.

Always-on policy tests cover legacy disabled metadata, rejected toggles, new/restored/unarchived active folders, auth-before-304, semantic identity/dates, and actual native read/copy/preview/lifecycle handlers. Tests are synthetic/disposable only; no production or phone access is authorized.

Root `pnpm lint`, preparation/lifecycle/restore/recovery/UI/teardown suites remain required. Debug APK: `pnpm prebuild --platform android --no-install`, then CPU-capped, no-daemon Gradle `assembleDebug -PreactNativeArchitectures=arm64-v8a`, with `ANDROID_HOME`; no sync build flag is needed. Verify `.debug` application ID, embedded `assets/index.android.bundle` (`debuggableVariants=[]`) and ARM64 `libcrsqlite.so`. **No phone/ADB or production tests/deploys.**
