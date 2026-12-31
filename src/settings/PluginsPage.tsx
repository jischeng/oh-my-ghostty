// Settings ▸ Plugins: the Rex plugins installed, each with a switch and a
// page for its options and shortcuts, and the ones to install with a press.
// Nothing here needs a terminal or init.lua (which still works, as in Rex).

import { cleanup, computed, effect, openUrl, signal, untracked, View } from "nsh";
import { toggleBuiltIn } from "../extensions/builtins";
import { activeExtensions, isExtensionEnabled } from "../extensions/registry";
import { agentsBusy, agentsInstalled, agentsPartial, setAgentIntegration } from "../state/agents";
import { pluginCommands } from "../state/commands";
import { catalog, catalogPlugin, loadRegistry, type CatalogPlugin, type PluginField } from "../state/plugin-catalog";
import {
  checkPlugins,
  installedPlugin,
  installPlugin,
  needsSetup,
  pluginActions,
  pluginBusy,
  pluginName,
  pluginSecrets,
  pluginState,
  pluginUpdates,
  removePlugin,
  savePluginSetup,
  setPluginEnabled,
  updatePlugin,
  type InstalledPlugin,
} from "../state/plugins";
import { recordingShortcut } from "../state/ui";
import { t } from "../state/i18n";
import { showToast } from "../state/toasts";
import { Button, Card, Icon, IconButton, Row, Section, Switch, TextField } from "../ui";
import { goTo } from "./SettingsWindow";
import { CommandRow } from "./ShortcutsPage";

function busyLabel(kind: "installing" | "updating" | "removing"): string {
  return t(`settings.plugins.${kind === "removing" ? "uninstalling" : kind}`);
}

/** What an installed plugin's row says under its name: what needs
 * attention first. */
function statusOf(p: InstalledPlugin): string {
  if (p.error) return t("settings.plugins.couldNotLoadError", { error: p.error });
  if (p.enabled && needsSetup(p)) return t("settings.plugins.needsSetup");
  return catalogPlugin(p.id)?.description ?? t("settings.plugins.inPluginsFolder");
}

/** Update, when there is one, and the switch. */
function PluginControls(props: { plugin: InstalledPlugin }) {
  const id = () => props.plugin.id;
  return (
    <View class="flex-row items-center gap-2.5">
      {pluginUpdates()[id()] || pluginBusy()[id()] === "updating" ? (
        <Button testID={`plugin-update-${id()}`} label={pluginBusy()[id()] ? busyLabel(pluginBusy()[id()]) : t("common.update")} disabled={!!pluginBusy()[id()]} onPress={() => void updatePlugin(props.plugin)} />
      ) : null}
      <Switch label={`Use ${pluginName(id())}`} checked={props.plugin.enabled} disabled={props.plugin.byInit} onChange={(v) => void setPluginEnabled(id(), v)} />
    </View>
  );
}

