#!/usr/bin/env bash
set -euo pipefail
[[ -f /.dockerenv && "$HOME" == /home/chengjisheng/omg-dev/home ]] || exit 1
root=$(mktemp -d /tmp/omg-fl.XXXXXXXX)
remote_created=0
cleanup() {
  if [[ "$remote_created" == 1 ]]; then ssh -o BatchMode=yes omg-ssh-test "rm -rf -- '$root'"; fi
  rm -rf -- "$root"
}
trap cleanup EXIT
export OMG_E2E_ROOT="$root" OMG_SSH_CONFIG="$root/config" NEX_HOME="$root/nex" XDG_CONFIG_HOME="$root/xdg"
export NEX_NO_DAEMON=1 LIBGL_ALWAYS_SOFTWARE=1 GSK_RENDERER=cairo SHELL=/usr/bin/zsh
mkdir -p "$NEX_HOME" "$XDG_CONFIG_HOME" .nsh/file-links
cat > "$OMG_SSH_CONFIG" <<CONFIG
Host omg-ssh-test
  StrictHostKeyChecking yes
  ProxyCommand /usr/bin/python3 '$PWD/crates/nexd/tests/ssh_support/proxy.py' '$root/offline'
  Include ~/.ssh/config
CONFIG
cat > "$root/init" <<'SCRIPT'
set -e
cd "$1"
for i in $(seq 1 50); do echo "$2 line $i"; done > '中文 file.txt'
SCRIPT
bash "$root/init" "$root" LOCAL_TEST
echo local-fallback-forbidden > "$root/only-here.txt"
ssh -o BatchMode=yes omg-ssh-test "mkdir -m 700 '$root'"
remote_created=1
ssh -o BatchMode=yes omg-ssh-test "bash -s -- '$root' SSH_TEST" <"$root/init"
nsh test scripts/cloud/file-links.test.tsx --target linux --headless
