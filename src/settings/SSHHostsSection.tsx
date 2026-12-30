import { cleanup, computed, Scroll, signal, Text, untracked, View } from "nsh";
import { Button as BaseButton, Dialog, Toggle, ToggleGroup } from "nsh/base";
import { runPaneCommand } from "../nex/actions";
import { focusedPaneTarget, model, status } from "../nex/client";
import type { PaneTarget } from "../nex/target";
import {
  addManagedSSHHost,
  hostCatalogEntries,
  hostKey,
  isManagedSSHHost,
  isSSHDestination,
  livePaneStateForHost,
  MANAGED_HOST_ICONS,
  managedHostDisplayName,
  managedHostRowSubtitle,
  managedHostStatusSummary,
  managedSSHHosts,
  openManagedSSHHostTab,
  provisionManagedSSHHost,
  provisioningState,
  readSSHHosts,
  removeManagedSSHHost,
  updateManagedSSHHost,
  type HostCatalog,
  type HostCatalogEntry,
  type ManagedHostIcon,
  type ManagedSSHHost,
} from "../state/sshHosts";
import { showToast } from "../state/toasts";
import { settingsOpen } from "../state/ui";
import {
  Button,
  Card,
  color,
  colorTransition,
  Icon,
  IconButton,
  Row,
  rowFill,
  Section,
  shadow,
  Switch,
  TextField,
  tooltip,
  translucent,
  Value,
} from "../ui";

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

/** Direct visual icon picker row: clickable 28×28 rounded icon buttons with
 * tooltips, tonal active fill, and keyboard arrow/Space/Enter selection. */
function ManagedHostIconPicker(props: {
  value: ManagedHostIcon;
  onChange: (icon: ManagedHostIcon) => void;
  testID: string;
}) {
  return (
    <ToggleGroup
      axis="horizontal"
      accessibilityLabel="Icon"
      testID={props.testID}
      class="flex-row items-center gap-1"
    >
      {MANAGED_HOST_ICONS.map((opt) => {
        const selected = () => opt.value === props.value;
        return (
          <Toggle
            testID={`${props.testID}-${opt.value}`}
            accessibilityLabel={opt.label}
            tooltip={tooltip(opt.label, "top")}
            pressed={selected()}
            onChange={() => props.onChange(opt.value)}
            class={`w-7 h-7 rounded-[8px] items-center justify-center focus-visible:outline-2 focus-visible:outline-ring ${
              selected() ? "" : "hover:bg-tab-hover active:bg-toolbar-pressed"
            }`}
            style={{
              ...colorTransition(),
              ...(selected()
                ? {
                    backgroundColor: translucent(color("primary"), 0.16),
                    boxShadow: `inset 0 0 0 1.5px ${translucent(color("ring"), 0.72)}`,
                  }
                : {}),
            }}
          >
            <Icon name={opt.value} size={15} tone={selected() ? "primary" : "fg-secondary"} />
          </Toggle>
        );
      })}
    </ToggleGroup>
  );
}

