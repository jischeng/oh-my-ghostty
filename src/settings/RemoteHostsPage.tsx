// Settings ▸ Remote Hosts: the server addresses configured for Nex. Each
// row can be configured or revoked; revoking removes the server after a
// confirmation.

import { signal, Text, untracked, View } from "nsh";
import { Dialog } from "nsh/base";
import { showToast } from "../state/toasts";
import {
  REMOTE_HOST_ICONS,
  remoteHostProblem,
  remoteHostProblemText,
  revokeRemoteHost,
  saveRemoteHost,
  type RemoteHost,
  type RemoteHostDraft,
  type RemoteHostIcon,
} from "../state/remoteHosts";
import { SSHHostsSection } from "./SSHHostsSection";
import { settings } from "../state/settings";
import { t } from "../state/i18n";
import { Button, Card, Icon, PopupSelect, Row, Section, shadow, TextField, type IconName } from "../ui";

const HOST_GLYPH: Record<RemoteHostIcon, IconName> = {
  globe: "globe",
  server: "server",
  cloud: "cloud",
  macbook: "laptop",
  macmini: "monitor",
  macstudio: "monitor",
  desktop: "monitor",
};

/** The Add / Configure sheet: URL, name and icon, saved or cancelled. */
function HostDialog(props: { editing: RemoteHost | null; onClose: () => void }) {
  const draft = signal<RemoteHostDraft>({
    name: props.editing?.name ?? "",
    url: props.editing?.url ?? "",
    icon: props.editing?.icon ?? "globe",
  });
  const error = signal<string | null>(null);
  const set = (patch: Partial<RemoteHostDraft>) => {
    draft.update((d) => ({ ...d, ...patch }));
    error.set(null);
  };
  const submit = () => {
    const hosts = untracked(() => settings().remoteHosts);
    const problem = remoteHostProblem(draft(), hosts, props.editing?.id);
    if (problem) {
      error.set(remoteHostProblemText(problem));
      return;
    }
    saveRemoteHost(draft(), hosts, props.editing?.id);
    props.onClose();
  };
  return (
    <Dialog
      testID="remote-host-dialog"
      open
      animation="fade"
      accessibilityLabel={props.editing ? t("settings.remote.configureRemoteHost") : t("settings.remote.addRemoteHostTitle")}
      closeOnBackdropPress={false}
      onOpenChange={(e) => {
        if (!e.open) props.onClose();
      }}
      backdropClass="bg-scrim"
      class="m-auto w-[480px] max-w-full rounded-[16px] border border-chrome-border bg-settings-detail overflow-hidden"
      style={{ boxShadow: shadow.panel }}
    >
      <View class="h-16 flex-row items-center gap-3 px-4 border-b border-separator">
        <Icon name="globe" size={28} tone="foreground" />
        <View class="flex-1 gap-0.5">
          <Text role="header" class="text-[17px] font-bold text-foreground">
            {props.editing ? t("settings.remote.configureRemoteHost") : t("settings.remote.addRemoteHostTitle")}
          </Text>
          <Text class="text-[13px] text-fg-secondary">{t("settings.remote.connectsAndSaves")}</Text>
        </View>
      </View>
      <View class="px-5 pt-4 pb-5 gap-2">
        <Text role="header" class="px-2.5 text-[13px] font-bold text-foreground">
          {t("settings.remote.hostDetails")}
        </Text>
        <View class="rounded-(--radius-card) bg-card px-2.5">
          <Row
            first
            label={t("settings.remote.url")}
            control={
              <TextField
                testID="remote-host-url"
                label={t("settings.remote.url")}
                width={270}
                selectTextOnFocus
                placeholder="https://machine.tailnet.ts.net"
                value={draft().url}
                onChange={(v) => set({ url: v })}
                onSubmit={submit}
              />
            }
          />
          <Row
            label={t("settings.remote.name")}
            control={
              <TextField
                testID="remote-host-name"
                label={t("settings.remote.name")}
                width={270}
                selectTextOnFocus
                placeholder={t("settings.remote.hostNamePlaceholder")}
                value={draft().name}
                onChange={(v) => set({ name: v })}
                onSubmit={submit}
              />
            }
          />
          <Row
            label={t("settings.remote.icon")}
            control={
              <PopupSelect
                testID="remote-host-icon"
                label={t("settings.remote.icon")}
                value={draft().icon}
                options={REMOTE_HOST_ICONS}
                onChange={(v) => set({ icon: v })}
              />
            }
          />
        </View>
        {error() ? (
          <Text testID="remote-host-error" class="px-2.5 text-[12px] text-status-error">
            {error()}
          </Text>
        ) : null}
        <Text class="px-2.5 text-[11px] text-fg-muted">
          {t("settings.remote.noTransportAuth")}
        </Text>
      </View>
      <View class="h-[62px] flex-row items-center gap-2.5 px-4 border-t border-separator">
        <View class="flex-1" />
        <Button testID="remote-host-cancel" label={t("common.cancel")} variant="tinted" size="lg" onPress={props.onClose} />
        <Button testID="remote-host-save" label={props.editing ? t("common.save") : t("common.add")} variant="primary" size="lg" onPress={submit} />
      </View>
    </Dialog>
  );
}

