#!/usr/bin/env bash
# Run under omg-dev exec. Both command names are local fixtures. No login,
# network, real GitHub/GitLab config, or changes to the user's repositories.
set -euo pipefail
root=$(mktemp -d)
trap 'rm -rf -- "$root"' EXIT
export OMG_FORGE_FIXTURE="$root" XDG_CONFIG_HOME="$root/config" NEX_HOME="$root/nex"
export NEX_NO_DAEMON=1 LIBGL_ALWAYS_SOFTWARE=1 GSK_RENDERER=cairo
export SHELL="$(command -v zsh)"
mkdir -p "$root/bin" "$XDG_CONFIG_HOME" "$NEX_HOME" .nsh/forge
git init -q -b demo "$root/forge-demo"
git -C "$root/forge-demo" remote add origin git@gitlab.com:orbit/labs/terminal.git
git -C "$root/forge-demo" remote add upstream https://github.com/orbit/terminal.git
git -C "$root/forge-demo" remote add mirror https://no-login.example/team/terminal.git
for cli in glab gh; do
  cp scripts/cloud/forge-fixture.py "$root/bin/$cli"
  chmod 700 "$root/bin/$cli"
done
export PATH="$root/bin:$PATH"
if [[ "${1-}" = --ssh ]]; then
  shift
  # The private omgd's temporary directory owns its own CLI and repository.
  remote="${OMG_TEST_REMOTE_DIR:?use omg-dev isolated-ssh test-forge}"
  [[ -f /.dockerenv && "$remote" =~ ^/tmp/omg-lifecycle-[a-z0-9_]{8}$ ]] || exit 1
  target=(ssh -o BatchMode=yes omg-ssh-test)
  "${target[@]}" "set -e
    ! command -v gh || exit 1
    mkdir -m 700 '$remote/bin'
    cat >'$remote/bin/glab'
    chmod 700 '$remote/bin/glab'
    touch '$remote/remote'
    git init -q -b demo '$remote/remote-demo'
    git -C '$remote/remote-demo' remote add origin git@gitlab.com:orbit/labs/terminal.git
    git -C '$remote/remote-demo' remote add upstream https://github.com/orbit/terminal.git" <scripts/cloud/forge-fixture.py
  nsh test scripts/cloud/forge-ssh.test.tsx --target linux --headless
  "${target[@]}" "grep -q 'merge_requests/185' '$remote/log'"
  ! grep -q 'github.com' "$root/log" || exit 1
  exit 0
fi
if [[ -f .nsh/forge/fonts/fonts.conf ]]; then export FONTCONFIG_FILE="$PWD/.nsh/forge/fonts/fonts.conf"; fi
nsh test scripts/cloud/forge.test.tsx "$@"
grep -q '/merge_requests/185/raw_diffs' "$root/log"
grep -q 'iid=64' "$root/log"
grep -q 'github.com' "$root/log"
if grep -Eiq 'mutation|POST|:push|auth login|PRIVATE_' "$root/log"; then exit 1; fi
