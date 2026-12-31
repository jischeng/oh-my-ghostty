// Rex-style persistent Left Sidebar remote hosts + omgd provisioning model +
// unmanaged ad-hoc SSH inspector boundary tests.
//
//   NEX_HOME=<temp dir> NEX_NO_DAEMON=1 nsh test tests/sidebar-hosts.test.tsx

import { expect, open, test } from "nsh/test";
import type { PaneInfo, SessionInfo } from "../src/nex/types";
import { setSetting } from "../src/state/settings";
import {
  addManagedSSHHost,
  hostKey,
  isManagedSSHHost,
  managedSSHHosts,
  provisionManagedSSHHost,
  rememberSSHHost,
  removeManagedSSHHost,
  resetManagedSSHHostsForTest,
  type ManagedSSHHost,
} from "../src/state/sshHosts";
import {
  hasPersistentSidebarHosts,
  partitionSidebarHosts,
  resolveHostLiveStatus,
  tabRemoteHost,
} from "../src/workspace/SidebarHosts";

const rexStub = {
  "nex-native": {
    "Nex.model": () => () => null,
    "Nex.status": () => () => null,
    "Nex.onEvent": () => () => {},
    "Nex.connect": async () => {},
    "Nex.version": "test",
  },
};

function fakePane(id: number, overrides: Partial<PaneInfo> = {}): PaneInfo {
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

function fakeSession(id: number, name: string, tabs: Array<{ id: number; pane: number }>): SessionInfo {
  return {
    id,
    name,
    tabs: tabs.map((t) => ({
      id: t.id,
      name: null,
      layout: { Pane: t.pane },
      focused: t.pane,
      zoomed: null,
      muted: false,
      floats: [],
    })),
    active_tab: tabs[0]?.id ?? 0,
    created_at: 1,
    last_active_at: 1,
    hidden: [],
  };
}

function encode(text: string): number[] {
  return Array.from(new TextEncoder().encode(text));
}

test("managed SSH host state persists explicitly added hosts and never auto-registers ad-hoc ssh", async () => {
  resetManagedSSHHostsForTest();
  setSetting("sshFavorites", []);
  setSetting("sshRecent", []);

  // Ad-hoc recent remember does NOT pin or register a host in managedSSHHosts.
  rememberSSHHost("ephemeral-box");
  expect(isManagedSSHHost("ephemeral-box")).toBe(false);
  expect(managedSSHHosts()).toEqual([]);

  // Explicitly adding a managed host registers it with clean defaults.
  const added = addManagedSSHHost({ host: "dev@cloud.internal:2222", label: "cloud", icon: "cloud" });
  expect(added).not.toBeNull();
  expect(isManagedSSHHost("dev@CLOUD.INTERNAL:2222")).toBe(true);
  expect(managedSSHHosts().map((h) => h.host)).toEqual(["dev@cloud.internal:2222"]);
  expect(managedSSHHosts()[0]!.status).toBe("uninstalled");

  // Explicit provision request succeeds -> marks ready + records installed revision.
  const calls: Array<Record<string, unknown>> = [];
  const ok = await provisionManagedSSHHost("dev@cloud.internal:2222", {
    install: true,
    quiet: true,
    request: async (op) => {
      calls.push(op);
      return { Executed: { code: 0, stdout: encode("OMG_PROVISION_READY 22abe423807aa35a05a7\n"), stderr: [] } };
    },
  });
  expect(calls).toEqual([{ ProvisionSshHost: { host: "dev@cloud.internal:2222", install: true } }]);
  expect(ok.ok).toBe(true);
  expect(ok.status).toBe("ready");
  expect(ok.revision).toBe("22abe423807aa35a05a7");
  expect(managedSSHHosts()[0]!.status).toBe("ready");
  expect(managedSSHHosts()[0]!.omgdRevision).toBe("22abe423807aa35a05a7");

  // Explicit probe finding missing runtime -> marks uninstalled cleanly.
  const missing = await provisionManagedSSHHost("dev@cloud.internal:2222", {
    install: false,
    quiet: true,
    request: async () => ({
      Executed: { code: 10, stdout: encode("OMG_PROVISION_MISSING 22abe423807aa35a05a7\n"), stderr: [] },
    }),
  });
  expect(missing.ok).toBe(false);
  expect(missing.status).toBe("uninstalled");
  expect(managedSSHHosts()[0]!.status).toBe("uninstalled");

  // SSH transport failure -> marks offline with sanitized single-line error.
  const offline = await provisionManagedSSHHost("dev@cloud.internal:2222", {
    install: false,
    quiet: true,
    request: async () => ({
      Executed: { code: 255, stdout: [], stderr: encode("ssh: connect to host cloud.internal port 2222: Connection refused\n") },
    }),
  });
  expect(offline.ok).toBe(false);
  expect(offline.status).toBe("offline");
  expect(managedSSHHosts()[0]!.status).toBe("offline");
  expect(managedSSHHosts()[0]!.lastError).toContain("Connection refused");

  // Removal cleans up managed list cleanly.
  removeManagedSSHHost("dev@cloud.internal:2222");
  expect(isManagedSSHHost("dev@cloud.internal:2222")).toBe(false);
  expect(managedSSHHosts()).toEqual([]);
});

test("partitionSidebarHosts keeps single-host mode flat and groups managed remote tabs cleanly", () => {
  const localPane = fakePane(1);
  const adhocSsh = fakePane(2, {
    program: "ssh",
    cwd: "",
    context: { location: "Unknown", state: "Unknown", generation: "" },
  });
  const managedCloudPane = fakePane(3, {
    cwd: "/home/dev/omg",
    context: { location: { Ssh: { host: "cloud", session: "uuid-1" } }, state: "Ready", generation: "g3" },
  });

  const sessions = [
    fakeSession(1, "solar-oasis", [
      { id: 10, pane: 1 },
      { id: 11, pane: 2 },
    ]),
  ];

  // 0 managed hosts and 0 managed SSH panes -> single-host mode (no redundant This Mac chrome).
  expect(hasPersistentSidebarHosts([], [], [localPane, adhocSsh])).toBe(false);
  const single = partitionSidebarHosts(sessions, [localPane, adhocSsh], []);
  expect(single.multiHost).toBe(false);
  expect(single.remoteSections).toEqual([]);
  expect(single.localSessions[0]!.tabs.map((t) => t.id)).toEqual([10, 11]);

  // Ad-hoc unmanaged SSH stays local, never attributed to a remote host.
  expect(tabRemoteHost(sessions[0]!.tabs[1]!, [localPane, adhocSsh])).toBeNull();

  // Adding a managed host shows multi-host mode EVEN with 0 open remote sessions!
  const cloudHost: ManagedSSHHost = {
    host: "cloud",
    label: "",
    icon: "cloud",
    status: "ready",
    omgdRevision: "22abe423",
    lastError: null,
    addedAt: 1,
    lastCheckedAt: 1,
  };
  const emptyRemote = partitionSidebarHosts(sessions, [localPane, adhocSsh], [cloudHost]);
  expect(emptyRemote.multiHost).toBe(true);
  expect(emptyRemote.remoteSections).toHaveLength(1);
  expect(emptyRemote.remoteSections[0]!.host).toBe("cloud");
  expect(emptyRemote.remoteSections[0]!.sessions).toEqual([]);
  expect(emptyRemote.remoteSections[0]!.tabCount).toBe(0);

  // Opening a managed SSH tab groups it under `cloud` while local + ad-hoc tabs stay under `This Mac`.
  const mixedSessions = [
    fakeSession(1, "solar-oasis", [
      { id: 10, pane: 1 },
      { id: 11, pane: 2 },
      { id: 12, pane: 3 },
    ]),
  ];
  const grouped = partitionSidebarHosts(mixedSessions, [localPane, adhocSsh, managedCloudPane], [cloudHost]);
  expect(grouped.localSessions[0]!.tabs.map((t) => t.id)).toEqual([10, 11]);
  expect(grouped.remoteSections[0]!.sessions[0]!.tabs.map((t) => t.id)).toEqual([12]);
  expect(grouped.remoteSections[0]!.tabCount).toBe(1);

  // Live status resolution follows installing > connected > ready > offline/uninstalled.
  expect(resolveHostLiveStatus(cloudHost, [managedCloudPane], "installing").kind).toBe("installing");
  expect(resolveHostLiveStatus(cloudHost, [managedCloudPane], null).kind).toBe("connected");
  expect(resolveHostLiveStatus(cloudHost, [localPane], null).kind).toBe("ready");
  expect(resolveHostLiveStatus({ ...cloudHost, status: "offline" }, [localPane], null).kind).toBe("offline");
  expect(hostKey("Dev@Cloud:2222")).toBe("Dev@cloud:2222");
});

test("SidebarHostList renders Rex-style persistent hosts, status transitions, context menus, and calm unmanaged SSH notes", async () => {
  const app = await open("./sidebar-hosts.harness.tsx", {
    width: 1120,
    height: 680,
    platform: "macos",
    modules: rexStub,
    storage: {
      "nex.settings.v1": JSON.stringify({ onboarded: true, revision: 10 }),
    },
  });
  try {
    await app.waitFor("id:sidebar-stage", { timeout: 15000 });

    // Single-host mode: no redundant `This Mac` header.
    expect(app.count("id:sidebar-host-local")).toBe(0);
    expect(app.shows("id:rendered-session-solar-oasis")).toBe(true);

    // Unmanaged ad-hoc SSH boundaries in Files and Quota both render unified calm 2-tier InspectorNote.
    await app.waitFor("id:files-unavailable-state");
    expect(app.texts("id:files-unavailable-state").join(" ")).toContain("Unmanaged SSH host");
    expect(app.texts("id:files-unavailable-state").join(" ")).toContain(
      "Add this host in Remote Hosts to enable Files, Git, and Quota.",
    );
    expect(app.shows("id:files-open-remote-hosts")).toBe(true);

    await app.waitFor("id:agent-quota-unavailable");
    expect(app.texts("id:agent-quota-unavailable").join(" ")).toContain("Unmanaged SSH host");
    expect(app.texts("id:agent-quota-unavailable").join(" ")).toContain(
      "Add this host in Remote Hosts to enable Files, Git, and Quota.",
    );
    await app.press("id:agent-quota-open-remote-hosts");
    await app.waitFor("text:action:quota-open-remote-hosts");

    // Add managed host `cloud` -> `This Mac` + `cloud` immediately stay visible even with 0 sessions!
    await app.press("id:btn-add-cloud");
    await app.waitFor("id:sidebar-host-local");
    await app.waitFor("id:sidebar-host-cloud");
    await app.waitFor("id:sidebar-host-empty-cloud");
    expect(app.texts("id:sidebar-host-empty-cloud").join(" ")).toContain("Install omgd");

    // Clicking empty uninstalled hint starts explicit omgd install (shows installing state).
    await app.press("id:sidebar-host-empty-cloud");
    await app.waitFor("text:action:provision:cloud");
    expect(app.texts("id:sidebar-host-empty-cloud").join(" ")).toContain("Installing omgd");

    // Mark `cloud` ready -> empty hint switches to calm `New tab` and opens managed tab on click.
    await app.press("id:btn-cloud-ready");
    await app.waitUntil(() => app.texts("id:sidebar-host-empty-cloud").join(" ").includes("New tab"));
    await app.press("id:sidebar-host-empty-cloud");
    await app.waitFor("text:action:new-remote:cloud");

    // Attach a managed SSH session on `cloud` -> grouped under `cloud`, while local + ad-hoc stay under `This Mac`.
    await app.press("id:btn-attach-cloud-tab");
    await app.waitFor("id:rendered-session-deeproute");
    expect(app.shows("id:rendered-tab-cloud-work")).toBe(true);
    expect(app.shows("id:rendered-tab-local-tab")).toBe(true);
    expect(app.shows("id:rendered-tab-adhoc-ssh-tab")).toBe(true);
    expect(app.count("id:sidebar-host-empty-cloud")).toBe(0);
    expect(app.texts("id:sidebar-host-count-cloud").join("")).toBe("1");

    // Every host header reveals the same round 24 pt creation button as a
    // session row: circular hit container and lightweight `circlePlus` glyph.
    await app.hover("id:sidebar-host-local");
    await app.waitFor("id:sidebar-host-local-new");
    const localCreate = app.layout("id:sidebar-host-local-new")!;
    const localStyle = app.viewStyle("id:sidebar-host-local-new");
    expect(app.accessibility("id:sidebar-host-local-new")?.label).toBe("New Local Tab");
    await app.hover("id:sidebar-host-cloud");
    await app.waitFor("id:sidebar-host-new-cloud");
    const remoteCreate = app.layout("id:sidebar-host-new-cloud")!;
    const remoteStyle = app.viewStyle("id:sidebar-host-new-cloud");
    expect(app.accessibility("id:sidebar-host-new-cloud")?.label).toBe("New Tab on cloud");
    for (const box of [localCreate, remoteCreate]) {
      expect(box.width).toBe(24);
      expect(box.height).toBe(24);
    }
    for (const style of [localStyle, remoteStyle]) {
      const radii = style?.cornerRadii ?? [];
      expect(radii).toHaveLength(4);
      expect(radii.every((r) => r >= 12)).toBe(true);
    }
    expect(localStyle?.backgroundColor).toBe(remoteStyle?.backgroundColor);
    await app.hover("id:sidebar-host-new-cloud");
    expect(app.viewStyle("id:sidebar-host-new-cloud")?.backgroundColor).toBeDefined();
    await app.press("id:sidebar-host-new-cloud");
    await app.waitFor("text:action:new-remote:cloud");

    // New and fold are peers. Neither switches host or destroys a session.
    expect(app.shows("id:rendered-tab-cloud-work")).toBe(true);
    await app.press("id:sidebar-host-cloud-fold");
    await app.waitUntil(() => !app.count("id:rendered-tab-cloud-work"));
    expect(app.shows("id:rendered-tab-local-tab")).toBe(true);
    await app.hover("id:sidebar-host-local");
    await app.press("id:sidebar-host-local-fold");
    await app.waitUntil(() => !app.count("id:rendered-tab-local-tab"));
    await app.press("id:sidebar-host-cloud-fold");
    await app.waitFor("id:rendered-tab-cloud-work");
    expect(app.count("id:rendered-tab-local-tab")).toBe(0);
    await app.press("id:sidebar-host-local-fold");
    await app.waitFor("id:rendered-tab-local-tab");

    // Right-click menu offers Install / Update omgd, Remote Host Settings…, and Remove Host.
    await app.rightClick("id:sidebar-host-cloud");
    await app.chooseMenuItem("Remote Host Settings…");
    await app.waitFor("text:action:open-settings");

    await app.rightClick("id:sidebar-host-cloud");
    await app.chooseMenuItem("Remove Host");
    await app.waitFor("text:action:remove:cloud");

    // Removing the last remote host restores the clean single-host layout (no redundant `This Mac`).
    await app.waitUntil(() => app.count("id:sidebar-host-local") === 0, { timeout: 5000 });
    expect(app.count("id:sidebar-host-cloud")).toBe(0);
  } finally {
    app.dispose();
  }
}, 30000);
