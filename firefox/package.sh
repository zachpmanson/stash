#!/bin/sh
set -eu
cd "$(dirname "$0")"
mkdir -p dist
jar --create --file dist/save-to-stash.xpi --no-manifest \
  manifest.json background.js options.html options.js options.css stash.svg
printf '%s\n' "Created firefox/dist/save-to-stash.xpi (unsigned)"
