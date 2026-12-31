// Rex-style persistent Left Sidebar host sections (`This Mac` + every added
// Managed OMG Remote Host).
//
// Design contract (for Phase 4B `sidebar-integrator` inside `Sidebar.tsx`):
// - When 0 managed remote hosts (and 0 paired HTTP servers and 0 active managed
//   SSH tabs) exist, `<SidebarHostList>` renders the exact flat session list
//   with zero redundant `This Mac` chrome.
// - Once >= 1 managed remote host is added, renders quiet top-level host headers
//   (`💻 This Mac`, then `☁️ <host>` for each added host — always visible even
//   with 0 open sessions or while offline!), grouping each host's managed SSH
//   sessions underneath it while keeping local & ad-hoc unmanaged `ssh` tabs
//   strictly under `This Mac`.

import { computed, platform, reduceMotion, signal, Text, View, type JSX } from "nsh";
import { Menu } from "nsh/desktop";
import * as A from "../nex/actions";
import { model } from "../nex/client";
import { sshTarget, tabPanes, type PaneInfo, type SessionInfo, type TabInfo } from "../nex/types";
import { openSettings } from "../state/ui";
import { settings } from "../state/settings";
import {
  addManagedSSHHost,
  hostKey,
  livePaneStateForHost,
  managedHostDisplayName,
  managedSSHHosts,
  openManagedSSHHostTab,
  provisionManagedSSHHost,
  provisioningState,
  removeManagedSSHHost,
  shortRevision,
  type ManagedSSHHost,
} from "../state/sshHosts";
import type { RemoteHost, RemoteHostIcon } from "../state/remoteHosts";
import { sidebarSide } from "../state/sidebar";
import { t } from "../state/i18n";
import { showToast } from "../state/toasts";
import {
  color,
  colorTransition,
  Count,
  duration,
  Icon,
  IconButton,
  motion,
  tooltip,
  translucent,
  type IconName,
} from "../ui";
import { subtleHoverFill } from "./tabMove";

/** Vertical metrics exported for Phase 4B drag-and-drop height calculation. */
export const HOST_HEADER_HEIGHT = 28;
export const HOST_SECTION_GAP = 12;

const HTTP_HOST_GLYPH: Record<RemoteHostIcon, IconName> = {
  globe: "globe",
  server: "server",
  cloud: "cloud",
  macbook: "laptop",
  macmini: "monitor",
  macstudio: "monitor",
  desktop: "monitor",
};

export type SidebarHostIndicatorKind =
  | "installing"
  | "checking"
  | "connected"
  | "connecting"
  | "reconnecting"
  | "attention"
  | "ready"
  | "offline"
  | "uninstalled"
  | "http";

export interface SidebarHostIndicator {
  readonly kind: SidebarHostIndicatorKind;
  readonly label: string;
  readonly pulse: boolean;
  readonly spinning: boolean;
}

export interface SidebarHostSectionData {
  readonly key: string;
  readonly kind: "ssh" | "http";
  readonly host: string;
  readonly label: string;
  readonly icon: IconName;
  readonly managed: boolean;
  readonly managedHost: ManagedSSHHost | null;
  readonly httpHost: RemoteHost | null;
  readonly sessions: SessionInfo[];
  readonly tabCount: number;
}

export interface SidebarHostPartition {
  readonly multiHost: boolean;
  readonly localSessions: SessionInfo[];
  readonly remoteSections: SidebarHostSectionData[];
}

export function localHostName(): string {
  return platform.os === "macos" ? t("workspace.thisMac") : t("workspace.thisMachine");
}

/** Deterministic testID-safe slug for a host string (e.g. `dev@cloud:2222` -> `dev-cloud-2222`). */
export function hostSlug(host: string): string {
  return host
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "host";
}

/** Returns the managed SSH host owning `tab`, or `null` for local & unmanaged ad-hoc SSH tabs. */
export function tabRemoteHost(
  tab: TabInfo,
  panes: readonly PaneInfo[] = model().panes,
): string | null {
  const byId = new Map(panes.map((p) => [p.id, p]));
  const focused = sshTarget(byId.get(tab.focused));
  if (focused?.host) return focused.host;
  for (const id of tabPanes(tab)) {
    const ssh = sshTarget(byId.get(id));
    if (ssh?.host) return ssh.host;
  }
  return null;
}

/** True when the Left Sidebar should display top-level host headers (`This Mac` + remote hosts).
 * Returns false for pure local setups with 0 managed hosts and 0 active managed SSH tabs. */
