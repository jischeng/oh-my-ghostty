// Settings ▸ General: where OMG's updates stand (Rex's update card: the
// app's mark with a status badge, a title, "Last checked … ago", and the
// one action that fits: Check Now, Install, Restart to Update), and how
// updates arrive.

import { cleanup, Image, openUrl, signal, Text, View } from "nsh";
import { APP_ICONS, appIconDef, supportsActivityIcon } from "../state/appIcon";
import { availableLanguages, languageDisplayName, resolveSystemLocale, setLanguage, t } from "../state/i18n";
import { setSetting, settings } from "../state/settings";
import {
  appVersion,
  checkForUpdates,
  installedVersion,
  installUpdate,
  lastCheckedLabel,
  updateState,
  type UpdateState,
} from "../state/updates";
import { AppMark, Button, Card, Icon, PopupSelect, ProgressBar, Row, Section, Switch, Tile, type AppMarkBadge } from "../ui";

function badgeOf(st: UpdateState): AppMarkBadge {
  switch (st.kind) {
    case "upToDate":
    case "idle":
      return "upToDate";
    case "available":
    case "ready":
      return "available";
    case "error":
      return "error";
    case "checking":
    case "downloading":
      return "busy";
    default:
      return null;
  }
}

function UpdateCard() {
  // "Last checked 3 minutes ago" moves on while the page is open.
  const now = signal(Date.now());
  const tick = setInterval(() => now.set(Date.now()), 30_000);
  cleanup(() => clearInterval(tick));

  const st = updateState;
  const title = () => {
    const s = st();
    switch (s.kind) {
      case "unavailable":
        return `OMG ${appVersion()}`;
      case "checking":
        return t("settings.general.checkingUpdates");
      case "available":
        return t("settings.general.updateAvailable", { version: s.update.version });
      case "downloading":
        return t("settings.general.downloadingUpdate", { version: s.update.version });
      case "ready":
        return t("settings.general.updateReady", { version: s.update.version });
      case "error":
        return t("settings.general.checkFailed");
      default:
        return t("settings.general.upToDate");
    }
  };
  const subtitle = () => {
    const s = st();
    switch (s.kind) {
      case "unavailable":
        return t("settings.general.devBuildSubtitle");
      case "available":
        return s.update.notes?.split("\n").find((l) => l.trim())?.replace(/^#+\s*/, "") ?? t("settings.general.youHaveVersion", { version: installedVersion() ?? appVersion() });
      case "ready":
        return s.onQuit ? t("settings.general.installsOnQuit") : t("settings.general.restartToInstall");
      case "error":
        return s.message;
      case "downloading":
        return s.progress != null ? `${Math.round(s.progress * 100)}%` : t("settings.general.starting");
      default:
        return lastCheckedLabel(now());
    }
  };
  const action = () => {
    const s = st();
    if (s.kind === "ready") return <Button testID="update-restart" variant="primary" label={t("settings.general.restartToUpdate")} onPress={() => void installUpdate()} />;
    if (s.kind === "available" && s.update.canInstall) return <Button testID="update-install" variant="primary" label={t("settings.general.installUpdate")} onPress={() => void installUpdate()} />;
    if (s.kind === "available") return <Button testID="update-download" variant="primary" label={t("settings.general.download")} onPress={() => void installUpdate()} />;
    if (s.kind === "downloading") return null;
    return (
      <Button
        testID="update-check"
        label={s.kind === "error" ? t("settings.general.tryAgain") : t("settings.general.checkNow")}
        disabled={s.kind === "checking" || s.kind === "unavailable"}
        onPress={() => void checkForUpdates()}
      />
    );
  };

  return (
    <View class="flex-row items-center gap-3 py-3" testID="update-card">
      <AppMark badge={badgeOf(st())} />
      <View class="flex-1 gap-0.5">
        <Text role="header" class="text-[13px] font-semibold text-foreground">
          {title()}
        </Text>
        <Text class="text-[11px] text-fg-muted line-clamp-2">{subtitle()}</Text>
        {st().kind === "downloading" ? (
          <ProgressBar class="mt-1 max-w-[220px]" value={Math.round(((st() as { progress: number | null }).progress ?? 0) * 100)} />
        ) : null}
      </View>
      {action()}
    </View>
  );
}

export function GeneralPage() {
  const s = settings;
  const languageOptions = () => {
    const sysName = languageDisplayName(resolveSystemLocale());
    return [
      { value: "auto", label: t("language.systemDefault", { name: sysName }) },
      ...availableLanguages().map((lang) => ({ value: lang.locale, label: lang.label })),
    ];
  };
  const currentLanguage = () => {
    const pref = s().language;
    if (!pref || pref === "auto") return "auto";
    return availableLanguages().some((lang) => lang.locale === pref) ? pref : "auto";
  };
  return (
    <View testID="page-general">
      <Section>
        <Card>
          <UpdateCard />
          {updateState().kind !== "unavailable" ? (
            <View>
              <Row
                label={t("settings.general.autoDownload")}
                description={t("settings.general.autoDownloadDesc")}
                control={
                  <Switch
                    testID="auto-download-updates"
                    label={t("settings.general.autoDownload")}
                    checked={s().autoDownloadUpdates}
                    onChange={(v) => setSetting("autoDownloadUpdates", v)}
                  />
                }
              />
              <Row
                label={t("settings.general.autoInstall")}
                description={t("settings.general.autoInstallDesc")}
                disabled={!s().autoDownloadUpdates}
                control={
                  <Switch
                    testID="auto-install-updates"
                    label={t("settings.general.autoInstall")}
                    checked={s().autoInstallUpdates}
                    disabled={!s().autoDownloadUpdates}
                    onChange={(v) => setSetting("autoInstallUpdates", v)}
                  />
                }
              />
            </View>
          ) : null}
        </Card>
      </Section>
      <Section title={t("language.sectionTitle")}>
        <Card>
          <Row
            first
            label={t("language.rowLabel")}
            description={t("language.rowDescription")}
            control={
              <PopupSelect
                testID="settings-language"
                label={t("language.rowLabel")}
                value={currentLanguage()}
                options={languageOptions()}
                onChange={(v) => setLanguage(v)}
              />
            }
          />
        </Card>
      </Section>
      <Section title={t("settings.general.appIcon")} footnote={supportsActivityIcon ? t("settings.general.appIconFootnote") : undefined}>
        <Card>
          <AppIconPicker />
          {supportsActivityIcon ? (
            <Row label={t("settings.general.activityAppIcon")}
              control={<Switch testID="activity-app-icon" label={t("settings.general.activityAppIcon")}
                checked={s().activityAppIcon} onChange={on => setSetting("activityAppIcon", on)} />} />
          ) : null}
        </Card>
      </Section>
      <Section title={t("settings.general.about")} footnote={t("settings.general.aboutFootnote")}>
        <Card>
          <LinkRow first label="GitHub" value="jischeng/oh-my-ghostty" url="https://github.com/jischeng/oh-my-ghostty" testID="about-github" />
          <LinkRow label="NSH" value="nsh.dev" url="https://nsh.dev" testID="about-nsh" />
          <LinkRow label={t("settings.general.upstream")} value="huacnlee/nex" url="https://github.com/huacnlee/nex" testID="about-upstream" />
        </Card>
      </Section>
    </View>
  );
}

/** The icons to pick from, in a grid: the chosen one ringed. */
function AppIconPicker() {
  return (
    <View class="flex-row flex-wrap gap-2 py-3 justify-center" role="radiogroup" testID="app-icon-picker">
      {APP_ICONS.map(def => (
        <Tile testID={`app-icon-${def.id}`} label={def.label} width={64} height={64}
          selected={appIconDef().id === def.id} onPress={() => setSetting("appIcon", def.id)}>
          <Image src={def.image} accessibilityLabel="OMG" style={{ width: 64, height: 64 }} />
        </Tile>
      ))}
    </View>
  );
}

/** A row that opens `url` in the browser: its label, then where it goes. */
function LinkRow(props: { label: string; value: string; url: string; first?: boolean; testID?: string }) {
  return (
    <Row
      testID={props.testID}
      first={props.first}
      label={props.label}
      onPress={() => openUrl(props.url)}
      control={
        <View class="flex-row items-center gap-1.5">
          <Text class="text-[13px] text-fg-muted">{props.value}</Text>
          <Icon name="externalLink" size={12} tone="fg-placeholder" />
        </View>
      }
    />
  );
}