export function PluginsPage() {
  const installed = () => pluginState()?.plugins ?? [];
  const listed = () => catalog().filter((c) => !installed().some((p) => p.id === c.id));
  const available = () => listed().filter((c) => c.supported);
  const unsupported = () => listed().filter((c) => !c.supported);
  void loadRegistry();
  const ids = computed(() => installed().map((p) => `${p.id}@${p.commit}`).join());
  effect(() => {
    ids();
    untracked(() => void checkPlugins());
  });
  const install = async (p: CatalogPlugin) => {
    if (!(await installPlugin(p))) return;
    // Straight to what it needs, unless the person has gone elsewhere.
    if (p.fields.length) goTo(`plugin:${p.id}`);
    else showToast({ kind: "success", title: t("settings.plugins.installedToast", { name: p.name }), body: t("settings.plugins.installedToastBody") }, 4000);
  };
  return (
    <View testID="page-plugins">
      <Section title={t("settings.plugins.builtIn")}>
        <Card>
          {activeExtensions().map((ext, i) => {
            const hasPrefs = () => !!ext.preferences && isExtensionEnabled(ext);
            return (
              <Row
                first={i === 0}
                testID={hasPrefs() ? `${ext.id}-settings` : undefined}
                label={ext.title}
                description={ext.description}
                onPress={hasPrefs() ? () => goTo(ext.id) : undefined}
                control={
                  <View class="flex-row items-center gap-2.5">
                    <Switch testID={`${ext.id}-enabled`} label={ext.title} checked={isExtensionEnabled(ext)}
                      onChange={on => toggleBuiltIn(ext, on)} />
                    <View class="w-3 items-center">
                      {hasPrefs() ? <Icon name="chevronRight" size={10} tone="fg-placeholder" /> : null}
                    </View>
                  </View>
                }
              />
            );
          })}
        </Card>
      </Section>
      <Section title={t("settings.plugins.codingAgents")} footnote={t("settings.plugins.codingAgentsFootnote")}>
        <Card>
          <Row
            testID="agent-integration"
            first
            label={t("settings.plugins.agentIntegration")}
            description={agentsPartial()
              ? t("settings.plugins.agentIntegrationPartial")
              : t("settings.plugins.agentIntegrationDesc")}
            control={<Switch testID="agent-integration-toggle" label={t("settings.plugins.agentIntegration")}
              checked={agentsInstalled()} disabled={agentsBusy()} onChange={(v) => setAgentIntegration(v)} />}
          />
        </Card>
      </Section>
      {installed().length ? (
        <Section title={t("settings.plugins.installed")}>
          <Card>
            {installed().map((p, i) => (
              <Row
                testID={`plugin-${p.id}`}
                first={i === 0}
                label={pluginName(p.id)}
                description={statusOf(p)}
                onPress={() => goTo(`plugin:${p.id}`)}
                control={
                  <View class="flex-row items-center gap-2.5">
                    <PluginControls plugin={p} />
                    <Icon name="chevronRight" size={10} tone="fg-placeholder" />
                  </View>
                }
              />
            ))}
          </Card>
        </Section>
      ) : null}
      {available().length ? (
        <Section title={t("settings.plugins.available")} footnote={t("settings.plugins.availableFootnote")}>
          <Card>
            {available().map((p, i) => (
              <Row
                testID={`plugin-available-${p.id}`}
                first={i === 0}
                label={p.name}
                description={p.description}
                control={
                  <View class="flex-row items-center gap-1.5">
                    <IconButton icon="externalLink" label={`${p.name} on GitHub`} onPress={() => openUrl(p.url)} />
                    <Button testID={`plugin-install-${p.id}`} label={pluginBusy()[p.id] ? busyLabel(pluginBusy()[p.id]) : t("common.install")} disabled={!!pluginBusy()[p.id]} onPress={() => void install(p)} />
                  </View>
                }
              />
            ))}
          </Card>
        </Section>
      ) : null}
      {unsupported().length ? (
        <Section title={t("settings.plugins.notOnOmgYet")} footnote={t("settings.plugins.notOnOmgFootnote")}>
          <Card>
            {unsupported().map((p, i) => (
              <Row
                testID={`plugin-unsupported-${p.id}`}
                first={i === 0}
                disabled
                label={p.name}
                description={p.reason}
                control={
                  <View class="flex-row items-center gap-1.5">
                    <IconButton icon="externalLink" label={`${p.name} on GitHub`} onPress={() => openUrl(p.url)} />
                    <Button testID={`plugin-install-${p.id}`} label={t("common.install")} disabled />
                  </View>
                }
              />
            ))}
          </Card>
        </Section>
      ) : null}
      {!installed().length && !listed().length ? (
        <Card>
          <Row first label={t("settings.plugins.noPlugins")} description={t("settings.plugins.noPluginsDesc")} />
        </Card>
      ) : null}
      {(pluginState()?.errors ?? []).length ? (
        <Section title={t("settings.plugins.errors")}>
          <Card>
            {(pluginState()?.errors ?? []).map((e, i) => (
              <Row first={i === 0} label={t("settings.plugins.couldNotLoad")} description={e} />
            ))}
          </Card>
        </Section>
      ) : null}
    </View>
  );
}

/** The plugin's options as a form, saved together: each save loads the
 * plugin again. */
