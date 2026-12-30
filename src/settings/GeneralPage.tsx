// Settings ▸ General: where OMG's updates stand (Rex's update card: the
// app's mark with a status badge, a title, "Last checked … ago", and the
// one action that fits: Check Now, Install, Restart to Update), and how
// updates arrive.

import { cleanup, Image, openUrl, signal, Text, View } from "nsh";
import { APP_ICONS, appIconDef, supportsActivityIcon } from "../state/appIcon";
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
import { AppMark, Button, Card, Icon, ProgressBar, Row, Section, Switch, Tile, type AppMarkBadge } from "../ui";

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
        return "Checking for updates…";
      case "available":
        return `OMG ${s.update.version} is available`;
      case "downloading":
        return `Downloading OMG ${s.update.version}…`;
      case "ready":
        return `OMG ${s.update.version} is ready`;
      case "error":
        return "Couldn't check for updates";
      default:
        return "OMG is up to date";
    }
  };
  const subtitle = () => {
    const s = st();
    switch (s.kind) {
      case "unavailable":
        return "Development build. Automatic updates are disabled.";
      case "available":
        return s.update.notes?.split("\n").find((l) => l.trim())?.replace(/^#+\s*/, "") ?? `You have ${installedVersion() ?? appVersion()}.`;
      case "ready":
        return s.onQuit ? "Installs when OMG quits. Sessions keep running." : "Restart to install it. Sessions keep running.";
      case "error":
        return s.message;
      case "downloading":
        return s.progress != null ? `${Math.round(s.progress * 100)}%` : "Starting…";
      default:
        return lastCheckedLabel(now());
    }
  };
  const action = () => {
    const s = st();
    if (s.kind === "ready") return <Button testID="update-restart" variant="primary" label="Restart to Update" onPress={() => void installUpdate()} />;
    if (s.kind === "available" && s.update.canInstall) return <Button testID="update-install" variant="primary" label="Install Update" onPress={() => void installUpdate()} />;
    if (s.kind === "available") return <Button testID="update-download" variant="primary" label="Download" onPress={() => void installUpdate()} />;
    if (s.kind === "downloading") return null;
    return (
      <Button
        testID="update-check"
        label={s.kind === "error" ? "Try Again" : "Check Now"}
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
  return (
    <View testID="page-general">
      <Section>
        <Card>
          <UpdateCard />
          {updateState().kind !== "unavailable" ? (
            <View>
              <Row
                label="Download updates automatically"
                description="Downloads new versions in the background."
                control={
                  <Switch
                    testID="auto-download-updates"
                    label="Download updates automatically"
                    checked={s().autoDownloadUpdates}
                    onChange={(v) => setSetting("autoDownloadUpdates", v)}
                  />
                }
              />
              <Row
                label="Install updates when OMG quits"
                description="Your sessions keep running in the server."
                disabled={!s().autoDownloadUpdates}
                control={
                  <Switch
                    testID="auto-install-updates"
                    label="Install updates when OMG quits"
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
      <Section title="App Icon" footnote={supportsActivityIcon ? "Unseen activity temporarily replaces your icon. Waiting takes priority over errors, then success." : undefined}>
        <Card>
          <AppIconPicker />
          {supportsActivityIcon ? (
            <Row label="Show agent activity on the app icon"
              control={<Switch testID="activity-app-icon" label="Show agent activity on the app icon"
                checked={s().activityAppIcon} onChange={on => setSetting("activityAppIcon", on)} />} />
          ) : null}
        </Card>
      </Section>
      <Section title="About" footnote="Oh My Ghostty is based on Nex by Jason Lee, NSH and libghostty-vt.">
        <Card>
          <LinkRow first label="GitHub" value="jischeng/oh-my-ghostty" url="https://github.com/jischeng/oh-my-ghostty" testID="about-github" />
          <LinkRow label="NSH" value="nsh.dev" url="https://nsh.dev" testID="about-nsh" />
          <LinkRow label="Upstream" value="huacnlee/nex" url="https://github.com/huacnlee/nex" testID="about-upstream" />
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
