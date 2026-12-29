#!/bin/bash
# Open a macOS development bundle without replacing an installed application.
# Keep the user's shell, PATH and XDG directories intact. Only the OMG
# session server and plugins need separate locations for a preview.
set -euo pipefail
app="${1:-target/omg-macos/OMG.app}"
if [[ ! -x "$app/Contents/MacOS/OMG" || ! -x "$app/Contents/MacOS/nexd" ]]; then
  echo "Expected an OMG development bundle at $app" >&2
  exit 1
fi
app="$(cd "$app" && pwd -P)"
profile="${OMG_PREVIEW_HOME:-$HOME/Library/Application Support/omg-nex-dev/preview}"
mkdir -p "$profile"
profile="$(cd "$profile" && pwd -P)"
exec open -n --env "NEX_HOME=$profile/server" --env "OMG_CONFIG_DIR=$profile/config" \
  --env "NEX_SERVER_BIN=$app/Contents/MacOS/nexd" "$app"
