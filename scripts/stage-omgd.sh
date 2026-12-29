#!/bin/bash
# Copy a trusted OMG runtime beside the development nexd, never into an app.
set -euo pipefail
cd "$(dirname "$0")/.."
source_dir="${1:-target/omgd/session-runtime}"
destination="${CARGO_TARGET_DIR:-crates/nexd/target}/Resources/session-runtime"
if [[ $# -eq 0 ]]; then
  if [[ ! -d "$source_dir" ]]; then
    python3 scripts/build-omgd.py
  fi
  python3 scripts/build-omgd.py --verify "$source_dir"
fi
if [[ ! -f "$source_dir/omgd" ]]; then
  echo "Missing omgd in $source_dir" >&2
  exit 1
fi
mkdir -p "$(dirname "$destination")"
staging="$(mktemp -d "$(dirname "$destination")/omg-stage.XXXXXX")"
trap 'rm -rf "$staging"' EXIT

for file in omgd revision snapshot-revision LICENSE.herdr LICENSE.termio THIRD-PARTY-NOTICES; do
  cp "$source_dir/$file" "$staging/"
done
if [[ -f "$source_dir/LICENSE.ghostty" ]]; then
  cp "$source_dir/LICENSE.ghostty" "$staging/"
fi
cp "$source_dir"/libghostty-vt.*.dylib "$staging/"
for binary in "$staging/omgd" "$staging"/*.dylib; do
  codesign --verify --strict "$binary"
done
cmp "$source_dir/omgd" "$staging/omgd"
"$staging/omgd" version
if [[ -e "$destination" || -L "$destination" ]]; then
  if diff -qr "$staging" "$destination" >/dev/null; then
    echo "Runtime already staged at $destination"
    exit 0
  fi
  echo "Another runtime already exists at $destination. Use OMG_RUNTIME_DIR to select a different bundle." >&2
  exit 1
fi
mv "$staging" "$destination"
echo "Staged runtime $(cat "$destination/revision") in $destination"
