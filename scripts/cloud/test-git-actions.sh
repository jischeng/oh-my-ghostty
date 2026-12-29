#!/usr/bin/env bash
# Run with omg-dev exec. Both sides use the same spelling and different history.
set -euo pipefail
[[ -f /.dockerenv && "$HOME" == /home/chengjisheng/omg-dev/home ]] || exit 1
root=$(mktemp -d /tmp/omg-ga.XXXXXXXX)
remote_created=0
cleanup() {
  if [[ "$remote_created" == 1 ]]; then
    ssh -o BatchMode=yes omg-ssh-test "rm -rf -- '$root'"
  fi
  rm -rf -- "$root"
}
trap cleanup EXIT
export OMG_E2E_ROOT="$root" OMG_SSH_CONFIG="$root/config" XDG_CONFIG_HOME="$root/xdg" NEX_HOME="$root/nex"
export NEX_NO_DAEMON=1 LIBGL_ALWAYS_SOFTWARE=1 GSK_RENDERER=cairo SHELL=/usr/bin/zsh
mkdir -p "$XDG_CONFIG_HOME" "$NEX_HOME" .nsh/git-actions
cat > "$OMG_SSH_CONFIG" <<CONFIG
Host omg-ssh-test
  StrictHostKeyChecking yes
  ProxyCommand /usr/bin/python3 '$PWD/crates/nexd/tests/ssh_support/proxy.py' '$root/offline'
  Include ~/.ssh/config
CONFIG
cat > "$root/init" <<'SCRIPT'
set -eu
git init -q -b "$2" "$1/repo"
cd "$1/repo"
git config user.name Tester
git config user.email test@example.invalid
mkdir '中文'
path='中文/- [x] file.txt'
seq 1 40 > "$path"
git add -- "$path"
git commit -qm "$2 initial"
sed -i "2s/.*/$2-first/;38s/.*/$2-last/" "$path"
SCRIPT
bash "$root/init" "$root" local-only
ssh -o BatchMode=yes omg-ssh-test "mkdir -m 700 '$root'"
remote_created=1
ssh -o BatchMode=yes omg-ssh-test "bash -s -- '$root' ssh-only" <"$root/init"
nsh test scripts/cloud/git-actions.test.tsx --target linux --headless
# Remote partial commit, one hunk still unstaged. Local history and index untouched.
git -C "$root/repo" diff --cached --quiet
test "$(git -C "$root/repo" rev-list --count HEAD)" = 1
git -C "$root/repo" diff | grep -q '+local-only-first'
ssh -o BatchMode=yes omg-ssh-test "cd '$root/repo' && bash -se" <<'END'
test "$(git rev-list --count HEAD)" = 2
test "$(git log -1 --format=%s)" = "remote amended"
git show HEAD | grep -q '+ssh-only-first'
git diff | grep -q '+ssh-only-last'
git diff --cached --quiet
test ! -e .git/index.lock
END
echo GIT_PANE_ISOLATION_OK
