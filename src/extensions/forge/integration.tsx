import { batch, cleanup, computed, platform, signal, Text, untracked, View } from "nsh";
import type { ExtensionDescriptor } from "../registry";
import { toggleInspector } from "../../inspector/state";
import { runPaneCommand } from "../../nex/actions";
import { focusedPaneId, focusedPaneTarget, paneInfo } from "../../nex/client";
import { t } from "../../state/i18n";
import { settings, setSetting } from "../../state/settings";
import { Button, Card, InspectorNote, Row, Section, TextField } from "../../ui";
import { forgeCache, targetScope } from "./cache";
import { cliQuery, configuredHosts, discover, readPatch, type Run } from "./cli";
import { github } from "./github";
import { gitlab } from "./gitlab";
import { ForgeInspector } from "./ForgeInspector";
import type { Source } from "./inbox";

const refresh = signal<(() => void) | null>(null);

function Panel() {
  // Depend only on these settings. Resizing the inspector, changing language
  // or toggling another preference must not trigger a new network request.
  const gh = computed(() => settings().forgeGithubHosts);
  const glab = computed(() => settings().forgeGitlabHosts);
  const visible = computed(() => settings().inspectorVisible && settings().inspectorTab === "forge" && settings().forgeEnabled);
  const sources = computed(() => {
    const target = focusedPaneTarget();
    if (!target || !visible()) return [];
    const hosts = configuredHosts(gh(), glab()) ?? new Map();
    const run: Run = (argv, timeout) => runPaneCommand(target, argv, timeout);
    const posix = target.location !== "Local" || platform.os !== "windows";
    const query = cliQuery(run, posix);
    const source: Source = {
      current: () => visible() && focusedPaneTarget() === target,
      discover: () => discover(run, hosts, posix),
      patch: (repo, item) => readPatch(run, posix, repo, item),
      provider: repo => repo.provider === "github" ? github(repo, query) : gitlab(repo, query),
      caching: {
        cache: forgeCache,
        scope: targetScope(target.location),
        cwd: target.cwd,
        hostsKey: gh() + "\0" + glab(),
      },
    };
    return [{ target, source }];
  });
  const unmanaged = () => paneInfo(focusedPaneId())?.context.location === "Unknown";
  return (
    <View class="flex-1 min-h-0" testID="forge-inspector">
      <Each of={sources()}>{entry => {
        const { target, source } = untracked(entry);
        return <ForgeInspector target={target} source={source} register={fn => {
          refresh.set(fn);
          cleanup(() => { if (untracked(refresh) === fn) refresh.set(null); });
        }} />;
      }}</Each>
      {visible() && !focusedPaneTarget() ? (
        <InspectorNote testID="forge-unavailable" icon="server" title={t("ext.forge.title")}
          text={unmanaged() ? t("ext.forge.unmanaged") : t("ext.forge.error.unavailable")} />
      ) : null}
    </View>
  );
}

function Preferences() {
  const gh = signal(untracked(settings).forgeGithubHosts);
  const glab = signal(untracked(settings).forgeGitlabHosts);
  const valid = computed(() => configuredHosts(gh(), glab()) !== null);
  const dirty = () => settings().forgeGithubHosts !== gh() || settings().forgeGitlabHosts !== glab();
  function save() {
    if (!valid()) return;
    batch(() => {
      setSetting("forgeGithubHosts", gh());
      setSetting("forgeGitlabHosts", glab());
    });
  }
  return (
    <Section title={t("ext.forge.hosts")} footnote={t("ext.forge.hostHint")}>
      <Card>
        <Row first label="GitHub Enterprise" control={<TextField testID="forge-github-hosts" label="GitHub Enterprise"
          placeholder="github.example.com" mono width={260} value={gh()} onChange={gh.set} onSubmit={save} />} />
        <Row label="GitLab" control={<TextField testID="forge-gitlab-hosts" label="GitLab"
          placeholder="gitlab.example.com" mono width={260} value={glab()} onChange={glab.set} onSubmit={save} />} />
      </Card>
      <View class="flex-row gap-2 items-center px-2">
        <View class="flex-1">{!valid() ? <Text class="text-[12px] text-destructive">{t("ext.forge.invalidHost")}</Text> : null}</View>
        <Button testID="forge-save" label={t("common.save")} variant="primary" disabled={!valid() || !dirty()} onPress={save} />
      </View>
    </Section>
  );
}

export const forge: ExtensionDescriptor = {
  id: "forge", setting: "forgeEnabled",
  get title() { return t("ext.forge.title"); },
  get description() { return t("ext.forge.description"); },
  keywords: "github gitlab pull merge requests issues gh glab 议题 合并请求",
  inspector: { get label() { return t("ext.forge.title"); }, icon: "gitPullRequest", command: "view.toggleForge", render: () => <Panel /> },
  preferences: Preferences,
  commands: [
    { id: "view.toggleForge", get title() { return t("ext.forge.toggle"); }, group: "View", palette: true,
      keywords: "issues github gitlab pull merge requests pr mr 议题 合并请求", run: () => toggleInspector("forge") },
    { id: "forge.refresh", get title() { return t("ext.forge.refresh"); }, group: "View", palette: true,
      keywords: "refresh issues pr mr github gitlab", enabled: () => !!refresh(), run: () => refresh()?.() },
  ],
};
