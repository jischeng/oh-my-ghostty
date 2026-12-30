import { buildCodexProbeScript } from "../src/extensions/agent-quota/providers/codex";
// Exercise the shipped panel with a controlled command transport. No real
// credential files or vendor requests. Also used under GTK4 + Xvfb.
import { mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { canRefreshAgentQuota, QuotaPanel, refreshAgentQuota } from "../src/extensions/agent-quota/integration";
import type { CommandResult, PaneTarget } from "../src/nex/target";
import { Button } from "../src/ui";
import { applyAppearance } from "../src/state/appearance";
import { loadSettings, setSetting } from "../src/state/settings";

const local: PaneTarget = { location: "Local", serverGeneration: 1, pane: 1, cwd: "/demo", generation: "local-1" };
const remote: PaneTarget = {
  ...local, pane: 2, generation: "remote-1", location: { Ssh: { host: "dev@ci.example", session: "ssh-id" } },
};

function response(data: object): CommandResult {
  return { code: 0, stderr: [], stdout: Array.from(new TextEncoder().encode(JSON.stringify(data))) };
}
function Harness() {
  void loadSettings();
  applyAppearance();
  const target = signal<PaneTarget | null>(local);
  const provider = signal("codex");
  const mounted = signal(true);
  const focused = signal(true);
  const manual = signal(true);
  const width = signal(348);
  const calls = signal(0);
  const identityCalls = signal(0);
  const accountQuery = buildCodexProbeScript({ manual: false, identityOnly: true });
  let account = "same@example.invalid";
  let delayed: (() => void) | undefined;
  let fail = false;
  const run = async (bound: PaneTarget, argv: string[]) => {
    const identity = argv[2] === accountQuery;
    if (identity) identityCalls.update((n) => n + 1);
    else calls.update((n) => n + 1);
    if (fail) throw new Error("SSH connection reset (fixture-private-detail)");
    if (bound.generation === "delayed") {
      await new Promise<void>((resolve) => { delayed = resolve; });
    }
    const isLocal = bound.location === "Local";
    const script = argv[2];
    if (identity) return response({ mode: "identity", email: account });
    if (script.includes("account/rateLimits/read")) {
      return response({
        mode: "cli",
        account: { account: { email: account, planType: "pro" } },
        limits: { rateLimits: {
          primary: { usedPercent: account.startsWith("new") ? 48 : isLocal ? 17 : 76, windowDurationMins: 300, resetsAt: Date.now() + 10000000 },
          secondary: { usedPercent: 34, windowDurationMins: 10080, resetsAt: Date.now() + 350000000 },
        } },
      });
    }
    if (script.includes("omg_agy_data")) {
      return response({ status: "SUCCESS", command: { data: {
        email: "other@example.invalid", plan: "Google AI Pro",
        groups: [{ name: "Gemini", buckets: [{ id: "5h", window: "5h", remaining_fraction: 0.75 }] }],
      } } });
    }
    return response({ state: "not_installed", settings_state: "foreign", foreign_command: "fixture-private-detail" });
  };
  const controls: Record<string, () => void> = {
    Local: () => { fail = false; target.set({ ...local }); },
    SSH: () => { fail = false; target.set({ ...remote }); },
    Delay: () => target.set({ ...remote, generation: "delayed", location: { Ssh: { host: "slow", session: "2" } } }),
    Finish: () => delayed?.(),
    Offline: () => target.set(null),
    Fail: () => { fail = true; refreshAgentQuota(); },
    Toggle: () => mounted.update((v) => !v),
    Focus: () => focused.update((v) => !v),
    Manual: () => manual.update((v) => !v),
    Narrow: () => width.set(268),
    Dark: () => setSetting("colorScheme", "dark"),
    Claude: () => provider.set("claude"),
    Agy: () => provider.set("antigravity"),
    Refresh: refreshAgentQuota,
    Switch: () => { account = "new@example.invalid"; },
  };
  return (
    <Window id="main" title="Agent Quota">
      <View class="flex-1 bg-chrome flex-row">
        <View class="flex-1 items-start pl-3 gap-1 pt-2">
          {Object.entries(controls).map(([name, run]) => (
            <Button testID={`choose-${name}`} size="sm" label={name} onPress={run} />
          ))}
          <Text class="text-fg-muted">{`Accounts ${identityCalls()}`}</Text>
          <Text class="text-fg-muted">{`Probes ${calls()}`}</Text>
          <Text class="text-fg-muted">{canRefreshAgentQuota() ? "Ready" : "Paused"}</Text>
        </View>
        <View style={{ width: width() }} class="border-l border-pane-border">
          {mounted() ? (
            <QuotaPanel
              current={target}
              activeProvider={provider()}
              run={run}
              focused={focused()}
              antigravityManualQuota={manual()}
              unavailable="Waiting for a verified connection…"
            />
          ) : null}
        </View>
      </View>
    </Window>
  );
}

mount(Harness);
