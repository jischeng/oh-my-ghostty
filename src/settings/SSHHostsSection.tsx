import { cleanup, computed, signal, Text, untracked, View } from "nsh";
import { Dialog } from "nsh/base";
import { newRemoteTab, runPaneCommand } from "../nex/actions";
import { currentSession, focusedPaneTarget, model, status } from "../nex/client";
import type { PaneTarget } from "../nex/target";
import { setSetting, settings } from "../state/settings";
import {
  addManagedSSHHost,
  hostKey,
  isManagedSSHHost,
  isSSHDestination,
  livePaneStateForHost,
  MANAGED_HOST_ICONS,
  managedHostDisplayName,
  managedHostStatusSummary,
  managedSSHHosts,
  openManagedSSHHostTab,
  provisionManagedSSHHost,
  provisioningState,
  readSSHHosts,
  removeManagedSSHHost,
  sshDestinations,
  toggleSSHFavorite,
  type HostCatalog,
  type ManagedHostIcon,
  type ManagedSSHHost,
} from "../state/sshHosts";
import { showToast } from "../state/toasts";
import { settingsOpen } from "../state/ui";
import {
  Button,
  Card,
  color,
  Icon,
  IconButton,
  PopupSelect,
  Row,
  SearchField,
  Section,
  shadow,
  Switch,
  TextField,
  translucent,
} from "../ui";

const discovery = {
  missing: "No SSH config found. Enter a host or user@host[:port].",
  limited: "Showing only the first 1 MiB or 1,024 aliases.",
  unreadable: "Could not read SSH config. Enter a host or user@host[:port].",
  ok: "Only explicit Host entries in the main config are listed.",
  unsupported: "Managed SSH is unavailable on this platform.",
};

function ManagedStatusDot(props: {
  host: ManagedSSHHost;
  inflight?: "installing" | "checking";
  liveConnected: boolean;
}) {
  const dotColor = () => {
    if (props.inflight) return color("status-working");
    if (props.liveConnected) return color("status-done");
    if (props.host.status === "ready") return translucent(color("status-done"), 0.55);
    return translucent(color("fg-muted"), 0.45);
  };
  return (
    <View class="relative items-center justify-center w-5 h-5 shrink-0">
      <Icon name={props.host.icon} size={16} tone={props.liveConnected ? "foreground" : "fg-secondary"} />
      <View
        class="absolute right-0 bottom-0 w-[6px] h-[6px] rounded-full"
        style={{ backgroundColor: dotColor() }}
      />
    </View>
  );
}

/** Modal dialog to add a persistent Managed OMG Remote Host to the Left Sidebar
 * with optional immediate `omgd` runtime pre-installation. */
