#!/usr/bin/env bash
# Run explicitly with omg-dev exec bash tests/agent-quota/live.sh.
# Exercise the built-in pane bridge on a temporary server. No network
# mutation, real account, or writes to the shared SSH target are needed.
set -euo pipefail
[[ -f /.dockerenv && -n "${OMG_RUNTIME_DIR:-}" && -n "${CARGO_TARGET_DIR:-}" ]] || {
  echo "Run in the isolated OMG Cloud environment" >&2
  exit 1
}

cargo build --locked --manifest-path crates/nexd/Cargo.toml
root=$(mktemp -d)
daemon=
suite=
export NEX_HOME="$root/nex" XDG_CONFIG_HOME="$root/config" CODEX_HOME="$root/codex"
export NEX_NO_DAEMON=1 NEX_REX_LISTEN=none NEX_SERVER_BIN="$CARGO_TARGET_DIR/debug/nexd"
export GSK_RENDERER=cairo LIBGL_ALWAYS_SOFTWARE=1
unset LD_LIBRARY_PATH
finish() {
  if [[ -n "$daemon" ]]; then
    "$NEX_SERVER_BIN" --stop || true
    wait "$daemon" || true
  fi
  if [[ -n "$suite" ]]; then rm -f -- "$suite"; fi
  rm -rf -- "$root"
}
trap finish EXIT

# Only run on the empty test hosts, never against a configured vendor CLI.
check='PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$HOME/.bun/bin:$HOME/.cargo/bin:$HOME/.volta/bin:$HOME/.local/share/mise/shims:$HOME/.asdf/shims:/usr/bin:/bin"; ! command -v codex'
/bin/sh -c "$check"
ssh -o BatchMode=yes omg-ssh-test "test ! -d \"\$HOME/.codex/sessions\" || exit 1; $check"

mkdir -p "$NEX_HOME" "$XDG_CONFIG_HOME" "$CODEX_HOME/sessions" .nsh/agent-quota
printf '%s\n' '{"payload":{"rate_limits":{"primary":{"window_minutes":300,"used_percent":17}}}}' > "$CODEX_HOME/sessions/demo.jsonl"
"$NEX_SERVER_BIN" --shell /usr/bin/zsh &
daemon=$!
for _ in $(seq 1 100); do
  if [[ -f "$NEX_HOME/server.json" ]]; then break; fi
  sleep 0.05
done
test -f "$NEX_HOME/server.json"

# Keep the real SSH case out of automatic NSH discovery.
suite=$(mktemp tests/agent-quota/live-XXXXXXXX.test.tsx)
cp tests/agent-quota/live.tsx "$suite"
nsh test "$suite" --target linux --headless
