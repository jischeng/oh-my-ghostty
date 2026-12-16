#!/bin/bash
set -euo pipefail

if [[ $# -ne 1 || ! "$1" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "usage: OMG_SIGNING_IDENTITY=<certificate> PREVIOUS_TAG=vX.Y.Z $0 OMG_VERSION" >&2
  exit 64
fi
: "${OMG_SIGNING_IDENTITY:?source the persistent signing.env before release packaging}"
: "${PREVIOUS_TAG:?set PREVIOUS_TAG to the previous published OMG tag}"

omg_version=$1
repo_root=$(git rev-parse --show-toplevel)
cd "$repo_root"
build_root="$repo_root/.release-build/$omg_version"
artifacts="$build_root/artifacts"
prev_altstore_dir=""
mount_base=""
_strtmp=""
cleanup() {
  if [[ -n "$mount_base" ]]; then
    hdiutil detach "$mount_base/mnt" -force >/dev/null 2>&1 || true
    rm -rf "$mount_base"
  fi
  if [[ -n "$prev_altstore_dir" ]]; then
    rm -rf "$prev_altstore_dir"
  fi
  if [[ -n "$_strtmp" ]]; then
    rm -f "$_strtmp"
  fi
}
trap cleanup EXIT
signing_mode=$(bash dist/macos/signing-python.sh policy)
[[ "$signing_mode" == self-signed || "$signing_mode" == developer-id ]] || {
  echo "public releases require persistent self-signed or Developer ID signing" >&2; exit 1;
}
# Fail before signing any architecture or removing existing artifacts.
if [[ "$signing_mode" == self-signed ]]; then
  bash dist/macos/signing-python.sh unlock
fi

# Auto-discover preserved previous signed app for DR continuity check when unset.
if [[ -z "${OMG_PREVIOUS_SIGNED_APP:-}" ]]; then
  prev_ver="${PREVIOUS_TAG#v}"
  for candidate in \
    "$repo_root/.release-build/$prev_ver/universal/Release/OMG.app" \
    "$repo_root/.release-build/$prev_ver/arm64/Release/OMG.app"; do
    if [[ -d "$candidate" ]]; then
      if codesign -d -r- "$candidate" 2>&1 | grep -q 'designated =>' &&
         ! codesign -d -r- "$candidate" 2>&1 | grep -q 'cdhash'; then
        export OMG_PREVIOUS_SIGNED_APP="$candidate"
        printf 'previous_signed_app=%s\n' "$OMG_PREVIOUS_SIGNED_APP"
        break
      fi
    fi
  done
fi

release_requirement=

for arch in arm64 x86_64 universal; do
  app="$build_root/$arch/Release/OMG.app"
  [[ -x "$app/Contents/MacOS/omg" ]] || { echo "missing $app" >&2; exit 1; }
  OMG_SKIP_POST_SIGN_VERIFY=1 dist/macos/sign_omg_app.sh "$app"
  check_args=(verify "$app")
  if [[ -n "${OMG_PREVIOUS_SIGNED_APP:-}" ]]; then
    check_args+=(--previous "$OMG_PREVIOUS_SIGNED_APP")
  fi
  current_requirement=$(bash dist/macos/signing-python.sh "${check_args[@]}")
  if [[ -n "$release_requirement" && "$current_requirement" != "$release_requirement" ]]; then
    echo "release architectures have different designated requirements" >&2; exit 1;
  fi
  release_requirement=$current_requirement

  # Post-sign runtime manifest, dependency hash, standalone CLI, and local universal relay verification.
  python3 dist/macos/check-session-runtime.py --all-macos "$app/Contents/Resources/session-runtime" >/dev/null
  cli_bin="$app/Contents/Resources/bin/omg"
  [[ -x "$cli_bin" ]] || { echo "missing standalone CLI $cli_bin" >&2; exit 1; }
  cli_archs=$(lipo -archs "$cli_bin")
  if [[ "$arch" == universal ]]; then
    [[ " $cli_archs " == *" arm64 "* && " $cli_archs " == *" x86_64 "* ]] || {
      echo "universal CLI has wrong architectures: $cli_archs" >&2; exit 1;
    }
  else
    [[ "$cli_archs" == "$arch" ]] || {
      echo "$arch CLI has wrong architecture: $cli_archs" >&2; exit 1;
    }
  fi
  lua_bin="$app/Contents/Resources/bin/omg-lua"
  [[ -x "$lua_bin" ]] || { echo "missing bundled Lua runtime $lua_bin" >&2; exit 1; }
  lua_archs=$(lipo -archs "$lua_bin")
  if [[ "$arch" == universal ]]; then
    [[ " $lua_archs " == *" arm64 "* && " $lua_archs " == *" x86_64 "* ]] || {
      echo "universal omg-lua has wrong architectures: $lua_archs" >&2; exit 1;
    }
  else
    [[ "$lua_archs" == "$arch" ]] || {
      echo "$arch omg-lua has wrong architecture: $lua_archs" >&2; exit 1;
    }
  fi

  if [[ "$arch" == x86_64 ]] && ! arch -x86_64 true >/dev/null 2>&1; then
    # Rosetta 2 is not installed; verify x86_64 slice and _ghostty_info ReleaseFast (mode=2)
    lipo -archs "$app/Contents/MacOS/omg" | grep -q 'x86_64' || { echo "$arch binary missing x86_64 slice" >&2; exit 1; }
    (set +o pipefail; xcrun otool -arch x86_64 -tvV -p _ghostty_info "$app/Contents/MacOS/omg" | sed '/[[:space:]]retq$/q' | grep -Eq 'movl[[:space:]]+\$0x2,') || {
      echo "$arch binary _ghostty_info is not ReleaseFast (.fast)" >&2; exit 1;
    }
    printf '[%s] signature=valid runtime=valid launch=skipped(no-rosetta) mode=.fast\n' "$arch"
  else
    if [[ "$arch" == x86_64 ]]; then
      output=$(arch -x86_64 "$app/Contents/MacOS/omg" --version 2>&1)
    else
      output=$("$app/Contents/MacOS/omg" --version 2>&1)
    fi
    mode=$(awk '/build mode/{print $NF}' <<<"$output")
    [[ "$mode" == ".fast" || "$mode" == ".ReleaseFast" ]] || { echo "$arch build mode is $mode" >&2; exit 1; }
    printf '[%s] signature=valid runtime=valid launch=ok mode=%s\n' "$arch" "$mode"
  fi
done
printf '%s\n' "$release_requirement" > "$build_root/signing-requirement.txt"

rm -rf "$artifacts"
mkdir -p "$artifacts"

# Package all 3 macOS DMGs serially to avoid concurrent `hdiutil create` races.
for arch in arm64 x86_64 universal; do
  OMG_SKIP_PRE_DMG_SIGN_VERIFY=1 dist/macos/package_omg_dmg.sh \
    "$omg_version" \
    "$arch" \
    "$build_root/$arch/Release/OMG.app" \
    "$artifacts"
done

if [[ -x "$repo_root/ios/scripts/package-release.sh" ]]; then
  prev_altstore_dir=$(mktemp -d "${TMPDIR:-/tmp}/omg-prev-altstore.XXXXXX")
  prev_altstore_arg=()
  if gh release download "$PREVIOUS_TAG" \
    -R jischeng/oh-my-ghostty \
    -p altstore-source.json \
    -D "$prev_altstore_dir" \
    --clobber >/dev/null 2>&1; then
    prev_altstore_arg=(--previous-source "$prev_altstore_dir/altstore-source.json")
  fi
  "$repo_root/ios/scripts/package-release.sh" "$omg_version" "$artifacts" ${prev_altstore_arg[@]+"${prev_altstore_arg[@]}"}
  rm -rf "$prev_altstore_dir"
  prev_altstore_dir=""
fi
(cd "$artifacts" && shasum -a 256 *.dmg OMG-Mobile-* altstore-source.json > SHA256SUMS.txt)

if ! gh release download "$PREVIOUS_TAG" \
  -R jischeng/oh-my-ghostty \
  -p appcast.xml \
  -D "$artifacts" \
  --clobber; then
  # A cached feed is usable only when it matches the published asset digest.
  python3 - "$repo_root" "$PREVIOUS_TAG" "$artifacts/appcast.xml" <<'PY'
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys

repo, tag, destination = sys.argv[1:]
if not re.fullmatch(r"v\d+\.\d+\.\d+", tag):
    raise SystemExit("invalid previous release tag")
metadata = json.loads(subprocess.check_output([
    "gh", "api", f"repos/jischeng/oh-my-ghostty/releases/tags/{tag}"
]))
asset = next((a for a in metadata["assets"] if a["name"] == "appcast.xml"), None)
if not asset or not (asset.get("digest") or "").startswith("sha256:"):
    raise SystemExit("published appcast has no trusted SHA-256 digest")
cached = Path(repo) / ".release-build" / tag[1:] / "artifacts" / "appcast.xml"
if not cached.is_file():
    raise SystemExit("previous appcast cache is unavailable")
digest = "sha256:" + hashlib.sha256(cached.read_bytes()).hexdigest()
if digest != asset["digest"]:
    raise SystemExit("cached previous appcast does not match the published asset")
shutil.copyfile(cached, destination)
print("previous_appcast=verified-published-cache")
PY
fi

appcast_tool=${GENERATE_APPCAST-}
if [[ -z "$appcast_tool" ]]; then
  appcast_tool=$(command -v generate_appcast || true)
fi
if [[ -z "$appcast_tool" ]]; then
  appcast_tool=$(find "$HOME/Library/Developer/Xcode/DerivedData" \
    -path '*Sparkle*/bin/generate_appcast' -type f -perm +111 -print -quit 2>/dev/null || true)
fi
[[ -x "$appcast_tool" ]] || {
  echo "generate_appcast not found; set GENERATE_APPCAST" >&2
  exit 1
}

appcast_work="$build_root/appcast-work"
rm -rf "$appcast_work"
mkdir -p "$appcast_work"
cp "$artifacts/appcast.xml" "$appcast_work/appcast.xml"
cp "$artifacts/OMG-$omg_version-macos-universal.dmg" "$appcast_work/"
cp "$repo_root/docs/RELEASE_NOTES_$omg_version.md" \
  "$appcast_work/OMG-$omg_version-macos-universal.md"

"$appcast_tool" \
  --account com.jischeng.omg \
  --download-url-prefix "https://github.com/jischeng/oh-my-ghostty/releases/download/v$omg_version/" \
  --embed-release-notes \
  "$appcast_work"
cp "$appcast_work/appcast.xml" "$artifacts/appcast.xml"

python3 - "$artifacts/appcast.xml" "$omg_version" <<'PY'
import sys
import xml.etree.ElementTree as ET

path, expected_version = sys.argv[1:]
root = ET.parse(path).getroot()
item = root.find("./channel/item")
if item is None:
    raise SystemExit("appcast has no update items")
values = {child.tag.split("}")[-1]: (child.text or "").strip() for child in item}
description = item.find("description")
if description is None or not (description.text or "").strip():
    raise SystemExit("missing embedded release notes")
if f"OMG {expected_version}" not in description.text:
    raise SystemExit("embedded release notes do not match the OMG version")
enclosure = item.find("enclosure")
if enclosure is None:
    raise SystemExit("latest appcast item has no enclosure")
signature = next(
    (value for key, value in enclosure.attrib.items() if key.endswith("edSignature")),
    None,
)
expected_url = (
    "https://github.com/jischeng/oh-my-ghostty/releases/download/"
    f"v{expected_version}/OMG-{expected_version}-macos-universal.dmg"
)
if values.get("shortVersionString") != expected_version:
    raise SystemExit("wrong appcast short version")
if not values.get("version", "").isdigit():
    raise SystemExit("missing numeric appcast bundle version")
if values.get("minimumSystemVersion") != "13.0":
    raise SystemExit("wrong minimum system version")
if not signature:
    raise SystemExit("missing Sparkle EdDSA signature")
if enclosure.get("url") != expected_url:
    raise SystemExit("wrong appcast enclosure URL")
print(
    f"appcast=valid short={expected_version} "
    f"bundle={values['version']} url={expected_url}"
)
PY

mount_base=$(mktemp -d /tmp/omg-release.XXXXXX)
mkdir "$mount_base/mnt"
for arch in arm64 x86_64 universal; do
  dmg="$artifacts/OMG-$omg_version-macos-$arch.dmg"
  hdiutil attach -readonly -nobrowse -mountpoint "$mount_base/mnt" "$dmg" >/dev/null
  mounted_requirement=$(bash dist/macos/signing-python.sh verify "$mount_base/mnt/OMG.app")
  [[ "$mounted_requirement" == "$release_requirement" ]] || {
    echo "DMG app identity differs from signed release" >&2; exit 1;
  }
  bin="$mount_base/mnt/OMG.app/Contents/MacOS/omg"
  if [[ "$arch" == x86_64 ]] && ! arch -x86_64 true >/dev/null 2>&1; then
    lipo -archs "$bin" | grep -q 'x86_64' || { echo "$arch DMG binary missing x86_64 slice" >&2; exit 1; }
    (set +o pipefail; xcrun otool -arch x86_64 -tvV -p _ghostty_info "$bin" | sed '/[[:space:]]retq$/q' | grep -Eq 'movl[[:space:]]+\$0x2,') || {
      echo "$arch DMG binary _ghostty_info is not ReleaseFast (.fast)" >&2; exit 1;
    }
    printf '[%s] DMG launch=skipped(no-rosetta) mode=.fast\n' "$arch"
  else
    if [[ "$arch" == x86_64 ]]; then
      output=$(arch -x86_64 "$bin" --version 2>&1)
    else
      output=$("$bin" --version 2>&1)
    fi
    mode=$(awk '/build mode/{print $NF}' <<<"$output")
    [[ "$mode" == ".fast" || "$mode" == ".ReleaseFast" ]] || { echo "$arch DMG build mode is $mode" >&2; exit 1; }
    printf '[%s] DMG launch=ok mode=%s\n' "$arch" "$mode"
  fi
  detached=false
  for _ in {1..10}; do
    if hdiutil detach "$mount_base/mnt" -force >/dev/null 2>&1; then
      detached=true
      break
    fi
    sleep 0.5
  done
  [[ "$detached" == true ]] || { echo "could not unmount $mount_base/mnt" >&2; exit 1; }
  printf '[%s] dmg_mount=valid\n' "$arch"
done

printf 'artifacts=%s\nsigning_mode=%s\n' "$artifacts" "$signing_mode"
