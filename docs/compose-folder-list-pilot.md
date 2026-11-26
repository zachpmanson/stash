# Android Compose folder-list pilot

The pilot starts **after tapping a folder**, and only if that folder's Layout is **List** (one column). The RN list remains the default. The root folder grid, two-column item grid, map, add/edit, item detail and reader remain RN. SQLite, ordering, refresh and navigation are still owned by RN. The local Expo module receives display rows and emits only item clicks and refresh requests; it doesn't write to SQLite or fetch images.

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

Use only an offline, disposable emulator with a fresh debug app. Do not sign into sync, import personal data, or install either APK onto owner/test devices. Use synthetic text and bundled/local images in an empty List folder and a larger one; keep a Grid control folder. Use the same emulator snapshot and synthetic rows for both APKs.

- Check item order, labels and offline previews; missing/unreadable thumbnails must not crash. Include rotated photos in the fixture to catch orientation differences. From a nonzero list offset, open a saved article with cached HTML. Return using the toolbar Back arrow, then repeat with the Android edge-back gesture. Verify the list is still drawn and the article row returns to the same vertical position. Tap the header title to return to the top. Pull to refresh in both populated and empty folders and check the indicator clears. Also try TalkBack traversal, row activation, scroll, and the list's refresh action. Check Android back/gesture navigation, the grid/map controls and the existing add button.
- Repeat a fixed sequence of folder open, fast flings, then item open/back for each build. Compare median tap-to-first-visible-row and janky frame percentage over several cold and warm trials. On the disposable emulator, reset `adb -s <emulator-serial> shell dumpsys gfxinfo com.zachmanson.stash.debug reset` immediately before each scrolling trial and capture `dumpsys gfxinfo com.zachmanson.stash.debug framestats` afterward using that same serial. A Perfetto trace can separate frame timing from JS-to-native row transfer or thumbnail decode. Record row count, image mix, API/ABI and refresh rate with results. This compares two debug builds with different amounts of work per card, not release performance or the frameworks in isolation.

Pilot differences: no item long-press (Move/Archive), remote favicons, listening progress or read/recipe-time labels. Cards use a simplified date/type label and static sampled thumbnails from app-private `file://` paths only. Turn off the flag for full RN card parity. JS integration is covered by `node --test scripts/test-folder-feed-entry.cjs` (uses its existing isolated server test dependencies); native behavior and measurement require the emulator checks above.
