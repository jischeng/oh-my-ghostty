// Exercise the shipped unified vertical QuotaPanel with a controlled command
// transport. No real credential files or vendor requests. Also used for
// headless & macOS screenshot verification.
import { mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { buildQuotaWindow } from "../src/extensions/agent-quota/format";
import { canRefreshAgentQuota, QuotaPanel, refreshAgentQuota } from "../src/extensions/agent-quota/integration";
import { buildCodexProbeScript } from "../src/extensions/agent-quota/providers/codex";
import { registerQuotaProvider } from "../src/extensions/agent-quota/registry";
import type { CommandResult, PaneTarget } from "../src/nex/target";
import { applyAppearance } from "../src/state/appearance";
import { loadSettings, setSetting } from "../src/state/settings";
import { Button } from "../src/ui";

const local: PaneTarget = { location: "Local", serverGeneration: 1, pane: 1, cwd: "/demo", generation: "local-1" };
const remote: PaneTarget = {
  ...local, pane: 2, generation: "remote-1", location: { Ssh: { host: "dev@ci.example", session: "ssh-id" } },
};
const emptyRemote: PaneTarget = {
  ...local, pane: 3, generation: "empty-1", location: { Ssh: { host: "empty@box.example", session: "ssh-empty" } },
};

function response(data: object): CommandResult {
  return { code: 0, stderr: [], stdout: Array.from(new TextEncoder().encode(JSON.stringify(data))) };
}

function Harness() {
  void loadSettings();
  applyAppearance();
  const target = signal<PaneTarget | null>(local);
  const mounted = signal(true);
  const focused = signal(true);
  const width = signal(348);
  const calls = signal(0);
  const identityCalls = signal(0);
  const accountQuery = buildCodexProbeScript({ manual: false, identityOnly: true });
  let account = "same@example.invalid";
  let delayed: (() => void) | undefined;
  let fail = false;
  let pluginAvailable = true;
  let pluginDispose: (() => void) | null = null;

  const run = async (bound: PaneTarget, argv: string[]) => {
    const identity = argv[2] === accountQuery;
    if (identity) identityCalls.update((n) => n + 1);
    else calls.update((n) => n + 1);
    if (fail) throw new Error("SSH connection reset (fixture-private-detail)");
    if (bound.generation === "delayed") {
      await new Promise<void>((resolve) => { delayed = resolve; });
    }
    const isLocal = bound.location === "Local";
    const isEmpty = bound.generation === "empty-1";
    const script = argv[2];
    if (identity) {
      if (isEmpty) return response({ mode: "identity", state: "unknown" });
      return response({ mode: "identity", email: account });
    }
    if (isEmpty) {
      if (script.includes("account/rateLimits/read")) {
        return response({ error: "Codex is not installed on this host.", code: "codex_not_installed" });
      }
      if (script.includes("omg_agy_data")) {
        return response({ omg_error: "Antigravity CLI is not installed on this host." });
      }
      return response({ state: "not_installed", settings_state: "absent" });
    }
    if (script.includes("account/rateLimits/read")) {
      return response({
        mode: "cli",
        account: { account: { email: account, planType: "pro" } },
        limits: {
          rateLimits: {
            primary: { usedPercent: account.startsWith("new") ? 48 : isLocal ? 17 : 76, windowDurationMins: 300, resetsAt: Date.now() + 10_000_000 },
            secondary: { usedPercent: isLocal ? 34 : 58, windowDurationMins: 10080, resetsAt: Date.now() + 350_000_000 },
          },
          rateLimitResetCredits: { availableCount: isLocal ? 2 : 0 },
        },
      });
    }
    if (script.includes("omg_agy_data")) {
      return response({
        status: "SUCCESS",
        command: {
          data: {
            email: "other@example.invalid",
            plan: "Google AI Ultra",
            groups: [
              {
                name: "Gemini Models",
                buckets: [
                  { id: "gem-5h", window: "5h", remaining_fraction: isLocal ? 0.75 : 0.42, reset_time: new Date(Date.now() + 7_200_000).toISOString() },
                  { id: "gem-wk", window: "weekly", remaining_fraction: isLocal ? 0.88 : 0.65, reset_time: new Date(Date.now() + 260_000_000).toISOString() },
                ],
              },
              {
                name: "Claude and GPT Models",
                buckets: [
                  { id: "cg-5h", window: "5h", remaining_fraction: isLocal ? 0.28 : 0.08, reset_time: new Date(Date.now() + 3_600_000).toISOString() },
                ],
              },
            ],
          },
        },
      });
    }
    return response({ state: "not_installed", settings_state: "foreign", foreign_command: "fixture-private-detail" });
  };

  const addPlugin = () => {
    if (pluginDispose) return;
    pluginAvailable = true;
    pluginDispose = registerQuotaProvider({
      id: "cursor",
      title: "Cursor Pro",
      icon: "globe",
      order: 40,
      async fetch(ctx) {
        if (!pluginAvailable || ctx.target.kind === "remote") return null;
        return {
          provider: "cursor",
          hostKey: "local",
          availability: "available",
          provenance: "live",
          source: "cli",
          accountEmail: "dev@cursor.invalid",
          accountId: "dev@cursor.invalid",
          accountDisplayLabel: "dev@cursor.invalid",
          identityConfidence: "verified",
          planLabel: "Pro",
          windows: [
            buildQuotaWindow({
              id: "fast",
              label: "Fast Requests",
              shortLabel: "fast",
              kind: "other",
              usedPercent: 35,
              resetsAt: ctx.nowMs + 5 * 3_600_000,
            }),
          ],
          fetchedAt: ctx.nowMs,
          lastSuccessAt: ctx.nowMs,
          isStale: false,
        };
      },
    });
  };

  const controls: Record<string, () => void> = {
    Local: () => { fail = false; target.set({ ...local }); },
    SSH: () => { fail = false; target.set({ ...remote }); },
    Empty: () => { fail = false; target.set({ ...emptyRemote }); },
    Delay: () => target.set({ ...remote, generation: "delayed", location: { Ssh: { host: "slow", session: "2" } } }),
    Finish: () => delayed?.(),
    Offline: () => target.set(null),
    Fail: () => { fail = true; refreshAgentQuota(); },
    Toggle: () => mounted.update((v) => !v),
    Focus: () => focused.update((v) => !v),
    Narrow: () => width.set(268),
    Wide: () => width.set(348),
    Dark: () => setSetting("colorScheme", "dark"),
    Light: () => setSetting("colorScheme", "light"),
    PluginAdd: addPlugin,
    PluginHide: () => { pluginAvailable = false; refreshAgentQuota(); },
    PluginRemove: () => { pluginDispose?.(); pluginDispose = null; },
    Refresh: refreshAgentQuota,
    Switch: () => { account = "new@example.invalid"; },
  };

  return (
    <Window id="main" title="Agent Quota">
      <View class="flex-1 bg-chrome flex-row">
        <View class="flex-1 items-start pl-3 gap-1 pt-2">
          {Object.entries(controls).map(([name, action]) => (
            <Button testID={`choose-${name}`} size="sm" label={name} onPress={action} />
          ))}
          <Text class="text-fg-muted">{`Accounts ${identityCalls()}`}</Text>
          <Text class="text-fg-muted">{`Probes ${calls()}`}</Text>
          <Text class="text-fg-muted">{canRefreshAgentQuota() ? "Ready" : "Paused"}</Text>
        </View>
        <View style={{ width: width() }} class="border-l border-pane-border bg-sidebar">
          {mounted() ? (
            <QuotaPanel
              current={target}
              activeProvider="codex"
              run={run}
              focused={focused()}
              unavailable="Waiting for a verified connection…"
            />
          ) : null}
        </View>
      </View>
    </Window>
  );
}

mount(Harness);