function AddManagedSSHHostDialog(props: {
  aliases: readonly string[];
  hasRuntime: boolean;
  serverReady: boolean;
  onClose: () => void;
}) {
  const destination = signal("");
  const label = signal("");
  const icon = signal<ManagedHostIcon>("cloud");
  const autoInstall = signal(props.hasRuntime && props.serverReady);
  const error = signal<string | null>(null);

  const suggestions = computed(() => {
    const existing = new Set(managedSSHHosts().map((h) => hostKey(h.host)));
    const needle = destination().trim().toLowerCase();
    return props.aliases
      .filter((a) => !existing.has(hostKey(a)) && (!needle || a.toLowerCase().includes(needle)))
      .slice(0, 6);
  });

  const submit = () => {
    const host = destination().trim();
    if (!host) {
      error.set("Enter an SSH alias or user@host[:port].");
      return;
    }
    if (!isSSHDestination(host)) {
      error.set("Enter one alias or user@host[:port] without spaces or SSH options.");
      return;
    }
    if (isManagedSSHHost(host)) {
      error.set("This host is already in Managed Remote Hosts.");
      return;
    }
    const added = addManagedSSHHost({
      host,
      label: label().trim(),
      icon: icon(),
    });
    if (!added) {
      error.set("Could not save this SSH host.");
      return;
    }
    const shouldInstall = untracked(autoInstall) && props.serverReady;
    props.onClose();
    if (shouldInstall) {
      void provisionManagedSSHHost(added.host, { install: true });
    } else {
      showToast({ kind: "success", title: `Added ${managedHostDisplayName(added)} to sidebar` }, 2400);
    }
  };

  return (
    <Dialog
      testID="ssh-add-host-dialog"
      open
      animation="fade"
      accessibilityLabel="Add Managed SSH Host"
      closeOnBackdropPress={false}
      onOpenChange={(e) => {
        if (!e.open) props.onClose();
      }}
      backdropClass="bg-scrim"
      class="m-auto w-[480px] max-w-full rounded-[16px] border border-chrome-border bg-settings-detail overflow-hidden"
      style={{ boxShadow: shadow.panel }}
    >
      <View class="h-16 flex-row items-center gap-3 px-4 border-b border-separator">
        <Icon name="cloud" size={26} tone="foreground" />
        <View class="flex-1 gap-0.5">
          <Text role="header" class="text-[17px] font-bold text-foreground">
            Add Managed SSH Host
          </Text>
          <Text class="text-[13px] text-fg-secondary">
            Stays in the left sidebar with pre-installed omgd for Files, Git, and Quota.
          </Text>
        </View>
      </View>
      <View class="px-5 pt-4 pb-5 gap-2.5">
        <View class="rounded-(--radius-card) bg-card px-2.5">
          <Row
            first
            label="Destination"
            control={
              <TextField
                testID="ssh-add-host-input"
                label="Destination"
                width={260}
                selectTextOnFocus
                placeholder="cloud or user@host:22"
                value={destination()}
                onChange={(v) => {
                  destination.set(v);
                  error.set(null);
                }}
                onSubmit={submit}
              />
            }
          />
          <Row
            label="Sidebar Name"
            control={
              <TextField
                testID="ssh-add-host-label"
                label="Sidebar Name"
                width={260}
                selectTextOnFocus
                placeholder="Optional display name"
                value={label()}
                onChange={(v) => label.set(v)}
                onSubmit={submit}
              />
            }
          />
          <Row
            label="Icon"
            control={
              <PopupSelect
                testID="ssh-add-host-icon"
                label="Icon"
                value={icon()}
                options={MANAGED_HOST_ICONS}
                onChange={(v) => icon.set(v)}
              />
            }
          />
          <Row
            label="Pre-install omgd"
            description="Deploy the bundled session runtime over SSH right after adding."
            control={
              <Switch
                testID="ssh-add-host-auto-install"
                label="Pre-install omgd"
                checked={autoInstall()}
                onChange={(v) => autoInstall.set(v)}
              />
            }
          />
        </View>
        {suggestions().length > 0 ? (
          <View class="px-1 gap-1.5">
            <Text class="px-1.5 text-[11px] font-medium text-fg-muted">From ~/.ssh/config</Text>
            <View class="flex-row flex-wrap gap-1.5 px-1">
              {suggestions().map((alias) => (
                <Button
                  testID={`ssh-add-host-pick-${alias}`}
                  label={alias}
                  variant="tinted"
                  size="sm"
                  onPress={() => {
                    destination.set(alias);
                    error.set(null);
                  }}
                />
              ))}
            </View>
          </View>
        ) : null}
        {error() ? (
          <Text testID="ssh-add-host-error" class="px-2.5 text-[12px] text-status-error">
            {error()}
          </Text>
        ) : null}
        <Text class="px-2.5 text-[11px] text-fg-muted">
          Only added hosts run omgd. Plain ssh commands inside local terminals stay untouched.
        </Text>
      </View>
      <View class="h-[62px] flex-row items-center gap-2.5 px-4 border-t border-separator">
        <View class="flex-1" />
        <Button testID="ssh-add-host-cancel" label="Cancel" variant="tinted" size="lg" onPress={props.onClose} />
        <Button testID="ssh-add-host-save" label="Add Host" variant="primary" size="lg" onPress={submit} />
      </View>
    </Dialog>
  );
}

