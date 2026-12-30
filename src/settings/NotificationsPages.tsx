// Settings ▸ Notifications, and the Working / Blocked / Error / Done pages.

import { View } from "nsh";
import { setSetting, setStatusSetting, settings, type Sound, type StatusKind, type ToastPosition } from "../state/settings";
import { t } from "../state/i18n";
import { playSound, SOUND_OPTIONS } from "../state/sounds";
import { Card, DisclosureRow, Icon, IconButton, PopupSelect, Row, Section, Slider, Stepper, Switch, type IconName } from "../ui";
import { goTo } from "./SettingsWindow";

const STATUS: Record<StatusKind, { readonly title: string; icon: IconName; tone: "status-working" | "status-blocked" | "status-error" | "status-done"; readonly about: string }> = {
  working: { get title() { return t("settings.nav.statusWorking"); }, icon: "dots", tone: "status-working", get about() { return t("settings.notifications.statusWorkingDesc"); } },
  blocked: { get title() { return t("settings.nav.statusBlocked"); }, icon: "hand", tone: "status-blocked", get about() { return t("settings.notifications.statusBlockedDesc"); } },
  error: { get title() { return t("settings.nav.statusError"); }, icon: "warning", tone: "status-error", get about() { return t("settings.notifications.statusErrorDesc"); } },
  done: { get title() { return t("settings.nav.statusDone"); }, icon: "doneCircle", tone: "status-done", get about() { return t("settings.notifications.statusDoneDesc"); } },
};

function StatusIcon(props: { kind: StatusKind }) {
  const bg = { working: "bg-status-working", blocked: "bg-status-blocked", error: "bg-status-error", done: "bg-status-done" } as const;
  return (
    <View class={`w-6 h-6 rounded-full items-center justify-center ${bg[props.kind]}`}>
      <Icon name={STATUS[props.kind].icon} size={13} tone="selection-row-foreground" />
    </View>
  );
}

/** A sound menu with a button that plays the chosen one. */
function SoundPicker(props: { label: string; value: Sound; onChange: (v: Sound) => void; disabled?: boolean; testID?: string }) {
  return (
    <View class="flex-row items-center gap-1.5">
      <PopupSelect label={props.label} value={props.value} options={SOUND_OPTIONS} disabled={props.disabled} onChange={props.onChange} testID={props.testID} />
      <IconButton icon="play" label={t("settings.notifications.playSound", { label: props.label.toLowerCase() })} disabled={props.disabled} onPress={() => playSound(props.value, true)} />
    </View>
  );
}

/** A mini screen with six spots for where notices appear. */
function PositionPicker() {
  const spots: ToastPosition[][] = [
    ["topLeft", "topCenter", "topRight"],
    ["bottomLeft", "bottomCenter", "bottomRight"],
  ];
  return (
    <View class="w-[112px] h-16 rounded-[10px] border border-preview-border bg-preview-well justify-between p-1.5" role="radiogroup" accessibilityLabel={t("settings.notifications.position")}>
      {spots.map((row) => (
        <View class="flex-row justify-between">
          {row.map((p) => (
            <View
              role="radio"
              accessibilityLabel={p}
              accessibilityState={{ checked: settings().toastPosition === p }}
              onPress={() => setSetting("toastPosition", p)}
              class={`w-7 h-3 rounded-full items-center justify-center ${settings().toastPosition === p ? "bg-ring" : "bg-tab-hover hover:bg-segment-selected"}`}
            >
              {settings().toastPosition === p ? <Icon name="check" size={8} tone="selection-row-foreground" /> : null}
            </View>
          ))}
        </View>
      ))}
    </View>
  );
}

function summary(kind: StatusKind): string {
  const s = settings().status[kind];
  if (!s.enabled) return t("common.off");
  return [s.showInTabs && t("settings.notifications.summaryTabs"), s.systemNotification && t("settings.notifications.summaryNotifications"), s.playSound && settings().playSounds && t("settings.notifications.summarySound")].filter(Boolean).join(", ") || t("common.on");
}

function positionLabel(p: ToastPosition): string {
  switch (p) {
    case "topLeft": return t("settings.notifications.posTopLeft");
    case "topCenter": return t("settings.notifications.posTopCenter");
    case "topRight": return t("settings.notifications.posTopRight");
    case "bottomLeft": return t("settings.notifications.posBottomLeft");
    case "bottomCenter": return t("settings.notifications.posBottomCenter");
    case "bottomRight": return t("settings.notifications.posBottomRight");
  }
}

