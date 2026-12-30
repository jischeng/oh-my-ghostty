// Deterministic headless UI harness for `SidebarHosts`, plus the unmanaged-SSH
// InspectorNote boundaries in `FilesInspector` and `QuotaPanel`.
import { mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { QuotaPanel } from "../src/extensions/agent-quota/integration";
import { FilesInspector } from "../src/extensions/files/FilesInspector";
import { createMockFilesHostAdapter } from "../src/extensions/files/host";
import type { PaneInfo, SessionInfo } from "../src/nex/types";
import { applyAppearance } from "../src/state/appearance";
import { loadSettings } from "../src/state/settings";
import { hostKey, type ManagedSSHHost } from "../src/state/sshHosts";
import { SidebarHostList } from "../src/workspace/SidebarHosts";
import { Button } from "../src/ui";

function pane(id: number, overrides: Partial<PaneInfo> = {}): PaneInfo {
  return {
    id,
    name: null,
    title: "zsh",
    cwd: "/Users/dev/work",
    program: "zsh",
    pid: 100 + id,
    cols: 80,
    rows: 24,
    exited: null,
    activity: "Idle",
    activity_message: null,
    progress: null,
    bell: false,
    owner: 1,
    last_output_ms: 0,
    at_prompt: true,
    context: { location: "Local", state: "Ready", generation: `g-${id}` },
    ...overrides,
  };
}

function session(id: number, name: string, tabDefs: Array<{ id: number; name: string; pane: number }>): SessionInfo {
  return {
    id,
    name,
    tabs: tabDefs.map((t) => ({
      id: t.id,
      name: t.name,
      layout: { Pane: t.pane },
      focused: t.pane,
      zoomed: null,
      muted: false,
      floats: [],
    })),
    active_tab: tabDefs[0]?.id ?? 0,
    created_at: 1,
    last_active_at: 10,
    hidden: [],
  };
}

function Harness() {
  void loadSettings();
  applyAppearance();

  const localPane = pane(1, { title: "local-shell" });
  const adHocSshPane = pane(2, {
    title: "dev@cloud:~",
    program: "ssh",
    cwd: "",
    context: { location: "Unknown", state: "Unknown", generation: "" },
  });
  const managedCloudPane = pane(3, {
    title: "cloud",
    cwd: "/home/dev/omg",
    context: {
      location: { Ssh: { host: "cloud", session: "uuid-cloud-1" } },
      state: "Ready",
      generation: "ssh-gen-1",
    },
  });

  const panes = signal<PaneInfo[]>([localPane, adHocSshPane]);
  const allSessions = signal<SessionInfo[]>([
    session(1, "solar-oasis", [
      { id: 10, name: "local-tab", pane: 1 },
      { id: 11, name: "adhoc-ssh-tab", pane: 2 },
    ]),
  ]);
  const managedHosts = signal<ManagedSSHHost[]>([]);
  const inflightMap = signal<Record<string, "installing" | "checking">>({});
  const lastAction = signal("none");

  const unmanagedFilesAdapter = createMockFilesHostAdapter({
    initialTargetStatus: {
      kind: "unmanaged-remote",
      target: null,
      isRemote: true,
      hostLabel: null,
      message: "Use Connect via OMG SSH for a managed remote terminal.",
    },
  });

  const addCloudHost = () => {
    managedHosts.set([
      {
        host: "cloud",
        label: "cloud",
        icon: "cloud",
        status: "uninstalled",
        omgdRevision: null,
        lastError: null,
        addedAt: 1,
        lastCheckedAt: null,
      },
    ]);
  };

  const setCloudInstalling = () => {
    inflightMap.set({ [hostKey("cloud")]: "installing" });
  };

  const setCloudReady = () => {
    inflightMap.set({});
    managedHosts.update((list) =>
      list.map((h) =>
        hostKey(h.host) === "cloud"
          ? { ...h, status: "ready", omgdRevision: "deadbeef1234", lastError: null }
          : h,
      ),
    );
  };

  const attachCloudTab = () => {
    panes.set([localPane, adHocSshPane, managedCloudPane]);
    allSessions.set([
      session(1, "solar-oasis", [
        { id: 10, name: "local-tab", pane: 1 },
        { id: 11, name: "adhoc-ssh-tab", pane: 2 },
      ]),
      session(2, "deeproute", [{ id: 20, name: "cloud-work", pane: 3 }]),
    ]);
  };

  const removeCloudHost = () => {
    managedHosts.set([]);
    inflightMap.set({});
    panes.set([localPane, adHocSshPane]);
    allSessions.set([
      session(1, "solar-oasis", [
        { id: 10, name: "local-tab", pane: 1 },
        { id: 11, name: "adhoc-ssh-tab", pane: 2 },
      ]),
    ]);
  };

  return (
    <Window id="main" title="Sidebar Hosts Harness">
      <View class="flex-1 bg-chrome flex-row">
        {/* Left: Rex-style sidebar column */}
        <View testID="sidebar-stage" class="w-[260px] border-r border-pane-border px-2 py-2">
          <SidebarHostList
            sessions={allSessions()}
            panes={panes()}
            managedHosts={managedHosts()}
            httpHosts={[]}
            inflightMap={inflightMap()}
            renderSession={(s) => (
              <View testID={`rendered-session-${s.name}`} class="pl-2 py-0.5">
                <Text class="text-[12px] text-fg-secondary">{s.name}</Text>
                {s.tabs.map((t) => (
                  <Text testID={`rendered-tab-${t.name}`} class="pl-2 text-[11px] text-foreground">
                    {t.name}
                  </Text>
                ))}
              </View>
            )}
            onNewLocalTab={() => lastAction.set("new-local")}
            onNewRemoteTab={(h) => lastAction.set(`new-remote:${h}`)}
            onProvisionHost={(h) => {
              lastAction.set(`provision:${h}`);
              setCloudInstalling();
            }}
            onCheckHostStatus={(h) => lastAction.set(`check:${h}`)}
            onRemoveHost={(h) => {
              lastAction.set(`remove:${h}`);
              removeCloudHost();
            }}
            onOpenSettings={() => lastAction.set("open-settings")}
          />
        </View>

        {/* Middle: Harness controls */}
        <View class="w-[220px] p-3 gap-1.5 border-r border-pane-border">
          <Button testID="btn-add-cloud" size="sm" label="Add cloud" onPress={addCloudHost} />
          <Button testID="btn-cloud-installing" size="sm" label="Installing" onPress={setCloudInstalling} />
          <Button testID="btn-cloud-ready" size="sm" label="Ready" onPress={setCloudReady} />
          <Button testID="btn-attach-cloud-tab" size="sm" label="Attach cloud tab" onPress={attachCloudTab} />
          <Button testID="btn-remove-cloud" size="sm" label="Remove cloud" onPress={removeCloudHost} />
          <Text testID="last-action" class="pt-2 text-[11px] text-fg-secondary">
            {`action:${lastAction()}`}
          </Text>
        </View>

        {/* Right: Unmanaged SSH boundaries in Files + Quota */}
        <View class="flex-1 flex-row">
          <View class="flex-1 border-r border-pane-border">
            <FilesInspector adapter={unmanagedFilesAdapter} width={280} />
          </View>
          <View class="flex-1">
            <QuotaPanel
              current={() => null}
              run={async () => null}
              activeProvider={null}
              focused={true}
              antigravityManualQuota={true}
              unavailableIcon="cloud"
              unavailableTitle="Unmanaged SSH host"
              unavailable="Add this host in Remote Hosts to enable Files, Git, and Quota."
              unavailableAction={{
                label: "Open Remote Hosts",
                testID: "agent-quota-open-remote-hosts",
                onPress: () => lastAction.set("quota-open-remote-hosts"),
              }}
            />
          </View>
        </View>
      </View>
    </Window>
  );
}

mount(Harness);