function RuntimeCheck(props: { target: PaneTarget; revision: string }) {
  const result = signal<{ target: PaneTarget; revision: string; text: string } | null>(null);
  const label = () => {
    const t = props.target;
    return t.location === "Local" ? "" : t.location.Ssh.host;
  };
  const message = () => {
    const r = result();
    return r?.target === props.target && r.revision === props.revision ? r.text : "";
  };
  async function check() {
    const { target, revision } = props;
    if (target.location === "Local" || focusedPaneTarget() !== target || !/^[a-f0-9]{1,128}$/i.test(revision)) return;
    result.set({ target, revision, text: "Checking…" });
    // Use only the already attached relay. Never open a new SSH connection
    // (even a config probe could run Match exec). No runtime is executed.
    try {
      const reply = await runPaneCommand(target, [
        "/bin/sh", "-c",
        'file="$HOME/.local/share/oh-my-ghostty/session-runtime/versions/$1/omgd"; test -f "$file" && test -x "$file"',
        "omg-check", revision,
      ], 5000);
      if (reply) result.set({ target, revision, text: reply.code === 0
        ? "Matching omgd installed" : "Matching omgd not found at the default path" });
    } catch {
      result.set({ target, revision, text: "Could not check this connection" });
    }
  }
  return (
    <Row label={label()} description={message() || "Check the active SSH host for this revision."}
      control={<Button testID="ssh-check" label="Check version" disabled={message() === "Checking…"} onPress={() => void check()} />} />
  );
}