/** Confirms a revoke before removing the server from settings. */
function RevokeDialog(props: { host: RemoteHost; onClose: () => void }) {
  const revoke = () => {
    const host = props.host;
    showToast({ kind: "success", title: t("settings.remote.revokedToast", { name: host.name }) }, 2500);
    props.onClose();
    revokeRemoteHost(host.id, untracked(() => settings().remoteHosts));
  };
  return (
    <Dialog
      testID="remote-host-revoke-dialog"
      open
      animation="fade"
      accessibilityLabel={t("settings.remote.revokeTitle", { name: props.host.name })}
      closeOnBackdropPress={false}
      onOpenChange={(e) => {
        if (!e.open) props.onClose();
      }}
      backdropClass="bg-scrim"
      class="m-auto w-[380px] max-w-full rounded-[16px] border border-chrome-border bg-settings-detail overflow-hidden"
      style={{ boxShadow: shadow.panel }}
    >
      <View class="p-4 gap-3">
        <View class="flex-row items-center gap-2.5">
          <Icon name="trash" size={18} tone="status-error" />
          <Text role="header" class="flex-1 text-[14px] font-semibold text-foreground">
            {t("settings.remote.revokeTitle", { name: props.host.name })}
          </Text>
        </View>
        <Text class="text-[12.5px] leading-[18px] text-fg-secondary">
          {t("settings.remote.revokeDesc")}
        </Text>
        <View class="flex-row justify-end gap-2 pt-1">
          <Button testID="remote-host-revoke-cancel" label={t("common.cancel")} variant="quiet" size="dialog" onPress={props.onClose} />
          <Button testID="remote-host-revoke-confirm" label={t("common.revoke")} variant="danger" size="dialog" onPress={revoke} />
        </View>
      </View>
    </Dialog>
  );
}

export function RemoteHostsPage() {
  const editorOpen = signal(false);
  const editingId = signal<string | null>(null);
  const revokeId = signal<string | null>(null);
  const hosts = () => settings().remoteHosts;
  const editing = () => {
    const id = editingId();
    return id ? (hosts().find((h) => h.id === id) ?? null) : null;
  };
  const revoking = () => {
    const id = revokeId();
    return id ? (hosts().find((h) => h.id === id) ?? null) : null;
  };
  const openAdd = () => {
    editingId.set(null);
    editorOpen.set(true);
  };
  const openEdit = (id: string) => {
    editingId.set(id);
    editorOpen.set(true);
  };
  const closeEditor = () => {
    editorOpen.set(false);
    editingId.set(null);
  };
  return (
    <View testID="page-remote-hosts">
      <SSHHostsSection />
      {hosts().length === 0 ? (
        <Section
          title={t("settings.remote.httpTitle")}
          subtitle={t("settings.remote.httpSubtitle")}
          trailing={<Button testID="remote-host-add" label={t("settings.remote.addRemoteHost")} onPress={openAdd} />}
        >
          <View testID="remote-hosts-empty">
            <Card>
              <View class="items-center gap-1.5 px-4 py-6">
                <Icon name="globe" size={24} tone="fg-placeholder" />
                <Text role="header" class="text-[14px] font-semibold text-foreground">
                  {t("settings.remote.noHttpServers")}
                </Text>
                <Text class="text-center text-[12px] text-fg-secondary">
                  {t("settings.remote.noHttpServersDesc")}
                </Text>
              </View>
            </Card>
          </View>
        </Section>
      ) : (
        <Section
          title={t("settings.remote.httpTitle")}
          subtitle={t("settings.remote.httpSubtitle")}
          trailing={<Button testID="remote-host-add" label={t("settings.remote.addRemoteHost")} onPress={openAdd} />}
          footnote={t("settings.remote.changesSavedLocally")}
        >
          <Card>
            {hosts().map((h, i) => (
              <Row
                testID={`remote-host-row-${i}`}
                first={i === 0}
                icon={<Icon name={HOST_GLYPH[h.icon] ?? "globe"} size={16} tone="fg-secondary" />}
                label={h.name}
                description={h.url}
                control={
                  <View class="flex-row items-center gap-2">
                    <Button testID={`remote-host-configure-${i}`} label={t("common.configure")} onPress={() => openEdit(h.id)} />
                    <Button testID={`remote-host-revoke-${i}`} label={t("common.revoke")} variant="destructive" onPress={() => revokeId.set(h.id)} />
                  </View>
                }
              />
            ))}
          </Card>
        </Section>
      )}
      {editorOpen() ? <HostDialog editing={editing()} onClose={closeEditor} /> : null}
      {revoking() ? <RevokeDialog host={revoking()!} onClose={() => revokeId.set(null)} /> : null}
    </View>
  );
}
