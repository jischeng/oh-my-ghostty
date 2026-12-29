#!/usr/bin/env bash
# Run through omg-dev exec. Only the SSH stream that uses this private
# config can be disconnected. No edits to ~/.ssh, the SSH container or network.
set -euo pipefail
[[ -f /.dockerenv && "$HOME" == /home/chengjisheng/omg-dev/home ]] || {
  echo "Use omg-dev exec bash scripts/cloud/test-extensions.sh" >&2
  exit 1
}
# Only exercise the fixture lookup. Never query a developer's CLI.
check='PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$HOME/.bun/bin:$HOME/.cargo/bin:$HOME/.volta/bin:$HOME/.local/share/mise/shims:$HOME/.asdf/shims:/usr/bin:/bin"; ! command -v codex'
/bin/sh -c "$check"
if [[ "${1:-}" != --local ]]; then
  ssh -o BatchMode=yes omg-ssh-test "test ! -d \"\$HOME/.codex/sessions\" || exit 1; $check"
fi
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
export NEX_HOME="$root/nex" XDG_CONFIG_HOME="$root/config" NEX_NO_DAEMON=1
export CODEX_HOME="$root/codex" OMG_SSH_CONFIG="$root/ssh-config"
export OMG_E2E_ROOT="$root" LIBGL_ALWAYS_SOFTWARE=1 GSK_RENDERER=cairo SHELL=/usr/bin/zsh
mkdir -p "$NEX_HOME" "$XDG_CONFIG_HOME" "$CODEX_HOME/sessions" .nsh/extensions
cat > "$CODEX_HOME/sessions/example.jsonl" <<'JSON'
{"payload":{"rate_limits":{"primary":{"window_minutes":300,"used_percent":17},"secondary":{"window_minutes":10080,"used_percent":39}},"text":"unrelated-private-text"}}
JSON
cat > "$OMG_SSH_CONFIG" <<CONFIG
Host omg-ssh-test
  StrictHostKeyChecking yes
  ProxyCommand /usr/bin/python3 '$PWD/crates/nexd/tests/ssh_support/proxy.py' '$root/offline'
  Include ~/.ssh/config
CONFIG
git init -q -b workspace "$root/project"
echo 'Run unit and integration tests.' > "$root/project/README.md"
git -C "$root/project" add README.md
git -C "$root/project" -c user.name=Example -c user.email=example@example.invalid commit -qm "Set up workspace"
echo 'Check the remote terminal after reconnecting.' >> "$root/project/README.md"
# The executable's basename and the PGID must both pass the runtime
# foreground check. Do not install anything on the test machine.
if [[ "${1:-}" == --local ]]; then
  mkdir -p "$root/bin"
  cc -Wall -Wextra -o "$root/bin/codex" scripts/cloud/queue-fixture.c
  nsh test scripts/cloud/composer.test.tsx --target linux --headless
else
  nsh test scripts/cloud/extensions.test.tsx --target linux --headless
fi
