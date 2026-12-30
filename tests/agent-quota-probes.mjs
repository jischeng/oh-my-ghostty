// omg-dev exec bun tests/agent-quota-probes.mjs [--ssh]
// Run the shipped inline probes in throwaway homes. Real vendor CLIs,
// user credentials and the host shell profile must never be consulted.
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { buildCodexProbeScript, parseCodexCommandOutput } from "../src/extensions/agent-quota/providers/codex.ts";
import { buildClaudeRemoteProbeScript, parseClaudeRemoteOutput } from "../src/extensions/agent-quota/providers/claude.ts";
import { buildAntigravityProbeScript, parseAntigravityCommandOutput } from "../src/extensions/agent-quota/providers/antigravity.ts";
import { shellQuote } from "../src/extensions/agent-quota/providers/shared.ts";

const probes = {
  identity: buildCodexProbeScript({ manual: false, identityOnly: true }),
  codex: buildCodexProbeScript({ manual: true }),
  fallback: buildCodexProbeScript({ manual: false }),
  claude: buildClaudeRemoteProbeScript(),
  agy: buildAntigravityProbeScript(),
};
for (const text of Object.values(probes)) assert(Buffer.byteLength(text) < 32 * 1024);
const call = (id) => `/bin/sh -c ${shellQuote(probes[id])}`;
const script = `
set -eu
umask 077
root=$(mktemp -d)
trap 'rm -rf -- "$root"' EXIT
HOME="$root/project with ' quotes"
CODEX_HOME="$root/codex"
CLAUDE_CONFIG_DIR="$root/claude"
XDG_CACHE_HOME="$root/cache"
export HOME CODEX_HOME CLAUDE_CONFIG_DIR XDG_CACHE_HOME
bin="$HOME/.local/bin"
reports="$XDG_CACHE_HOME/rex-agent-quota"
mkdir -p "$bin" "$CODEX_HOME/sessions" "$CLAUDE_CONFIG_DIR" "$reports"
# No production CLI may be reachable for this test.
if PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin command -v codex >/dev/null ||
   PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin command -v agy >/dev/null; then
  echo "Requires the isolated Cloud targets" >&2
  exit 2
fi
cat > "$bin/codex" <<'PY'
#!/usr/bin/python3
import json, sys, os
assert sys.argv[1:] == ['app-server']
for line in sys.stdin:
    req = json.loads(line)
    method = req['method']
    if method == 'initialized':
        continue
    if method == 'initialize':
        result = {}
    elif method == 'account/rateLimits/read':
        if os.getenv('IDENTITY_ONLY'):
            open(os.path.join(os.environ['HOME'], 'bad-request'), 'w').close()
        assert req['params']['excludeResetCreditDetails'] is True
        result = {'rateLimits': {'primary': {'usedPercent': 32, 'windowDurationMins': 300, 'other': 'PRIVATE'}, 'other': 'PRIVATE'}, 'other': 'PRIVATE'}
    elif method == 'account/read':
        assert req['params']['refreshToken'] is False
        result = {'account': {'email': 'dev@example.invalid', 'planType': 'pro', 'other': 'PRIVATE'}, 'other': 'PRIVATE'}
        if os.getenv('SIGNED_OUT'):
            result = {'account': None}
    else:
        sys.exit(9)
    print(json.dumps({'method': 'ignore-me', 'other': 'PRIVATE'}), flush=True)
    print(json.dumps({'id': req['id'], 'result': result}), flush=True)
PY
cat > "$bin/agy" <<'PY'
#!/usr/bin/python3
import json, sys
assert sys.argv[1:] == ['usage', '--json']
data = {'email': 'test@example.invalid', 'other': 'PRIVATE', 'groups': [
  {'name': 'Gemini', 'other': 'PRIVATE', 'buckets': [{'window': 'weekly', 'id': 'weekly', 'remaining_fraction': 0.45, 'other': 'PRIVATE'}]}]}
print(json.dumps({'status': 'SUCCESS', 'command': {'data': data}, 'other': 'PRIVATE'}))
PY
chmod 700 "$bin/agy" "$bin/codex"
cat > "$CODEX_HOME/sessions/log.jsonl" <<'JSON'
{"timestamp":"2026-12-29T10:00:00Z","payload":{"rate_limits":{"primary":{"used_percent":15,"other":"PRIVATE"},"other":"PRIVATE"},"text":"PRIVATE"}}
JSON
cat > "$CLAUDE_CONFIG_DIR/.claude.json" <<'JSON'
{"oauthAccount":{"emailAddress":"profile@example.invalid","other":"PRIVATE"},"other":"PRIVATE"}
JSON
cat > "$CLAUDE_CONFIG_DIR/settings.json" <<'JSON'
{"statusLine":{"command":"my-command PRIVATE"},"other":"PRIVATE"}
JSON
cat > "$reports/claude-usage.json" <<'JSON'
{"rate_limits":{"five_hour":{"used_percentage":55,"other":"PRIVATE"}},"subscription_type":"Max","other":"PRIVATE"}
JSON
# The current directory must never provide Python imports to the probe.
cd "$root"
echo 'raise RuntimeError("PRIVATE")' > json.py
IDENTITY_ONLY=yes ${call("identity")}
SIGNED_OUT=yes IDENTITY_ONLY=yes ${call("fallback")}
test ! -e "$HOME/bad-request"
${call("codex")}
rm "$bin/codex"
${call("fallback")}
${call("claude")}
${call("agy")}
mv "$reports/claude-usage.json" "$root/usage"
ln -s "$root/usage" "$reports/claude-usage.json"
${call("claude")}
rm "$reports/claude-usage.json"
echo '{"account_email":"former@example.invalid","rate_limits":{"five_hour":{"used_percentage":99}}}' > "$reports/claude-usage.json"
${call("claude")}
grep -q PRIVATE "$CLAUDE_CONFIG_DIR/settings.json"
`;
for (const remote of process.argv.includes("--ssh") ? [false, true] : [false]) {
  const cmd = remote ? ["ssh", "-o", "BatchMode=yes", "omg-ssh-test", "/usr/bin/env -i PATH=/usr/bin:/bin /bin/sh -s"]
                     : ["/usr/bin/env", "-i", "PATH=/usr/bin:/bin", "/bin/sh", "-s"];
  const out = spawnSync(cmd[0], cmd.slice(1), { input: script, encoding: "utf8", timeout: 30000 });
  assert.equal(out.status, 0);
  assert.equal(out.stderr, "");
  const lines = out.stdout.trim().split("\n");
  assert.equal(lines.length, 8);
  assert.deepEqual(JSON.parse(lines.shift()), { mode: "identity", email: "dev@example.invalid" });
  const logout = parseCodexCommandOutput(lines.shift(), Date.now(), remote).result;
  assert.equal(logout.invalidateAccount, true);
  assert.equal(logout.availability, "unavailable");
  const changed = parseClaudeRemoteOutput(lines.pop(), Date.now());
  assert.equal(changed.invalidateAccount, true);
  assert.equal(changed.windows, undefined);
  for (const raw of lines) {
    const row = JSON.parse(raw);
    const nested = Buffer.from(row.data ?? row.omg_agy_data ?? "", "base64").toString();
    assert.equal((raw + nested).includes("PRIVATE"), false);
  }
  const now = Date.now();
  const cli = parseCodexCommandOutput(lines[0], now, remote).result;
  assert.equal(cli.windows[0].usedPercent, 32);
  assert.equal(cli.accountEmail, "dev@example.invalid");
  const transcript = parseCodexCommandOutput(lines[1], now, remote).result;
  assert.equal(transcript.windows[0].usedPercent, 15);
  assert.equal(transcript.identityConfidence, "unconfirmed");
  const claude = parseClaudeRemoteOutput(lines[2], now);
  assert.equal(claude.windows[0].usedPercent, 55);
  assert.equal(claude.accountEmail, "profile@example.invalid");
  assert.equal(claude.identityConfidence, "inferred");
  const agy = parseAntigravityCommandOutput(lines[3], { nowMs: now });
  assert.equal(Math.round(agy.windows[0].usedPercent), 55);
  assert.equal(agy.accountEmail, "test@example.invalid");
  const settings = parseClaudeRemoteOutput(lines[4], now);
  assert.equal(settings.claudeStatusLineState, "foreign");
  assert.equal(settings.availability, "claude_status_line_not_enabled");
  console.log(`${remote ? "omg-ssh-test" : "local"}: Codex, transcript, Claude, Antigravity, symlink and redaction passed`);
}