export function NotificationsPage() {
  const s = settings;
  const where = () => t("settings.notifications.displayedAt", { where: positionLabel(s().toastPosition) });
  return (
    <View testID="page-notifications">
      <Section title={t("settings.notifications.inApp")}>
        <Card>
          <Row first label={t("settings.notifications.position")} description={where()} control={<PositionPicker />} />
        </Card>
      </Section>
      <Section title={t("settings.notifications.sounds")}>
        <Card>
          <Row first label={t("settings.notifications.playSounds")} control={<Switch label={t("settings.notifications.playSounds")} checked={s().playSounds} onChange={(v) => setSetting("playSounds", v)} />} />
          <Row
            label={t("settings.notifications.volume")}
            disabled={!s().playSounds}
            control={<Slider label={t("settings.notifications.volume")} testID="sound-volume" min={0} max={1} step={0.05} width={160} value={s().soundVolume} onChange={(v) => setSetting("soundVolume", v)} />}
          />
        </Card>
      </Section>
      <Section title={t("settings.notifications.commands")} subtitle={t("settings.notifications.commandsSubtitle")}>
        <Card>
          <Row
            first
            label={t("settings.notifications.notifyCommand")}
            description={t("settings.notifications.notifyCommandDesc")}
            control={<Switch label={t("settings.notifications.notifyCommand")} checked={s().commandNotifications} onChange={(v) => setSetting("commandNotifications", v)} testID="command-notifications" />}
          />
          <Row
            label={t("settings.notifications.minDuration")}
            disabled={!s().commandNotifications}
            control={<Stepper label={t("settings.notifications.minDurationLabel")} unit="s" min={1} max={3600} width={72} value={s().commandMinSeconds} onChange={(v) => setSetting("commandMinSeconds", v)} />}
          />
          <Row
            label={t("settings.notifications.sound")}
            description={t("settings.notifications.commandSoundDesc")}
            disabled={!s().commandNotifications || !s().playSounds}
            control={<SoundPicker label={t("settings.notifications.commandSoundLabel")} value={s().commandSound} disabled={!s().commandNotifications || !s().playSounds} onChange={(v) => setSetting("commandSound", v)} testID="command-sound" />}
          />
        </Card>
      </Section>
      <Section title={t("settings.notifications.programActivity")} subtitle={t("settings.notifications.programActivitySubtitle")}>
        <Card class="mb-2.5">
          <Row first label={t("settings.notifications.showInSidebar")} control={<Switch label={t("settings.notifications.showInSidebar")} checked={s().activityInTabs} onChange={(v) => setSetting("activityInTabs", v)} />} />
          <Row label={t("settings.notifications.showSystemNotifications")} control={<Switch label={t("settings.notifications.showSystemNotifications")} checked={s().systemNotifications} onChange={(v) => setSetting("systemNotifications", v)} />} />
        </Card>
        <Card class="mb-2.5">
          {(Object.keys(STATUS) as StatusKind[]).map((k, i) => (
            <View class="flex-row items-center gap-3">
              <StatusIcon kind={k} />
              <View class="flex-1">
                <DisclosureRow first={i === 0} label={STATUS[k].title} description={summary(k)} onPress={() => goTo(`status:${k}`)} testID={`status-${k}`} />
              </View>
            </View>
          ))}
        </Card>
        <Card>
          <Row first label={t("settings.notifications.includeBells")} control={<Switch label={t("settings.notifications.includeBells")} checked={s().includeIdle} onChange={(v) => setSetting("includeIdle", v)} />} />
        </Card>
      </Section>
      <Section title={t("settings.notifications.systemNotifications")}>
        <Card>
          <Row
            first
            label={t("settings.notifications.terminalNotifications")}
            description={t("settings.notifications.terminalNotificationsDesc")}
            control={<Switch label={t("settings.notifications.terminalNotifications")} checked={s().terminalNotifications} onChange={(v) => setSetting("terminalNotifications", v)} />}
          />
        </Card>
      </Section>
    </View>
  );
}

export function StatusPage(props: { kind: StatusKind }) {
  const st = () => settings().status[props.kind];
  return (
    <View testID={`page-status-${props.kind}`}>
      <Section>
        <Card class="mb-2.5">
          <Row
            first
            icon={<StatusIcon kind={props.kind} />}
            label={t("settings.notifications.enableStatus")}
            description={STATUS[props.kind].about}
            control={<Switch label={t("settings.notifications.enableStatus")} checked={st().enabled} onChange={(v) => setStatusSetting(props.kind, "enabled", v)} />}
          />
        </Card>
        <Card>
          <Row first disabled={!st().enabled} label={t("settings.notifications.showInSidebar")} control={<Switch label={t("settings.notifications.showInSidebar")} disabled={!st().enabled} checked={st().showInTabs} onChange={(v) => setStatusSetting(props.kind, "showInTabs", v)} />} />
          <Row
            disabled={!st().enabled}
            label={t("settings.notifications.showSystemNotifications")}
            control={<Switch label={t("settings.notifications.showSystemNotifications")} disabled={!st().enabled} checked={st().systemNotification} onChange={(v) => setStatusSetting(props.kind, "systemNotification", v)} />}
          />
          <Row
            disabled={!st().enabled || !settings().playSounds}
            label={t("settings.notifications.playSoundRow")}
            control={<Switch label={t("settings.notifications.playSoundRow")} disabled={!st().enabled || !settings().playSounds} checked={st().playSound} onChange={(v) => setStatusSetting(props.kind, "playSound", v)} />}
          />
          <Row
            disabled={!st().enabled || !st().playSound || !settings().playSounds}
            label={t("settings.notifications.sound")}
            control={<SoundPicker label={t("settings.notifications.sound")} value={st().sound} disabled={!st().enabled || !st().playSound || !settings().playSounds} onChange={(v) => setStatusSetting(props.kind, "sound", v)} />}
          />
        </Card>
      </Section>
    </View>
  );
}
