#!/usr/bin/env bash
set -euo pipefail
[[ -f /.dockerenv && "$HOME" == /home/chengjisheng/omg-dev/home ]] || exit 1
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
export OMG_SSH_CONFIG="$root/config" XDG_CONFIG_HOME="$root/xdg" NEX_HOME="$root/nex"
export NEX_NO_DAEMON=1 LIBGL_ALWAYS_SOFTWARE=1 GSK_RENDERER=cairo SHELL=/usr/bin/zsh
mkdir -p "$XDG_CONFIG_HOME" "$NEX_HOME" .nsh/ssh-hosts
cat >"$OMG_SSH_CONFIG" <<'EOF'
Host omg-ssh-test
  Include ~/.ssh/config
Host OMG-SSH-TEST *.ignore !negative
  BatchMode yes
EOF
cp "$OMG_SSH_CONFIG" "$root/original"
nsh test scripts/cloud/ssh-hosts.test.tsx --target linux --headless
cmp "$root/original" "$OMG_SSH_CONFIG"
mkdir "$root/empty" "$root/empty-xdg"
NEX_HOME="$root/empty" XDG_CONFIG_HOME="$root/empty-xdg" OMG_RUNTIME_DIR="$root/missing" OMG_SSH_CONFIG="$root/absent" \
  nsh test scripts/cloud/ssh-refused.test.tsx --target linux --headless
test ! -e "$root/absent"
