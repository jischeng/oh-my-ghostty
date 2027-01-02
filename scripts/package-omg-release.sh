#!/bin/bash
# Public macOS release of OMG 1.x. Builds the committed HEAD as OMG.app
# (com.jischeng.omg, data in `omg`), signs it with the persistent self-signed
# OMG release certificate that 0.x releases used, and writes:
#   OMG-<v>-macos-aarch64.dmg     manual install, and the Sparkle enclosure 0.x updates to
#   OMG-<v>-macos-aarch64.tar.gz  the nsh updater archive 1.x updates from
#   latest.json(.sig)             nsh update manifest
#   appcast.xml                   Sparkle feed for 0.x (this item first, older items kept)
#   altstore-source.json          carried over so the 0.x iOS source keeps resolving
#   SHA256SUMS.txt
# Never installs, replaces or starts an app.
#
# Needs: `source ~/.config/secrets/omg-release-signing/signing.env`,
#   OMG_UPDATER_KEY  nsh keygen secret matching UPDATER_PUBLIC_KEY below,
#   SPARKLE_BIN      directory with Sparkle's sign_update (EdDSA key in the login Keychain),
#   OMG_PREVIOUS_RELEASE_DIR  previous release's appcast.xml and altstore-source.json,
#   OMG_RUNTIME_DIR  staged session-runtime (default target/omgd/session-runtime).
set -euo pipefail
cd "$(dirname "$0")/.."
repo=$PWD
dest=${1:?usage: $0 OUTPUT_DIR}
notes=${2:-}
REPO_SLUG=jischeng/oh-my-ghostty
RELEASE_ID=com.jischeng.omg
DATA_DIR_NAME=omg
UPDATER_PUBLIC_KEY=V9EiyNZ2wa7MsrChNPe39NNrktaUtvSzrUSc0x++C+Q=
# 0.x's Sparkle rejects an update that drops its EdDSA key (it allows rotation,
# not removal), so every release app keeps SUPublicEDKey.
SPARKLE_PUBLIC_KEY=5oid6CANuDnOWeNWfNljTv/mzdKBVGMw1o5j7naHwYY=

[[ ! -e "$dest" ]] || { echo "Choose a fresh output directory instead of $dest" >&2; exit 1; }
[[ "$(uname -m)" == arm64 ]] || { echo "Release builds are arm64-only for now" >&2; exit 1; }
: "${OMG_SIGNING_IDENTITY:?source the private signing.env}"
: "${OMG_SIGNING_KEYCHAIN:?source the private signing.env}"
: "${OMG_UPDATER_KEY:?set OMG_UPDATER_KEY to the nsh updater secret key}"
: "${SPARKLE_BIN:?set SPARKLE_BIN to Sparkle tools bin/}"
: "${OMG_PREVIOUS_RELEASE_DIR:?set OMG_PREVIOUS_RELEASE_DIR}"
[[ "${OMG_SIGNING_MODE:-self-signed}" == self-signed ]] || { echo "only self-signed releases are supported" >&2; exit 1; }
[[ "$OMG_SIGNING_IDENTITY" =~ ^[0-9A-Fa-f]{40}$ ]] || { echo "OMG_SIGNING_IDENTITY must be the certificate fingerprint" >&2; exit 1; }
for f in "$OMG_PREVIOUS_RELEASE_DIR/appcast.xml" "$OMG_PREVIOUS_RELEASE_DIR/altstore-source.json" "$SPARKLE_BIN/sign_update" "$OMG_UPDATER_KEY"; do
  [[ -f "$f" ]] || { echo "missing $f" >&2; exit 1; }
done
[[ -z "$(git status --porcelain --untracked-files=no)" ]] || { echo "Commit the release first: it builds HEAD" >&2; exit 1; }
runtime=${OMG_RUNTIME_DIR:-$repo/target/omgd/session-runtime}
[[ -d "$runtime" ]] || { echo "missing session runtime $runtime" >&2; exit 1; }

version=$(python3 -c 'import json; print(json.load(open("nsh.json"))["version"])')
build=$(python3 -c 'import json; print(json.load(open("nsh.json"))["build"])')
revision=$(git rev-parse HEAD)
tag="v$version"
name="OMG-$version-macos-aarch64"
fp=$(tr '[:lower:]' '[:upper:]' <<<"$OMG_SIGNING_IDENTITY")

mkdir -p "$(dirname "$dest")"
dest="$(cd "$(dirname "$dest")" && pwd)/$(basename "$dest")"
work="$(mktemp -d "$(dirname "$dest")/.omg-release.XXXXXX")"
trap 'rm -rf "$work"' EXIT
mkdir "$work/src" "$work/out"
git archive HEAD | tar -x -C "$work/src"
python3 - "$work/src/nsh.json" "$RELEASE_ID" "$REPO_SLUG" "$UPDATER_PUBLIC_KEY" <<'EOF'
import json, sys
path, app_id, slug, key = sys.argv[1:]
manifest = json.load(open(path))
manifest["id"] = app_id
manifest["updater"] = {"github": slug, "publicKey": key}
json.dump(manifest, open(path, "w"), indent=2)
EOF