export function hasPersistentSidebarHosts(
  managedHosts: readonly ManagedSSHHost[] = managedSSHHosts(),
  httpHosts: readonly RemoteHost[] = settings().remoteHosts,
  allPanes: readonly PaneInfo[] = model().panes,
): boolean {
  if (managedHosts.length > 0 || httpHosts.length > 0) return true;
  return allPanes.some((p) => sshTarget(p) != null);
}

/** Combines persisted `omgd` provisioning state, in-flight tasks, and live pane connections. */
export function resolveHostLiveStatus(
  host: ManagedSSHHost | null,
  allPanes: readonly PaneInfo[],
  inflight: "installing" | "checking" | null | undefined = null,
  kind: "ssh" | "http" = "ssh",
  rawHost?: string,
): SidebarHostIndicator {
  if (kind === "http") {
    return { kind: "http", label: t("workspace.pairedServer"), pulse: false, spinning: false };
  }
  if (inflight === "installing") {
    return { kind: "installing", label: t("workspace.installingOmgd"), pulse: false, spinning: true };
  }
  if (inflight === "checking") {
    return { kind: "checking", label: t("workspace.checkingOmgd"), pulse: false, spinning: true };
  }
  const target = host?.host ?? rawHost ?? "";
  const live = target ? livePaneStateForHost(target, allPanes) : null;
  const rev = host?.omgdRevision ? ` (${shortRevision(host.omgdRevision)})` : "";
  if (live === "Ready") {
    return { kind: "connected", label: t("workspace.connectedOmgdReady", { rev }), pulse: false, spinning: false };
  }
  if (live === "Connecting") {
    return { kind: "connecting", label: t("workspace.connecting"), pulse: true, spinning: false };
  }
  if (live === "Reconnecting") {
    return { kind: "reconnecting", label: t("workspace.reconnecting"), pulse: true, spinning: false };
  }
  if (live === "Attention") {
    return { kind: "attention", label: t("workspace.sshAttention"), pulse: false, spinning: false };
  }
  if (host?.status === "ready") {
    return { kind: "ready", label: t("workspace.omgdReadyIdle", { rev }), pulse: false, spinning: false };
  }
  if (host?.status === "offline") {
    return {
      kind: "offline",
      label: host.lastError ? t("workspace.offlineWithErr", { err: host.lastError }) : t("workspace.offline"),
      pulse: false,
      spinning: false,
    };
  }
  return {
    kind: "uninstalled",
    label: host?.lastError ? t("workspace.omgdNotInstalledErr", { err: host.lastError }) : t("workspace.omgdNotInstalled"),
    pulse: false,
    spinning: false,
  };
}

/** Partitions sessions into `This Mac` (local + ad-hoc unmanaged terminals) and
 * top-level remote host sections (every persistent managed SSH host, plus any
 * paired HTTP servers and any active ephemeral managed SSH host). */
