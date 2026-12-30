// Settings ▸ Extensions ▸ Tab Groups: capsule visible-slot count (stored inside
// the tab-groups plugin's own state) and live Tab Group navigation shortcuts.

import { platform, Text, View } from "nsh";
import { settings } from "../../state/settings";
import { openSettings } from "../../state/ui";
import { Card, DisclosureRow, PopupSelect, Row, Section, shortcutLabel, Value, type Option } from "../../ui";
import { setVisibleSlots, visibleSlots } from "./controller";
import { TAB_GROUP_SHORTCUTS, type TabGroupShortcutSpec } from "./model";

const CAPSULE_SLOT_OPTIONS: Option<string>[] = [
  { value: "0", label: "Auto" },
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
        title="Capsule"
        footnote="Auto adapts to the available sidebar footer width. When you have more groups than visible icons, extra groups slide smoothly into view as you switch or scroll."
      >
        <Card>
          <Row
            first
            label="Visible icons"
            control={
              <PopupSelect
                testID="tab-groups-visible-slots"
                label="Visible icons"
                value={String(visibleSlots())}
                options={CAPSULE_SLOT_OPTIONS}
                onChange={(v) => setVisibleSlots(Number(v))}
              />
            }
          />
        </Card>
      </Section>
      <Section
        title="Shortcuts"
        footnote="Cycle left and right across groups with wrap-around, toggle back to your previous group, or open the group switcher."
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
                    <Value text="Not set" />
                  )
                }
              />
            );
          })}
          <DisclosureRow
            testID="tab-groups-customize-shortcuts"
            label="Customize shortcuts…"
            onPress={() => openSettings("shortcuts")}
          />
        </Card>
      </Section>
    </View>
  );
}
