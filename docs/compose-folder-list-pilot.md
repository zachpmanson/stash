# Android Compose folder-screen pilot

The pilot starts **after tapping a folder**. The existing folder route sends that folder's Layout (**List** for one column, **Grid** for two) to one native view. Both layouts default to the existing RN `ItemGrid` when the pilot is off. The home/root folder grid, map, Add, edit, archive, item detail and reader are unchanged.

RN still owns SQLite, ordering, refresh, and navigation. The Expo view receives ordered display rows and emits item clicks, item long-presses (IDs only), and refresh requests. Long-press opens the existing RN **Item options** modal with **Cancel**, **Move…**, and **Archive**. JS ignores item IDs no longer in the current folder's loaded rows, including when selecting a modal action. Kotlin performs no database writes and makes no network requests.

## Opt in

From this worktree with the usual Android toolchain and project dependencies:

```sh
pnpm exec expo prebuild --platform android --no-install
(cd android && ./gradlew assembleDebug -PstashComposeFolderList=true -PreactNativeArchitectures=x86_64)
```

Use `arm64-v8a` instead on an ARM64 emulator. The APK is `android/app/build/outputs/apk/debug/app-debug.apk` (`com.zachmanson.stash.debug`). Omit `-PstashComposeFolderList=true` to build the RN baseline. Only the opted-in Android **debug** variant includes the Compose view and this module's Compose runtime dependencies; release uses the disabled module even when the property is passed. The gate is native so it works in a self-contained debug APK with `__DEV__` off and no Metro. No generated Android files need to be tracked.

## Profile on a disposable device

Do not use the ordinary debuggable APK to judge scrolling performance. The optional `-PstashComposePreview=profile` flag builds the same bundled debug variant as a **non-debuggable** `com.zachmanson.stash.composepreview` install with backup disabled. Use it with `-PstashComposeFolderList=true` for Compose or without that property for the React Native control. If seeding with `run-as`, first build and install `-PstashComposePreview=seed` (same isolated ID and signer), seed only synthetic rows, then install the profile APK over it. Never sign into sync in either preview. Use the explicitly selected test serial. For a controlled AOT comparison, run `adb -s <serial> shell cmd package compile -v -m speed -f com.zachmanson.stash.composepreview` after **each** install and check that the reported `actualCompilerFilter` is `speed`, not `verify`. Remove the disposable package after testing. This is not a production Baseline Profile or a release build.

## Verify and measure

Use only an offline, disposable emulator with a fresh debug app. Do not sign into sync, import personal data, or install either APK onto owner/test devices. Use the same emulator snapshot and synthetic rows for both APKs. Test empty and populated folders in **both** layouts; include an odd number of items, mixed text/link/image/file cards, a GPS-tagged item, a link with cached article HTML, and rotated, missing, and unreadable thumbnails.

- Compare order, labels and offline previews against RN. Check that Grid has two equal-width columns in row order, the odd final card stays one column wide, and its empty state spans both columns. Toggle Map and back. Save a synthetic item with Add and verify it appears in DB order. In Edit Folder switch List ↔ Grid and verify the layout updates on return. Check that the home and archive screens are unchanged.
- In each layout, scroll away from the top, open the cached article, and return using the toolbar Back arrow. Verify the saved items redraw and the same card stays at the same vertical position. Repeat using Android edge-back. Tap the header title to return to the top. Pull to refresh in populated and empty folders and verify that the indicator clears.
- In both layouts, tap to open and separately long-press to show Item options without opening the item. Check Cancel is inert, Move opens the existing membership screen and changes are reflected on toolbar Back, and Archive removes the item from the folder and leaves it in the RN archive. With TalkBack, check card traversal and activation, the labelled **Item options** long-click action, modal buttons/dismissal, scrolling, and the **Refresh saved items** accessibility action.
- Repeat a fixed sequence of folder open, fast flings, then item open/back for each build. Compare median tap-to-first-visible-row and janky frame percentage over several cold and warm trials. On the disposable emulator, reset `adb -s <emulator-serial> shell dumpsys gfxinfo com.zachmanson.stash.debug reset` immediately before each scrolling trial and capture `dumpsys gfxinfo com.zachmanson.stash.debug framestats` afterward using that same serial. A Perfetto trace can separate frame timing from JS-to-native row transfer or thumbnail decode. Record row count, image mix, API/ABI and refresh rate with results. This compares two debug builds with different amounts of work per card, not release performance or the frameworks in isolation.

## Remaining differences from RN cards

- No favicons, link-thumbnail domain overlay, MIME subtype badge, listening progress, or reading/recipe times. Compose uses a simplified title/type-or-domain and calendar date instead of RN's per-type metadata and relative dates. The empty state omits the folder emoji.
- Previews are static, sampled bitmaps from app-private `file://` paths under files/cache only. No remote/content-URI fallback or explicit EXIF rotation handling. Missing or unreadable previews show a placeholder. Compose uses one preview ratio and padding scheme rather than RN's type-specific sizing. Cards in a Compose grid row keep their natural heights instead of stretching to match their neighbor.

Turn off the flag to use the RN cards. JS integration is covered by `node --test scripts/test-folder-feed-entry.cjs` (uses its existing isolated server test dependencies). Actual Compose layout, Back/scroll retention, touch and TalkBack behavior require the emulator checks above.