export function partitionSidebarHosts(
  allSessions: readonly SessionInfo[],
  allPanes: readonly PaneInfo[],
  managedHosts: readonly ManagedSSHHost[],
  httpHosts: readonly RemoteHost[] = [],
): SidebarHostPartition {
  const paneById = new Map(allPanes.map((p) => [p.id, p]));
  const tabHost = (tab: TabInfo): string | null => {
    const focused = sshTarget(paneById.get(tab.focused));
    if (focused?.host) return focused.host;
    for (const id of tabPanes(tab)) {
      const ssh = sshTarget(paneById.get(id));
      if (ssh?.host) return ssh.host;
    }
    return null;
  };

  const localSessions: SessionInfo[] = [];
  const remoteByHost = new Map<string, { rawHost: string; sessions: SessionInfo[]; tabCount: number }>();

  for (const session of allSessions) {
    const localTabs: TabInfo[] = [];
    const perHostTabs = new Map<string, { rawHost: string; tabs: TabInfo[] }>();
    for (const tab of session.tabs) {
      const remote = tabHost(tab);
      if (!remote) {
        localTabs.push(tab);
      } else {
        const key = hostKey(remote);
        const bucket = perHostTabs.get(key) ?? { rawHost: remote, tabs: [] };
        bucket.tabs.push(tab);
        perHostTabs.set(key, bucket);
      }
    }
    if (localTabs.length > 0 || session.tabs.length === 0) {
      localSessions.push({ ...session, tabs: localTabs });
    }
    for (const [key, bucket] of perHostTabs.entries()) {
      const entry = remoteByHost.get(key) ?? { rawHost: bucket.rawHost, sessions: [], tabCount: 0 };
      entry.sessions.push({ ...session, tabs: bucket.tabs });
      entry.tabCount += bucket.tabs.length;
      remoteByHost.set(key, entry);
    }
  }

  const multiHost = managedHosts.length > 0 || httpHosts.length > 0 || remoteByHost.size > 0;
  if (!multiHost) {
    return { multiHost: false, localSessions: [...allSessions], remoteSections: [] };
  }

  const remoteSections: SidebarHostSectionData[] = [];
  const seenKeys = new Set<string>();

  for (const managed of managedHosts) {
    const key = hostKey(managed.host);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    const active = remoteByHost.get(key);
    remoteSections.push({
      key: `ssh:${key}`,
      kind: "ssh",
      host: managed.host,
      label: managedHostDisplayName(managed),
      icon: managed.icon,
      managed: true,
      managedHost: managed,
      httpHost: null,
      sessions: active?.sessions ?? [],
      tabCount: active?.tabCount ?? 0,
    });
  }

  for (const [key, active] of remoteByHost.entries()) {
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    remoteSections.push({
      key: `ssh:${key}`,
      kind: "ssh",
      host: active.rawHost,
      label: active.rawHost,
      icon: "cloud",
      managed: false,
      managedHost: null,
      httpHost: null,
      sessions: active.sessions,
      tabCount: active.tabCount,
    });
  }

  for (const http of httpHosts) {
    remoteSections.push({
      key: `http:${http.id}`,
      kind: "http",
      host: http.url,
      label: http.name,
      icon: HTTP_HOST_GLYPH[http.icon] ?? "globe",
      managed: true,
      managedHost: null,
      httpHost: http,
      sessions: [],
      tabCount: 0,
    });
  }

  return { multiHost: true, localSessions, remoteSections };
}

function HostStatusMark(props: { indicator: SidebarHostIndicator; testID?: string }) {
  const animate = () => !reduceMotion() && duration(motion.hover) > 0;
  if (props.indicator.spinning) {
    return (
      <View
        testID={props.testID}
        role="status"
        accessibilityLabel={props.indicator.label}
        tooltip={tooltip(props.indicator.label, "top", sidebarSide() === "left" ? "start" : "end")}
        class="w-3.5 h-3.5 items-center justify-center shrink-0"
        style={
          animate()
            ? {
                animationName: "spin",
                animationDuration: 900,
                animationTimingFunction: "linear",
                animationIterationCount: "infinite",
              }
            : undefined
        }
      >
        <Icon name="spinner" size={11} tone="status-working" />
      </View>
    );
  }
  const dotColor = () => {
    switch (props.indicator.kind) {
      case "connected":
        return color("status-done");
      case "connecting":
      case "reconnecting":
        return color("status-working");
      case "attention":
        return color("status-blocked");
      case "ready":
        return translucent(color("status-done"), 0.55);
      case "http":
        return translucent(color("fg-secondary"), 0.45);
      case "offline":
      case "uninstalled":
      default:
        return translucent(color("fg-muted"), 0.42);
    }
  };
  return (
    <View
      testID={props.testID}
      role="status"
      accessibilityLabel={props.indicator.label}
      tooltip={tooltip(props.indicator.label, "top", sidebarSide() === "left" ? "start" : "end")}
      class="w-3 h-3 items-center justify-center shrink-0"
    >
      <View
        class="w-[6px] h-[6px] rounded-full"
        style={{
          backgroundColor: dotColor(),
          ...(props.indicator.pulse && animate()
            ? {
                animationName: "pulse",
                animationDuration: 1400,
                animationIterationCount: "infinite",
              }
            : {}),
        }}
      />
    </View>
  );
}

/** Quiet Rex-style `💻 This Mac` header rendered above local sessions whenever
 * >= 1 managed remote host exists. */