# Compile the release identity into the native code too (see paths.rs, secret.rs).
export OMG_APP_ID=$RELEASE_ID OMG_DATA_DIR_NAME=$DATA_DIR_NAME
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$repo/target/release-cargo}"
(cd "$work/src" && scripts/package-omg-macos.sh "$work/pkg" "$runtime")
app="$work/pkg/OMG.app"
info="$app/Contents/Info.plist"
[[ "$(plutil -extract CFBundleIdentifier raw "$info")" == "$RELEASE_ID" ]] || { echo "unexpected bundle id" >&2; exit 1; }
plutil -replace CFBundleVersion -string "$build" "$info"
plutil -replace OMGSourceRevision -string "$revision" "$info"
plutil -replace SUPublicEDKey -string "$SPARKLE_PUBLIC_KEY" "$info"
plutil -replace SUEnableAutomaticChecks -bool false "$info"

# Sign nexd, then the app, pinned to the release certificate. The session
# runtime keeps its ad hoc signatures: its manifest hashes those exact bytes.
bash scripts/release/signing-python.sh unlock
sign() {
  local target=$1 id=$2
  codesign --force --sign "$fp" --keychain "$OMG_SIGNING_KEYCHAIN" --options 0 --timestamp=none \
    -i "$id" --requirements "=designated => identifier \"$id\" and certificate leaf = H\"$fp\"" "$target"
}
sign "$app/Contents/MacOS/nexd" "$RELEASE_ID.nexd"
sign "$app" "$RELEASE_ID"
codesign --verify --deep --strict "$app"
expected="designated => identifier \"$RELEASE_ID\" and certificate leaf = H\"$fp\""
actual=$(codesign -d -r- "$app" 2>&1 | grep '^designated')
[[ "$(tr '[:lower:]' '[:upper:]' <<<"$actual")" == "$(tr '[:lower:]' '[:upper:]' <<<"$expected")" ]] || { echo "designated requirement mismatch: $actual" >&2; exit 1; }
python3 "$work/src/scripts/build-omgd.py" --verify "$app/Contents/Resources/session-runtime"
"$app/Contents/MacOS/nexd" --version

# Archives. Sparkle gets the DMG; the nsh updater gets the tar.gz.
out="$work/out"
(cd "$work/pkg" && COPYFILE_DISABLE=1 tar -czf "$out/$name.tar.gz" OMG.app)
mkdir "$work/dmg"
ditto "$app" "$work/dmg/OMG.app"
ln -s /Applications "$work/dmg/Applications"
hdiutil create -quiet -volname "OMG $version" -srcfolder "$work/dmg" -format UDZO "$out/$name.dmg"

notes_args=()
[[ -n "$notes" ]] && notes_args=(--notes "$notes")
"$(command -v nsh)" update-manifest --entry "$work/src" --key "$OMG_UPDATER_KEY" \
  --base-url "https://github.com/$REPO_SLUG/releases/download/$tag" "${notes_args[@]}" \
  -o "$out" "$out/$name.tar.gz"

sparkle_sig=$("$SPARKLE_BIN/sign_update" --account "$RELEASE_ID" -p "$out/$name.dmg")
python3 - "$OMG_PREVIOUS_RELEASE_DIR/appcast.xml" "$out/appcast.xml" "$version" "$build" \
  "https://github.com/$REPO_SLUG/releases/download/$tag/$name.dmg" "$(stat -f %z "$out/$name.dmg")" \
  "$sparkle_sig" "${notes:-}" <<'EOF'
import sys, email.utils, xml.etree.ElementTree as ET
prev, dest, version, build, url, length, sig, notes = sys.argv[1:]
SP = "http://www.andymatuschak.org/xml-namespaces/sparkle"
ET.register_namespace("sparkle", SP)
tree = ET.parse(prev)
channel = tree.getroot().find("channel")
for old in channel.findall("item"):
    if old.findtext(f"{{{SP}}}version") == build:
        channel.remove(old)
item = ET.Element("item")
def sub(tag, text, **attrs):
    e = ET.SubElement(item, tag, attrs)
    e.text = text
    return e
sub("title", version)
sub("pubDate", email.utils.formatdate(localtime=True))
sub(f"{{{SP}}}version", build)
sub(f"{{{SP}}}shortVersionString", version)
sub(f"{{{SP}}}minimumSystemVersion", "14.0")
sub(f"{{{SP}}}hardwareRequirements", "arm64")
if notes:
    sub("description", open(notes).read(), **{f"{{{SP}}}format": "markdown"})
ET.SubElement(item, "enclosure", {"url": url, "length": length, "type": "application/octet-stream",
                                  f"{{{SP}}}edSignature": sig})
first = channel.find("item")
channel.insert(list(channel).index(first) if first is not None else len(channel), item)
ET.indent(tree, space="    ")
tree.write(dest, xml_declaration=True, encoding="utf-8")
EOF
"$SPARKLE_BIN/sign_update" --account "$RELEASE_ID" --verify "$out/$name.dmg" "$sparkle_sig"
# The key Sparkle will read from the updated app must be the one signing it.
[[ "$("$SPARKLE_BIN/generate_keys" --account "$RELEASE_ID" -p | tail -1)" == "$SPARKLE_PUBLIC_KEY" ]] || { echo "Sparkle key mismatch" >&2; exit 1; }
[[ "$(plutil -extract SUPublicEDKey raw "$app/Contents/Info.plist")" == "$SPARKLE_PUBLIC_KEY" ]] || { echo "missing SUPublicEDKey" >&2; exit 1; }
cp "$OMG_PREVIOUS_RELEASE_DIR/altstore-source.json" "$out/"
(cd "$out" && shasum -a 256 "$name.dmg" "$name.tar.gz" latest.json > SHA256SUMS.txt)
mv "$work/pkg/OMG.app" "$out/OMG.app"
mv "$out" "$dest"
echo "Release $tag ($build, $revision) in $dest"
