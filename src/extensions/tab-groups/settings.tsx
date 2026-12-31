// Settings ▸ Extensions ▸ Tab Groups: capsule visible-slot count (stored inside
// the tab-groups plugin's own state) and live Tab Group navigation shortcuts.

import { platform, Text, View } from "nsh";
import { settings } from "../../state/settings";
import { t } from "../../state/i18n";
import { openSettings } from "../../state/ui";
import { Card, DisclosureRow, PopupSelect, Row, Section, shortcutLabel, Value, type Option } from "../../ui";
import { setVisibleSlots, visibleSlots } from "./controller";
import { TAB_GROUP_SHORTCUTS, type TabGroupShortcutSpec } from "./model";

const CAPSULE_SLOT_OPTIONS: Option<string>[] = [
  { value: "0", get label() { return t("common.auto"); } },
  { value: "2", label: "2" },
  { value: "3", label: "3" },
  { value: "4", label: "4" },
  { value: "5", label: "5" },
  { value: "6", label: "6" },
  { value: "7", label: "7" },
  { value: "8", label: "8" },
];

function liveShortcutLabels(spec: TabGroupShortcutSpec): string[] {
  const over = settings().shortcuts[spec.id];
  const keys =
    over === null
      ? []
      : typeof over === "string"
        ? [over]
        : platform.os === "macos"
          ? spec.mac
          : spec.other;
  return keys.map((k) => shortcutLabel(k)).filter((s): s is string => !!s);
}

function ShortcutBadge(props: { label: string }) {
  return (
    <View class="h-6 px-2 rounded-[5px] bg-key-chip items-center justify-center">
      <Text
        class={
          props.label.includes("+")
            ? "text-[12px] font-medium text-foreground"
            : "text-[13px] font-semibold text-foreground tracking-[1px]"
        }
      >
        {props.label}
      </Text>
    </View>
  );
}

export function TabGroupsSettings() {
  return (
    <View testID="page-tab-groups">
      <Section
        title={t("ext.tabGroups.capsuleSection")}
        footnote={t("ext.tabGroups.capsuleFootnote")}
      >
        <Card>
          <Row
            first
            label={t("ext.tabGroups.visibleIcons")}
            control={
              <PopupSelect
                testID="tab-groups-visible-slots"
                label={t("ext.tabGroups.visibleIcons")}
                value={String(visibleSlots())}
                options={CAPSULE_SLOT_OPTIONS}
                onChange={(v) => setVisibleSlots(Number(v))}
              />
            }
          />
        </Card>
      </Section>
      <Section
        title={t("ext.tabGroups.shortcutsSection")}
        footnote={t("ext.tabGroups.shortcutsFootnote")}
      >
        <Card>
          {TAB_GROUP_SHORTCUTS.map((entry, index) => {
            const labels = () => liveShortcutLabels(entry);
            return (
              <Row
                first={index === 0}
                testID={`tab-groups-shortcut-${entry.id}`}
                label={entry.label}
                control={
                  labels().length > 0 ? (
                    <View class="flex-row items-center gap-1.5">
                      {labels().map((lbl) => (
                        <ShortcutBadge label={lbl} />
                      ))}
                    </View>
                  ) : (
                    <Value text={t("common.notSet")} />
                  )
                }
              />
            );
          })}
          <DisclosureRow
            testID="tab-groups-customize-shortcuts"
            label={t("ext.tabGroups.customizeShortcuts")}
            onPress={() => openSettings("shortcuts")}
          />
        </Card>
      </Section>
    </View>
  );
}