export function SidebarLocalHostHeader(props: {
  onNewTab?: () => void;
  onOpenSettings?: () => void;
}) {
  const hovered = signal(false);
  const name = () => localHostName();
  const handleNewTab = () => {
    if (props.onNewTab) props.onNewTab();
    else void A.newTab();
  };
  const handleSettings = () => {
    if (props.onOpenSettings) props.onOpenSettings();
    else openSettings("remote-hosts");
  };
  const openMenu = () =>
    Menu.popup([
      { label: t("workspace.newLocalTab"), onSelect: handleNewTab },
      { type: "separator" },
      { label: t("workspace.remoteHostSettings"), onSelect: handleSettings },
    ]);

  return (
    <View
      testID="sidebar-host-local"
      role="header"
      accessibilityLabel={name()}
      class="h-7 flex-row items-center pl-1 gap-1.5 rounded-(--radius-row)"
      style={{
        paddingRight: 5,
        backgroundColor: hovered() ? subtleHoverFill() : "transparent",
        ...colorTransition(),
      }}
      onMouseEnter={() => hovered.set(true)}
      onMouseLeave={() => hovered.set(false)}
      onContextMenu={() => void openMenu()}
    >
      <Icon name="laptop" size={13} tone={hovered() ? "foreground" : "fg-muted"} />
      <Text
        class={`flex-1 line-clamp-1 text-[12px] font-medium ${
          hovered() ? "text-foreground" : "text-fg-secondary"
        }`}
      >
        {name()}
      </Text>
      <View class="w-6 h-6 items-center justify-center shrink-0">
        {hovered() ? (
          <IconButton
            testID="sidebar-host-local-new"
            variant="pane"
            icon="plus"
            label={t("workspace.newTabOn", { name: name() })}
            onPress={handleNewTab}
          />
        ) : null}
      </View>
    </View>
  );
}

function SessionSlot(props: {
  session: SessionInfo;
  index: number;
  component?: (props: { session: SessionInfo; index: number }) => JSX.Element;
  render?: (session: SessionInfo, index: number) => JSX.Element;
}) {
  if (props.component) {
    const Comp = props.component;
    return <Comp session={props.session} index={props.index} />;
  }
  return <>{props.render?.(props.session, props.index)}</>;
}

export interface SidebarRemoteHostSectionProps {
  readonly section: SidebarHostSectionData;
  readonly panes: readonly PaneInfo[];
  readonly inflight?: "installing" | "checking" | null;
  readonly renderSession?: (session: SessionInfo, index: number) => JSX.Element;
  readonly sessionComponent?: (props: { session: SessionInfo; index: number }) => JSX.Element;
  readonly onNewTab?: (host: string) => void;
  readonly onProvision?: (host: string) => void;
  readonly onCheckStatus?: (host: string) => void;
  readonly onRemove?: (host: string) => void;
  readonly onOpenSettings?: () => void;
}

/** Persistent Rex-style remote host section (`☁️ cloud`) with live status dot,
 * hover-revealed `+`, right-click management menu, grouped sessions, and calm
 * empty-host affordance when 0 sessions are open. */