function SSHConfigHostRow(props: {
  entry: HostCatalogEntry;
  selected: boolean;
  alreadyAdded: boolean;
  onPick: (alias: string) => void;
}) {
  const hint = () => [props.entry.hostName, props.entry.source].filter(Boolean).join(" · ");
  const accessibilityLabel = () => {
    const extra = [hint(), props.alreadyAdded ? "Added" : ""].filter(Boolean).join(", ");
    return extra ? `${props.entry.alias}, ${extra}` : props.entry.alias;
  };
  return (
    <BaseButton
      testID={`ssh-add-host-pick-${props.entry.alias}`}
      accessibilityLabel={accessibilityLabel()}
      disabled={props.alreadyAdded}
      selected={props.selected}
      onPress={() => props.onPick(props.entry.alias)}
      class={`h-7 px-2 flex-row items-center gap-2 rounded-[6px] focus-visible:outline-2 focus-visible:outline-ring ${
        props.alreadyAdded
          ? "opacity-50"
          : props.selected
            ? ""
            : "hover:bg-tab-hover active:bg-toolbar-pressed"
      }`}
      style={{
        ...colorTransition(),
        backgroundColor: props.selected ? rowFill(true) : undefined,
      }}
    >
      <Text
        class={`text-[12.5px] line-clamp-1 shrink-0 ${
          props.selected ? "font-semibold text-foreground" : "font-medium text-foreground"
        }`}
      >
        {props.entry.alias}
      </Text>
      <View class="flex-1 min-w-0 items-end">
        {hint() ? (
          <Text class="text-[11px] text-fg-muted line-clamp-1">{hint()}</Text>
        ) : null}
      </View>
      {props.alreadyAdded ? (
        <Text class="text-[10.5px] font-medium text-fg-muted shrink-0">Added</Text>
      ) : props.selected ? (
        <Icon name="check" size={12} tone="primary" />
      ) : null}
    </BaseButton>
  );
}

/** Modal dialog to add a persistent Managed OMG Remote Host to the Left Sidebar
 * with full live-filtered ~/.ssh/config discovery, direct visual icon picker,
 * and optional immediate `omgd` runtime pre-installation. */
function AddManagedSSHHostDialog(props: {
  catalog: HostCatalog | null;
  hasRuntime: boolean;
  serverReady: boolean;
  onRefresh: () => void;
  onClose: () => void;
}) {
  const destination = signal("");
  const filterQuery = signal("");
  const label = signal("");
  const icon = signal<ManagedHostIcon>("cloud");
  const autoInstall = signal(props.hasRuntime && props.serverReady);
  const error = signal<string | null>(null);

  const allEntries = computed(() => hostCatalogEntries(props.catalog));
  const existingKeys = computed(() => new Set(managedSSHHosts().map((h) => hostKey(h.host))));

  const filteredEntries = computed(() => {
    const entries = allEntries();
    const needle = filterQuery().trim().toLowerCase();
    if (!needle) return entries;
    return entries.filter(
      (entry) =>
        entry.alias.toLowerCase().includes(needle) ||
        (entry.hostName?.toLowerCase().includes(needle) ?? false) ||
        (entry.source?.toLowerCase().includes(needle) ?? false),
    );
  });

  const selectedKey = computed(() => {
    const raw = destination().trim();
    return raw ? hostKey(raw) : "";
  });

  const countCaption = () => {
    const total = allEntries().length;
    const shown = filteredEntries().length;
    const base = filterQuery().trim() ? `${shown} of ${total}` : `${total}`;
    return props.catalog?.status === "limited" ? `${base} (limit reached)` : base;
  };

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
        <Icon name={icon()} size={26} tone="foreground" />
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
                autoFocus
                selectTextOnFocus
                placeholder="Filter ~/.ssh/config or user@host:22"
                value={destination()}
                onChange={(v) => {
                  destination.set(v);
                  filterQuery.set(v);
                  error.set(null);
                }}
                onSubmit={submit}
              />
            }
          />
          {allEntries().length > 0 ? (
            <View>
              <View class="h-px bg-separator" />
              <View class="flex-row items-center justify-between pt-2 pb-1 px-0.5">
                <Text class="text-[11px] font-medium text-fg-muted">
                  From ~/.ssh/config · {countCaption()}
                </Text>
                <IconButton
                  testID="ssh-add-host-refresh"
                  icon="refresh"
                  size={12}
                  label="Reload ~/.ssh/config"
                  onPress={props.onRefresh}
                />
              </View>
              {filteredEntries().length > 0 ? (
                <Scroll
                  testID="ssh-add-host-list"
                  style={{ maxHeight: 152 }}
                  class="mb-2"
                  contentClass="gap-0.5"
                >
                  {filteredEntries().map((entry) => {
                    const key = hostKey(entry.alias);
                    const alreadyAdded = () => existingKeys().has(key);
                    const selected = () => !alreadyAdded() && selectedKey() === key;
                    return (
                      <SSHConfigHostRow
                        entry={entry}
                        selected={selected()}
                        alreadyAdded={alreadyAdded()}
                        onPick={(alias) => {
                          destination.set(alias);
                          error.set(null);
                        }}
                      />
                    );
                  })}
                </Scroll>
              ) : (
                <View testID="ssh-add-host-no-match" class="px-1.5 pb-2.5 pt-0.5">
                  <Text class="text-[11.5px] text-fg-muted">
                    {isSSHDestination(destination().trim())
                      ? `No ~/.ssh/config match — will add “${destination().trim()}” directly.`
                      : "No matching aliases in ~/.ssh/config."}
                  </Text>
                </View>
              )}
            </View>
          ) : props.catalog ? (
            <View>
              <View class="h-px bg-separator" />
              <View class="flex-row items-center justify-between py-2 px-0.5">
                <Text class="text-[11px] text-fg-muted">
                  {props.catalog.status === "unreadable"
                    ? "Could not read ~/.ssh/config. Enter any alias or user@host[:port]."
                    : "No hosts in ~/.ssh/config. Enter any alias or user@host[:port]."}
                </Text>
                <IconButton
                  testID="ssh-add-host-refresh"
                  icon="refresh"
                  size={12}
                  label="Reload ~/.ssh/config"
                  onPress={props.onRefresh}
                />
              </View>
            </View>
          ) : null}
        </View>

        <View class="rounded-(--radius-card) bg-card px-2.5">
          <Row
            first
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
              <ManagedHostIconPicker
                testID="ssh-add-host-icon"
                value={icon()}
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

