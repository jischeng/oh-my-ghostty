#!/usr/bin/env bash
# Run under omg-dev exec. Both command names are local fixtures. No login,
# network, real GitHub/GitLab config, or changes to the user's repositories.
set -euo pipefail
root=$(mktemp -d)
watcher=
cleanup() {
  if [[ -n "$watcher" ]]; then kill "$watcher" 2>/dev/null || true; wait "$watcher" 2>/dev/null || true; fi
  rm -rf -- "$root"
}
trap cleanup EXIT
export OMG_FORGE_FIXTURE="$root" XDG_CONFIG_HOME="$root/config" NEX_HOME="$root/nex"
export NEX_NO_DAEMON=1 LIBGL_ALWAYS_SOFTWARE=1 GSK_RENDERER=cairo
export SHELL="$(command -v zsh)"
export NEX_REX_LISTEN=none NEX_SHELL="$SHELL" ZDOTDIR="$root/zsh"
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
unset GH_TOKEN GITHUB_TOKEN GH_ENTERPRISE_TOKEN GITHUB_ENTERPRISE_TOKEN GITLAB_TOKEN GLAB_TOKEN GITLAB_ACCESS_TOKEN CI_JOB_TOKEN
mkdir -p "$root/bin" "$ZDOTDIR" "$XDG_CONFIG_HOME" "$NEX_HOME" .nsh/forge
# Avoid interactive first-run setup in a fresh ZDOTDIR.
touch "$ZDOTDIR/.zshrc"
git init -q -b demo "$root/forge-demo"
git -C "$root/forge-demo" remote add origin git@gitlab.com:orbit/labs/terminal.git
git -C "$root/forge-demo" config remote.origin.promisor true
git -C "$root/forge-demo" config remote.origin.partialclonefilter blob:none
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
  # Cut this test's relay during a patch fetch, without interrupting any
  # other connections to the shared SSH fixture or changing the network.
  export OMG_SSH_CONFIG="$root/ssh_config"
  cat >"$OMG_SSH_CONFIG" <<CONFIG
Host omg-ssh-test
  StrictHostKeyChecking yes
  ProxyCommand /usr/bin/python3 '$PWD/crates/nexd/tests/ssh_support/proxy.py' '$root/offline'
  Include ~/.ssh/config
CONFIG
  (
    # A cold NSH build can take minutes. Start watching the remote log only
    # after the UI has invoked the local fixture. EXIT cancels this watcher.
    while [[ ! -s "$root/log" ]]; do sleep .1; done
    "${target[@]}" -n "for n in \$(seq 1 600); do
      if grep -q raw_diffs '$remote/log' 2>/dev/null; then exit 0; fi
      sleep .1
    done; exit 1"
    touch "$root/offline"
    sleep 4
    rm -f -- "$root/offline"
  ) &
  watcher=$!
  nsh test scripts/cloud/forge-ssh.test.tsx --target linux --headless
  wait "$watcher"
  watcher=
  "${target[@]}" "test \$(grep -c 'raw_diffs' '$remote/log') = 1"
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