export function SidebarRemoteHostSection(props: SidebarRemoteHostSectionProps) {
  const hovered = signal(false);
  const emptyHovered = signal(false);
  const collapsed = signal(false);

  const slug = computed(() => hostSlug(props.section.host));
  const indicator = computed(() =>
    resolveHostLiveStatus(
      props.section.managedHost,
      props.panes,
      props.inflight,
      props.section.kind,
      props.section.host,
    ),
  );
  const busy = computed(() => indicator().spinning);
  const connected = computed(() => indicator().kind === "connected");

  const handleNewTab = () => {
    if (props.section.kind === "http") {
      if (props.onOpenSettings) props.onOpenSettings();
      else openSettings("remote-hosts");
      return;
    }
    if (props.onNewTab) props.onNewTab(props.section.host);
    else void openManagedSSHHostTab(props.section.host);
  };
  const handleProvision = () => {
    if (props.section.kind !== "ssh" || busy()) return;
    if (props.onProvision) props.onProvision(props.section.host);
    else void provisionManagedSSHHost(props.section.host, { install: true });
  };
  const handleCheckStatus = () => {
    if (props.section.kind !== "ssh" || busy()) return;
    if (props.onCheckStatus) props.onCheckStatus(props.section.host);
    else void provisionManagedSSHHost(props.section.host, { install: false });
  };
  const handleOpenSettings = () => {
    if (props.onOpenSettings) props.onOpenSettings();
    else openSettings("remote-hosts");
  };
  const handleRemove = () => {
    if (props.onRemove) {
      props.onRemove(props.section.host);
      return;
    }
    removeManagedSSHHost(props.section.host);
    showToast({ kind: "success", title: t("settings.remote.removedFromSidebar", { name: props.section.label }) }, 2400);
  };

  const openMenu = () => {
    if (props.section.kind === "http") {
      return Menu.popup([
        { label: t("workspace.remoteHostSettings"), onSelect: handleOpenSettings },
      ]);
    }
    return Menu.popup([
      { label: t("workspace.newTabOn", { name: props.section.label }), onSelect: handleNewTab },
      { type: "separator" },
      { label: t("workspace.installUpdateOmgd"), disabled: busy(), onSelect: handleProvision },
      { label: t("workspace.checkOmgdStatus"), disabled: busy(), onSelect: handleCheckStatus },
      { label: t("workspace.remoteHostSettings"), onSelect: handleOpenSettings },
      { type: "separator" },
      props.section.managed
        ? { label: t("workspace.removeHost"), onSelect: handleRemove }
        : {
            label: t("workspace.pinToSidebar"),
            onSelect: () => {
              addManagedSSHHost(props.section.host);
              showToast({ kind: "success", title: t("workspace.pinnedToSidebar", { name: props.section.label }) }, 2400);
            },
          },
    ]);
  };

  const headerTooltip = () => {
    const title =
      props.section.label.trim().toLowerCase() !== props.section.host.trim().toLowerCase()
        ? `${props.section.label} (${props.section.host})`
        : props.section.host;
    return `${title} — ${indicator().label}`;
  };

  const emptyHintLabel = () => {
    if (props.section.kind === "http") return t("workspace.openRemoteHosts");
    switch (indicator().kind) {
      case "installing":
        return t("workspace.installingOmgd");
      case "checking":
        return t("workspace.checkingOmgd");
      case "uninstalled":
        return t("workspace.installOmgdEllipsis");
      case "offline":
        return t("workspace.offlineNewTab");
      default:
        return t("workspace.newTabLower");
    }
  };

  const handleEmptyPress = () => {
    if (busy()) return;
    if (props.section.kind === "ssh" && indicator().kind === "uninstalled") {
      handleProvision();
    } else {
      handleNewTab();
    }
  };

  return (
    <View testID={`sidebar-host-section-${slug()}`} class="mt-3">
      <View
        testID={`sidebar-host-${slug()}`}
        role="button"
        accessibilityLabel={`${props.section.label}, ${indicator().label}`}
        accessibilityState={{ expanded: !collapsed() }}
        tooltip={tooltip(headerTooltip(), "top", sidebarSide() === "left" ? "start" : "end")}
        class="h-7 flex-row items-center pl-1 gap-1.5 rounded-(--radius-row)"
        style={{
          paddingRight: 5,
          backgroundColor: hovered() ? subtleHoverFill() : "transparent",
          ...colorTransition(),
        }}
        onMouseEnter={() => hovered.set(true)}
        onMouseLeave={() => hovered.set(false)}
        onPress={() => {
          if (props.section.sessions.length > 0) collapsed.update((v) => !v);
          else handleNewTab();
        }}
        onContextMenu={() => void openMenu()}
      >
        <Icon
          name={props.section.icon}
          size={13}
          tone={hovered() ? "foreground" : connected() ? "fg-secondary" : "fg-muted"}
        />
        <Text
          class={`flex-1 line-clamp-1 text-[12px] font-medium ${
            hovered()
              ? "text-foreground"
              : connected()
                ? "text-foreground"
                : "text-fg-secondary"
          }`}
        >
          {props.section.label}
        </Text>
        <HostStatusMark indicator={indicator()} testID={`sidebar-host-status-${slug()}`} />
        <View class="w-6 h-6 items-center justify-center shrink-0">
          {hovered() && props.section.kind === "ssh" ? (
            <IconButton
              testID={`sidebar-host-new-${slug()}`}
              variant="pane"
              icon="plus"
              label={t("workspace.newTabOn", { name: props.section.label })}
              onPress={handleNewTab}
            />
          ) : props.section.tabCount > 0 ? (
            <Count testID={`sidebar-host-count-${slug()}`} value={props.section.tabCount} />
          ) : null}
        </View>
      </View>

      {!collapsed() ? (
        props.section.sessions.length > 0 ? (
          <View class="mt-0.5">
            <Each of={props.section.sessions} key={(s) => s.id}>
              {(s, i) => (
                <SessionSlot
                  session={s()}
                  index={i()}
                  component={props.sessionComponent}
                  render={props.renderSession}
                />
              )}
            </Each>
          </View>
        ) : (
          <View
            testID={`sidebar-host-empty-${slug()}`}
            role="button"
            accessibilityLabel={t("workspace.actionOnHost", { action: emptyHintLabel(), name: props.section.label })}
            class="h-[26px] flex-row items-center pl-4 pr-2 gap-1.5 rounded-(--radius-row)"
            style={{
              backgroundColor: emptyHovered() && !busy() ? subtleHoverFill() : "transparent",
              ...colorTransition(),
            }}
            onMouseEnter={() => emptyHovered.set(true)}
            onMouseLeave={() => emptyHovered.set(false)}
            onPress={handleEmptyPress}
            onContextMenu={() => void openMenu()}
          >
            {!busy() ? (
              <Icon
                name={props.section.kind === "ssh" && indicator().kind === "uninstalled" ? "cloud" : "plus"}
                size={11}
                tone={emptyHovered() ? "fg-secondary" : "fg-tertiary"}
              />
            ) : null}
            <Text
              class={`flex-1 line-clamp-1 text-[11px] ${
                emptyHovered() && !busy() ? "text-fg-secondary" : "text-fg-muted"
              }`}
            >
              {emptyHintLabel()}
            </Text>
          </View>
        )
      ) : null}
    </View>
  );
}

