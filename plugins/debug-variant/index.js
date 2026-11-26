const {
  withAppBuildGradle,
  withDangerousMod,
} = require("@expo/config-plugins");
const fs = require("fs");
const path = require("path");

// Debug builds get their own app label and applicationId suffix so they can
// be installed and identified alongside the release build:
//   - label:   "Stash (debug)"   (via a debug source-set manifest overlay)
//   - app id:  com.zachmanson.stash.debug
//   - self-contained: debug APKs embed the JS bundle (debuggableVariants = [])
//     so the app needs no Metro at runtime — wireless ADB + Metro reverse
//     tunnels are unreliable for "Unable to load script"
// Both edits live in the generated android/ dir, so they must be re-applied
// by this plugin on every `expo prebuild`.
module.exports = function withDebugVariant(config) {
  // 1. Write android/app/src/debug/AndroidManifest.xml — the Android build
  //    system merges this overlay into debug builds only, overriding the label.
  config = withDangerousMod(config, [
    "android",
    (config) => {
      const projectRoot = config.modRequest.projectRoot;
      const debugSrc = path.join(
        projectRoot,
        "android",
        "app",
        "src",
        "debug",
      );
      fs.mkdirSync(debugSrc, { recursive: true });
      const manifest = path.join(debugSrc, "AndroidManifest.xml");
      const content = `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android"
          xmlns:tools="http://schemas.android.com/tools">
  <application android:label="Stash (debug)" android:allowBackup="\${stashDebugAllowBackup}" tools:replace="android:label,android:allowBackup" />
</manifest>
`;
      fs.writeFileSync(manifest, content);
      return config;
    },
  ]);

  // 2. Keep the normal debug app separate from a disposable profiling app.
  // `seed` permits run-as for synthetic fixtures; `profile` enables ART AOT.
  config = withAppBuildGradle(config, (config) => {
    let contents = config.modResults.contents;
    if (!contents.includes('def stashComposePreview =')) {
      const updated = contents.replace(
        /(\s*buildTypes\s*\{\s*debug\s*\{[^}]*?)(\})/,
        (match, head) => {
          // avoid double-application if the block already has it
          if (head.includes("applicationIdSuffix")) return match;
          return `${head}
            def stashComposePreview = project.findProperty('stashComposePreview')
            if (stashComposePreview && !(stashComposePreview in ['seed', 'profile'])) {
                throw new GradleException('stashComposePreview must be seed or profile')
            }
            applicationIdSuffix(stashComposePreview ? '.composepreview' : '.debug')
            manifestPlaceholders['stashDebugAllowBackup'] = stashComposePreview ? 'false' : 'true'
            if (stashComposePreview == 'profile') {
                debuggable false
            }
        }`;
        },
      );
      if (updated !== contents) {
        config.modResults.contents = updated;
      }
    }
    return config;
  });

  // 3. Make the debug build self-contained: force JS bundling for the debug
  //    variant so the APK doesn't need Metro at runtime. Without this the
  //    debug app fetches its JS from a dev server and fails with
  //    "Unable to load script" over wireless ADB.
  config = withAppBuildGradle(config, (config) => {
    let contents = config.modResults.contents;
    if (!contents.includes("debuggableVariants = []")) {
      const updated = contents.replace(
        /(\s*\/\/ debuggableVariants = \["liteDebug", "prodDebug"\])/,
        (...args) => `${args[1]}\n    debuggableVariants = []`,
      );
      if (updated !== contents) {
        config.modResults.contents = updated;
      }
    }
    return config;
  });

  return config;
};