/** Modal dialog to edit a Managed SSH Host's sidebar display name and icon. */
function EditManagedSSHHostDialog(props: {
  host: ManagedSSHHost;
  onClose: () => void;
}) {
  const label = signal(props.host.label);
  const icon = signal<ManagedHostIcon>(props.host.icon);

  const submit = () => {
    const updated = updateManagedSSHHost(props.host.host, {
      label: label().trim(),
      icon: icon(),
    });
    props.onClose();
    if (updated) {
      showToast({ kind: "success", title: `Updated ${managedHostDisplayName(updated)}` }, 2200);
    }
  };

  return (
    <Dialog
      testID="ssh-edit-host-dialog"
      open
      animation="fade"
      accessibilityLabel={`Edit ${managedHostDisplayName(props.host)}`}
      closeOnBackdropPress={false}
      onOpenChange={(e) => {
        if (!e.open) props.onClose();
      }}
      backdropClass="bg-scrim"
      class="m-auto w-[480px] max-w-full rounded-[16px] border border-chrome-border bg-settings-detail overflow-hidden"
      style={{ boxShadow: shadow.panel }}
    >
      <View class="h-16 flex-row items-center gap-3 px-4 border-b border-separator">
        <Icon name={icon()} size={26} tone="foreground" />
        <View class="flex-1 gap-0.5">
          <Text role="header" class="text-[17px] font-bold text-foreground">
            Edit Managed SSH Host
          </Text>
          <Text class="text-[13px] text-fg-secondary line-clamp-1">
            {props.host.host}
          </Text>
        </View>
      </View>
      <View class="px-5 pt-4 pb-5 gap-2.5">
        <View class="rounded-(--radius-card) bg-card px-2.5">
          <Row
            first
            label="Destination"
            control={<Value text={props.host.host} mono />}
          />
          <Row
            label="Sidebar Name"
            control={
              <TextField
                testID="ssh-edit-host-label"
                label="Sidebar Name"
                width={260}
                autoFocus
                selectTextOnFocus
                placeholder={props.host.host}
                value={label()}
                onChange={(v) => label.set(v)}
                onSubmit={submit}
              />
            }
          />
          <Row
            label="Icon"
            control={
              <ManagedHostIconPicker
                testID="ssh-edit-host-icon"
                value={icon()}
                onChange={(v) => icon.set(v)}
              />
            }
          />
        </View>
      </View>
      <View class="h-[62px] flex-row items-center gap-2.5 px-4 border-t border-separator">
        <View class="flex-1" />
        <Button testID="ssh-edit-host-cancel" label="Cancel" variant="tinted" size="lg" onPress={props.onClose} />
        <Button testID="ssh-edit-host-save" label="Save" variant="primary" size="lg" onPress={submit} />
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
  const connecting = signal(false);
  const addDialogOpen = signal(false);
  const editingHostKey = signal<string | null>(null);
  let request = 0;
  let mounted = true;
  cleanup(() => { mounted = false; ++request; });
  async function refresh() {
    const id = ++request;
    const next = await readSSHHosts();
    if (mounted && id === request) catalog.set(next);
  }
  void refresh();

  const serverReady = () =>
    catalog()?.status !== "unsupported" && status().state === "connected" && (status().server?.protocol ?? 0) >= 9;

  const editingHost = computed(() => {
    const key = editingHostKey();
    if (!key) return null;
    return managedSSHHosts().find((h) => hostKey(h.host) === key) ?? null;
  });

  async function openManagedTab(host: string) {
    if (!serverReady() || connecting()) return;
    connecting.set(true);
    const opened = await openManagedSSHHostTab(host);
    if (!mounted) return;
    connecting.set(false);
    if (opened) settingsOpen.set(false);
  }

  function openAddDialog() {
    void refresh();
    addDialogOpen.set(true);
  }

  return (
    <>
      <Section
        title="Managed Remote Hosts"
        subtitle="Added SSH hosts stay in the left sidebar with pre-installed omgd. Ad-hoc ssh commands remain unmanaged."
        trailing={
          <Button
            testID="ssh-add-host-btn"
            label="Add SSH Host…"
            variant="primary"
            onPress={openAddDialog}
          />
        }
        footnote="Only added hosts run omgd. OpenSSH config is read-only."
      >
        <Card>
          {managedSSHHosts().length === 0 ? (
            <Row
              first
              testID="managed-ssh-empty"
              icon={<Icon name="cloud" size={16} tone="fg-muted" />}
              label="No managed SSH hosts yet"
              description="Add a host from ~/.ssh/config or enter user@host[:port] to keep it in the left sidebar."
            />
          ) : (
            managedSSHHosts().map((host, i) => {
              const key = hostKey(host.host);
              const inflight = () => provisioningState()[key];
              const live = () => livePaneStateForHost(host.host, model().panes);
              const display = () => managedHostDisplayName(host);
              const desc = () =>
                managedHostRowSubtitle(host, managedHostStatusSummary(host, inflight(), live()));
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
                        testID={`managed-ssh-edit-${host.host}`}
                        icon="pencil"
                        label={`Edit ${display()}`}
                        onPress={() => editingHostKey.set(key)}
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

      <Section title="Session Runtime">
        <Card>
          <Row first label="App omgd" description={catalog()?.revision ?? (catalog() ? "Revision unavailable" : "Checking…")} />
          {catalog()?.revision && focusedPaneTarget() && focusedPaneTarget()!.location !== "Local"
            ? <RuntimeCheck target={focusedPaneTarget()!} revision={catalog()!.revision!} /> : null}
        </Card>
      </Section>

      {addDialogOpen() ? (
        <AddManagedSSHHostDialog
          catalog={catalog()}
          hasRuntime={!!catalog()?.revision}
          serverReady={serverReady()}
          onRefresh={() => void refresh()}
          onClose={() => addDialogOpen.set(false)}
        />
      ) : null}

      {editingHost() ? (
        <EditManagedSSHHostDialog
          host={editingHost()!}
          onClose={() => editingHostKey.set(null)}
        />
      ) : null}
    </>
  );
}