export interface SidebarHostListProps {
  /** Visible sessions from `Sidebar.tsx` (already projected by Tab Groups). */
  readonly sessions: readonly SessionInfo[];
  /** Renders one session group (`<SessionGroup session={s} index={i} />`). */
  readonly renderSession?: (session: SessionInfo, index: number) => JSX.Element;
  /** Fine-grained reactive component form (`SessionGroup` in `Sidebar.tsx`) so
   * existing sessions update in place without remounting on tab changes. */
  readonly sessionComponent?: (props: { session: SessionInfo; index: number }) => JSX.Element;
  /** Optional overrides for deterministic testing; defaults to live Nex/OMG reactive state. */
  readonly panes?: readonly PaneInfo[];
  readonly managedHosts?: readonly ManagedSSHHost[];
  readonly httpHosts?: readonly RemoteHost[];
  readonly inflightMap?: Readonly<Record<string, "installing" | "checking">>;
  readonly onNewLocalTab?: () => void;
  readonly onNewRemoteTab?: (host: string) => void;
  readonly onProvisionHost?: (host: string) => void;
  readonly onCheckHostStatus?: (host: string) => void;
  readonly onRemoveHost?: (host: string) => void;
  readonly onOpenSettings?: () => void;
}

/** Top-level drop-in component for `Sidebar.tsx`:
 * - Single-host mode (0 remote hosts): renders flat `<Each of={sessions}>` with zero extra chrome.
 * - Multi-host mode (>= 1 remote host): renders `💻 This Mac` + local sessions, followed by
 *   each persistent `☁️ <host>` section and its grouped sessions. */
export function SidebarHostList(props: SidebarHostListProps) {
  const panes = computed(() => props.panes ?? model().panes);
  const managed = computed(() => props.managedHosts ?? managedSSHHosts());
  const http = computed(() => props.httpHosts ?? settings().remoteHosts);
  const inflight = computed(() => props.inflightMap ?? provisioningState());

  const partition = computed(() =>
    partitionSidebarHosts(props.sessions, panes(), managed(), http()),
  );

  return (
    <If
      when={partition().multiHost}
      else={
        <Each of={props.sessions} key={(s) => s.id}>
          {(s, i) => (
            <SessionSlot
              session={s()}
              index={i()}
              component={props.sessionComponent}
              render={props.renderSession}
            />
          )}
        </Each>
      }
    >
      <View testID="sidebar-hosts">
        <SidebarLocalHostHeader
          onNewTab={props.onNewLocalTab}
          onOpenSettings={props.onOpenSettings}
        />
        <View class="mt-0.5">
          <Each of={partition().localSessions} key={(s) => s.id}>
            {(s, i) => (
              <SessionSlot
                session={s()}
                index={i()}
                component={props.sessionComponent}
                render={props.renderSession}
              />
            )}
          </Each>
        </View>
        <Each of={partition().remoteSections} key={(sec) => sec.key}>
          {(sec) => (
            <SidebarRemoteHostSection
              section={sec()}
              panes={panes()}
              inflight={sec().kind === "ssh" ? (inflight()[hostKey(sec().host)] ?? null) : null}
              renderSession={props.renderSession}
              sessionComponent={props.sessionComponent}
              onNewTab={props.onNewRemoteTab}
              onProvision={props.onProvisionHost}
              onCheckStatus={props.onCheckHostStatus}
              onRemove={props.onRemoveHost}
              onOpenSettings={props.onOpenSettings}
            />
          )}
        </Each>
      </View>
    </If>
  );
}