function SetupForm(props: { plugin: InstalledPlugin; fields: readonly PluginField[] }) {
  const saved = (f: PluginField) => (f.kind === "switch" ? (props.plugin.options[f.key] ?? f.default ?? false) : f.kind === "secret" ? "" : String(props.plugin.options[f.key] ?? ""));
  // Only what the person changed, so a reload never overwrites typing.
  const draft = signal<Record<string, string | boolean>>({});
  const saving = signal(false);
  const value = (f: PluginField) => draft()[f.key] ?? saved(f);
  const set = (f: PluginField, v: string | boolean) => draft.update((d) => ({ ...d, [f.key]: v }));
  const dirty = () => props.fields.some((f) => value(f) !== saved(f));
  const save = async () => {
    if (!dirty() || saving()) return;
    saving.set(true);
    const options = { ...props.plugin.options };
    const secrets: Record<string, string> = {};
    for (const f of props.fields) {
      const v = value(f);
      if (f.kind === "switch") options[f.key] = v;
      else {
        const text = String(v).trim();
        if (f.kind === "secret") {
          if (text) secrets[f.key] = text;
        } else if (text) options[f.key] = text;
        else delete options[f.key];
      }
    }
    if (await savePluginSetup(props.plugin.id, options, secrets)) {
      draft.set({});
      showToast({ kind: "success", title: t("settings.plugins.settingsSaved") }, 2500);
    }
    saving.set(false);
  };
  return (
    <Section title={t("settings.plugins.setup")}>
      <Card>
        {props.fields.map((f, i) => (
          <Row
            first={i === 0}
            label={f.label}
            description={f.description}
            control={
              f.kind === "switch" ? (
                <Switch label={f.label} checked={!!value(f)} onChange={(v) => set(f, v)} />
              ) : (
                <View class="flex-row items-center gap-1.5">
                  {f.url ? <Button variant="link" label={t("settings.plugins.createEllipsis")} tooltip={f.label} onPress={() => openUrl(f.url!)} /> : null}
                  <TextField
                    testID={`plugin-field-${f.key}`}
                    label={f.label}
                    width={230}
                    masked={f.kind === "secret"}
                    value={String(value(f))}
                    placeholder={f.kind === "secret" ? (pluginSecrets()[f.key] ? t("settings.plugins.savedPlaceholder") : t("settings.plugins.pasteHere")) : f.placeholder}
                    onChange={(v) => set(f, v)}
                    onSubmit={() => void save()}
                  />
                </View>
              )
            }
          />
        ))}
      </Card>
      <View class="flex-row justify-end">
        <Button testID="plugin-save" variant="primary" label={saving() ? t("common.saving") : t("common.save")} disabled={!dirty() || saving()} onPress={() => void save()} />
      </View>
    </Section>
  );
}

/** One plugin's page: its switch, options, actions with their shortcuts,
 * and Uninstall. */
export function PluginPage(props: { id: string }) {
  cleanup(() => recordingShortcut.set(null));
  const actions = () => {
    const names = new Set(pluginActions().filter((a) => a.plugin === props.id).map((a) => `plugin.${a.name}`));
    return pluginCommands().filter((c) => names.has(c.id));
  };
  const fields = () => catalogPlugin(props.id)?.fields ?? [];
  const uninstall = async () => {
    const name = pluginName(props.id);
    if (!(await removePlugin(props.id))) return;
    goTo("plugins");
    showToast({ kind: "success", title: t("settings.plugins.uninstalledToast", { name }) }, 2500);
  };
  const plugin = () => installedPlugin(props.id);
  return (
    <View testID="page-plugin">
      {plugin() ? (
        <>
          <Section footnote={plugin()!.byInit ? t("settings.plugins.initLuaFootnote") : undefined}>
            <Card>
              <Row first label={pluginName(props.id)} description={statusOf(plugin()!)} control={<PluginControls plugin={plugin()!} />} />
              {plugin()!.repository ? (
                <Row label={t("settings.plugins.source")} description={`github.com/${plugin()!.repository}`} control={<Button label={t("common.open")} icon="externalLink" onPress={() => openUrl(`https://github.com/${plugin()!.repository}`)} />} />
              ) : null}
            </Card>
          </Section>
          {fields().length && !plugin()!.byInit ? <SetupForm plugin={plugin()!} fields={fields()} /> : null}
          {actions().length ? (
            <Section title={t("settings.plugins.actions")} footnote={t("settings.plugins.actionsFootnote")}>
              <Card>
                {actions().map((c, i) => (
                  <CommandRow c={c} first={i === 0} recording={recordingShortcut() === c.id} onRecord={() => recordingShortcut.set(c.id)} onStop={() => recordingShortcut.set(null)} />
                ))}
              </Card>
            </Section>
          ) : null}
          {plugin()!.repository ? (
            <View class="flex-row">
              <Button testID="plugin-uninstall" variant="destructive" label={pluginBusy()[props.id] === "removing" ? busyLabel("removing") : t("common.uninstall")} disabled={!!pluginBusy()[props.id]} onPress={() => void uninstall()} />
            </View>
          ) : null}
        </>
      ) : null}
    </View>
  );
}
