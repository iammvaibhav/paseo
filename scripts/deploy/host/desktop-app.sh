#!/usr/bin/env bash
# Build the unsigned desktop app in this checkout (the current directory) and
# install it as /Applications/Paseo.app. Run by scripts/deploy/main.ts on the
# desktop builder, in two steps, because every host waits for the others
# between them:
#
#   desktop-app.sh build     steps 1 and 2, while the installed app keeps running
#   desktop-app.sh install   step 3
#
#   1. build unsigned (bare build:desktop hangs on notarization; an ad-hoc
#      hardened build crashes at launch with a dyld Team ID mismatch), as the
#      .app only: the release config's dmg and zip targets cost minutes of CPU
#      and a mounted image for Spotlight and Gatekeeper, and nothing installs them
#   2. copy the installed app to "Paseo (Orig).app" (fallback = previous build)
#   3. quit → rm -rf → cp -R → open. Never cp -R onto an existing bundle: it
#      merges files and mixes signatures.
set -euo pipefail

STEP="${1:-}"
APP="/Applications/Paseo.app"
ORIG="/Applications/Paseo (Orig).app"

# Build into release.noindex: Spotlight skips a directory whose name ends in
# .noindex (checked on macOS 27.2, where a .metadata_never_index marker no
# longer works). `release` stays a symlink to it, so electron-builder's output
# setting and every other script keep their path.
OUT="packages/desktop/release.noindex"
LINK="packages/desktop/release"

find_built() { find "$OUT" -maxdepth 2 -name 'Paseo.app' -type d | head -n 1; }

build_app() {
  if [[ -d "$LINK" && ! -L "$LINK" ]]; then
    [[ ! -e "$OUT" ]] || { echo "both $LINK and $OUT exist; move one aside" >&2; exit 1; }
    mv "$LINK" "$OUT"
  fi
  mkdir -p "$OUT"
  ln -sfn release.noindex "$LINK"

  echo "building desktop app (unsigned, .app only)"
  CSC_IDENTITY_AUTO_DISCOVERY=false pnpm run build:desktop -c.mac.target=dir
  [[ -n "$(find_built)" ]] || { echo "build finished but no Paseo.app under $OUT" >&2; exit 1; }

  if [[ -d "$APP" ]]; then
    rm -rf "$ORIG"
    cp -R "$APP" "$ORIG"
    echo "previous build saved as $ORIG"
  fi

  # build:desktop cleans packages/*/dist, which deletes the daemon's web UI
  # bundle; the daemon reads it per request, so putting it back is enough.
  if [[ ! -f packages/server/dist/server/web-ui/index.html ]]; then
    pnpm run build:daemon-web-ui || echo "warning: daemon web UI rebuild failed"
  fi
}

install_app() {
  local built
  built="$(find_built)"
  [[ -n "$built" ]] || { echo "no built Paseo.app under $OUT" >&2; exit 1; }
  if pgrep -f "$APP/Contents/MacOS/" >/dev/null; then
    osascript -e 'tell application "Paseo" to quit' >/dev/null 2>&1 || true
    for _ in $(seq 1 20); do
      pgrep -f "$APP/Contents/MacOS/" >/dev/null || break
      sleep 0.5
    done
    pkill -f "$APP/Contents/MacOS/" >/dev/null 2>&1 || true
    sleep 1
  fi
  rm -rf "$APP"
  cp -R "$built" "$APP"
  open "$APP" || echo "warning: could not open $APP; open it manually"
  echo "installed $APP"
}

case "$STEP" in
  build) build_app ;;
  install) install_app ;;
  *)
    echo "usage: desktop-app.sh build|install" >&2
    exit 1
    ;;
esac