export function SSHHostsSection() {
  const catalog = signal<HostCatalog | null>(null);
  const search = signal("");
  const connecting = signal(false);
  const error = signal("");
  const limit = signal(8);
  const addDialogOpen = signal(false);
  let request = 0;
  let mounted = true;
  cleanup(() => { mounted = false; ++request; });
  async function refresh() {
    const id = ++request;
    const next = await readSSHHosts();
    if (id === request) catalog.set(next);
  }
  void refresh();
  const query = () => search().trim();
  const rows = computed(() => sshDestinations(settings().sshFavorites, settings().sshRecent, catalog()?.aliases ?? [], query()));
  const manual = () => isSSHDestination(query()) && !rows().some((r) => hostKey(r.host) === hostKey(query()));
  const serverReady = () => catalog()?.status !== "unsupported" && status().state === "connected" && (status().server?.protocol ?? 0) >= 9;
  const available = () => serverReady() && currentSession() != null;

  async function connect(host: string) {
    const session = currentSession();
    if (!session || !available() || connecting() || !isSSHDestination(host)) return;
    connecting.set(true);
    error.set("");
    const opened = await newRemoteTab(session.id, host);
    if (!mounted) return;
    connecting.set(false);
    if (opened) settingsOpen.set(false);
    else error.set("Could not open this SSH tab. Check the server and omgd runtime.");
  }

  async function openManagedTab(host: string) {
    if (!serverReady() || connecting()) return;
    connecting.set(true);
    error.set("");
    const opened = await openManagedSSHHostTab(host);
    if (!mounted) return;
    connecting.set(false);
    if (opened) settingsOpen.set(false);
  }

  const controls = (host: string, favorite: boolean) => (
    <View class="flex-row items-center gap-2">
      <IconButton
        icon="pin"
        label={favorite ? "Remove from sidebar " + host : "Add to sidebar " + host}
        pressed={favorite}
        active={favorite}
        testID={"ssh-pin-" + host}
        onPress={() => toggleSSHFavorite(host)}
      />
      <Button testID={"ssh-connect-" + host} label="Connect" disabled={!available() || connecting()} onPress={() => void connect(host)} />
    </View>
  );
  const visibleRows = computed(() => rows().slice(0, limit()));
  const firstIsManual = () => manual();
  const hasEmptyRow = () => (query() && !manual() && !rows().length) || (!query() && !rows().length && !!catalog());

  return (
    <>
      <Section
        title="Managed Remote Hosts"
        subtitle="Added SSH hosts stay in the left sidebar with pre-installed omgd. Ad-hoc ssh commands remain unmanaged."
        trailing={
          <Button
            testID="ssh-add-host-btn"
            label="Add SSH Host…"
            onPress={() => addDialogOpen.set(true)}
          />
        }
      >
        <Card>
          {managedSSHHosts().length === 0 ? (
            <Row
              first
              testID="managed-ssh-empty"
              icon={<Icon name="cloud" size={16} tone="fg-muted" />}
              label="No managed SSH hosts yet"
              description="Add a host or pin an alias below to show it permanently in the left sidebar."
            />
          ) : (
            managedSSHHosts().map((host, i) => {
              const key = hostKey(host.host);
              const inflight = () => provisioningState()[key];
              const live = () => livePaneStateForHost(host.host, model().panes);
              const display = () => managedHostDisplayName(host);
              const desc = () => {
                const statusText = managedHostStatusSummary(host, inflight(), live());
                return host.label ? `${host.host} · ${statusText}` : statusText;
              };
              const installLabel = () =>
                inflight() === "installing"
                  ? "Installing…"
                  : host.status === "ready" || live() === "Ready"
                    ? "Update omgd"
                    : "Install omgd";
              return (
                <Row
                  first={i === 0}
                  testID={`managed-ssh-row-${host.host}`}
                  icon={
                    <ManagedStatusDot
                      host={host}
                      inflight={inflight()}
                      liveConnected={live() === "Ready"}
                    />
                  }
                  label={display()}
                  description={desc()}
                  control={
                    <View class="flex-row items-center gap-1.5">
                      <Button
                        testID={`managed-ssh-install-${host.host}`}
                        label={installLabel()}
                        disabled={!serverReady() || !!inflight()}
                        onPress={() => void provisionManagedSSHHost(host.host, { install: true })}
                      />
                      <Button
                        testID={`managed-ssh-new-tab-${host.host}`}
                        label="New Tab"
                        disabled={!serverReady() || connecting()}
                        onPress={() => void openManagedTab(host.host)}
                      />
                      <IconButton
                        testID={`managed-ssh-remove-${host.host}`}
                        icon="trash"
                        label={`Remove ${display()} from sidebar`}
                        onPress={() => {
                          removeManagedSSHHost(host.host);
                          showToast({ kind: "success", title: `Removed ${display()} from sidebar` }, 2400);
                        }}
                      />
                    </View>
                  }
                />
              );
            })
          )}
        </Card>
      </Section>

      <Section title="OMG SSH" subtitle={catalog() ? discovery[catalog()!.status] : "Reading SSH config…"}
        trailing={<IconButton icon="refresh" label="Reload SSH hosts" testID="ssh-refresh" onPress={() => void refresh()} />}
        footnote="Pinned hosts stay in the left sidebar. OpenSSH config is read-only. Connect only to hosts you trust.">
        <SearchField
          testID="ssh-search"
          label="SSH host"
          placeholder="Filter aliases or enter user@host[:port]"
          value={search()}
          onChange={(v) => { search.set(v); limit.set(8); error.set(""); }}
          onClear={() => { search.set(""); limit.set(8); error.set(""); }}
        />
        <Card>
          {firstIsManual() ? <Row first label={query()} description="New destination" control={controls(query(), false)} /> : null}
          {visibleRows().map((r, i) => (
            <Row first={!firstIsManual() && i === 0} testID={"ssh-row-" + r.host} label={r.host}
              description={r.favorite ? "Managed · In sidebar" : r.recent ? "Recent" : "SSH config"} control={controls(r.host, r.favorite)} />
          ))}
          {query() && !manual() && !rows().length ? <Row first testID="ssh-invalid" label="Enter one alias or user@host[:port] without options." /> : null}
          {!query() && !rows().length && catalog() ? <Row first testID="ssh-empty" label="No SSH hosts yet" /> : null}
          {rows().length > limit() ? (
            <View>
              <View class="h-px bg-separator" />
              <View class="py-2 items-center">
                <Button label="Show more" variant="link" onPress={() => limit.update((v) => v + 20)} />
              </View>
            </View>
          ) : null}
          {settings().sshRecent.length ? <Row first={!firstIsManual() && !visibleRows().length && !hasEmptyRow()} label="Recent connections"
            control={<Button testID="ssh-clear" label="Clear recent" variant="link" onPress={() => setSetting("sshRecent", [])} />} /> : null}
        </Card>
        {!available() || error() ? <Text testID="ssh-error" class="px-2.5 text-[12px] text-status-error">
          {error() || "Select a session on a compatible server to connect."}
        </Text> : null}
      </Section>

      <Section title="Session Runtime">
        <Card>
          <Row first label="App omgd" description={catalog()?.revision ?? (catalog() ? "Revision unavailable" : "Checking…")} />
          {catalog()?.revision && focusedPaneTarget() && focusedPaneTarget()!.location !== "Local"
            ? <RuntimeCheck target={focusedPaneTarget()!} revision={catalog()!.revision!} /> : null}
        </Card>
      </Section>

      {addDialogOpen() ? (
        <AddManagedSSHHostDialog
          aliases={catalog()?.aliases ?? []}
          hasRuntime={!!catalog()?.revision}
          serverReady={serverReady()}
          onClose={() => addDialogOpen.set(false)}
        />
      ) : null}
    </>
  );
}
