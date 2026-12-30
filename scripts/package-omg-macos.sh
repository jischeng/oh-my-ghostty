#!/bin/bash
# Ad-hoc development build only. Never replaces or starts an installed app.
set -euo pipefail
cd "$(dirname "$0")/.."
dest="${1:-target/omg-macos}"
runtime="${2:-target/omgd/session-runtime}"
if [[ -e "$dest" || -L "$dest" ]]; then
  echo "Choose a fresh output directory instead of $dest" >&2
  exit 1
fi
case "$(uname -m)" in
  arm64) arch=aarch64 ;;
  x86_64) arch=x86_64 ;;
  *) echo "Unsupported macOS architecture" >&2; exit 1 ;;
esac
if [[ ! -d "$runtime" && $# -lt 2 ]]; then
  python3 scripts/build-omgd.py
fi
python3 scripts/build-omgd.py --verify "$runtime"
mkdir -p "$(dirname "$dest")"
work="$(mktemp -d "$(dirname "$dest")/.omg-package.XXXXXX")"
trap 'rm -rf "$work"' EXIT
export NEX_VERSION="$(python3 -c 'import json; print(json.load(open("nsh.json"))["version"])')"
export OMG_VERSION="$NEX_VERSION"
export COPYFILE_DISABLE=1
cargo build --release --locked --manifest-path crates/nexd/Cargo.toml
nsh package --target macos --arch "$arch" --sign - -o "$work/nsh"
mkdir "$work/result"
app="$work/result/OMG.app"
mv "$work/nsh/OMG.app" "$app"
server="$app/Contents/MacOS/nexd"
cp "${CARGO_TARGET_DIR:-crates/nexd/target}/release/nexd" "$server"
cp -R "$runtime" "$app/Contents/Resources/session-runtime"
cp LICENSE THIRD_PARTY_NOTICES.md assets/icon/LICENSE.omg "$app/Contents/Resources/"
codesign --force --sign - --timestamp=none "$server"
codesign --force --sign - --timestamp=none --preserve-metadata=entitlements,flags "$app"
codesign --verify --deep --strict "$app"
python3 scripts/build-omgd.py --verify "$app/Contents/Resources/session-runtime"
"$server" --version
archive="OMG-$NEX_VERSION-macos-$arch.tar.gz"
(
  cd "$work/result"
  tar -czf "$archive" OMG.app
  shasum -a 256 "$archive" > "$archive.sha256"
)
mv "$work/result" "$dest"
echo "Packaged $dest/$archive"
