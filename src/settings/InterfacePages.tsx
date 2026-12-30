// Settings ▸ Interface, and its Tabs and Panes pages.

import { View } from "nsh";
import { agentIconThemes, currentAgentIcons } from "../state/agentIcons";
import { t } from "../state/i18n";
import { currentTabIconRenderer, tabIconRendererOptions } from "../state/tabIcons";
import {
  setSetting,
  settings,
  type CloseConfirm,
  type ColorScheme,
  type FadeInactive,
  type InterfaceStyle,
  type PaneStyle,
  type ShellIconTheme,
  type TabIconColor,
  type TabIconLayout,
  type ToastPosition,
  type ToolbarLayout,
  type Visibility,
} from "../state/settings";
import { Caption, Card, color, DisclosureRow, glassOn, InterfaceStyleArt, PopupSelect, Row, SchemeArt, Section, Segmented, selectedGlass, Stepper, Switch, TabIcon, Tile, Value } from "../ui";
import { selectedEdge, selectedFill } from "../workspace/tabMove";
import { goTo } from "./SettingsWindow";

const visibilityOptions = () => [
  { value: "alwaysShow" as Visibility, label: t("settings.interface.alwaysShow") },
  { value: "showOnHover" as Visibility, label: t("settings.interface.showOnHover") },
  { value: "hidden" as Visibility, label: t("settings.interface.hidden") },
];

export function InterfacePage() {
  const s = settings;
  return (
    <View testID="page-interface">
      <Section title={t("settings.interface.appearance")}>
        <Card>
          {/* Rex: Color scheme, a divider, then Interface style. */}
          <View class="pt-2.5 pb-2 flex-row">
            <View class="gap-1">
              <View class="px-1">
                <Caption text={t("settings.interface.colorScheme")} />
              </View>
              <View class="flex-row" role="radiogroup" accessibilityLabel={t("settings.interface.colorScheme")}>
                {(["auto", "light", "dark"] as ColorScheme[]).map((c) => (
                  <Tile
                    testID={`scheme-${c}`}
                    selected={s().colorScheme === c}
                    label={c === "auto" ? t("settings.interface.schemeAuto") : c === "light" ? t("settings.interface.schemeLight") : t("settings.interface.schemeDark")}
                    width={74}
                    height={66}
                    onPress={() => setSetting("colorScheme", c)}
                  >
                    <SchemeArt scheme={c} />
                  </Tile>
                ))}
              </View>
            </View>
            <View class="w-px bg-separator mx-2 my-6" />
            <View class="gap-1">
              <View class="px-1">
                <Caption text={t("settings.interface.interfaceStyle")} />
              </View>
              <View class="flex-row" role="radiogroup" accessibilityLabel={t("settings.interface.interfaceStyle")}>
                {(["classic", "glass"] as InterfaceStyle[]).map((v) => (
                  <Tile
                    testID={`style-${v}`}
                    selected={s().interfaceStyle === v}
                    label={v === "classic" ? t("settings.interface.styleClassic") : t("settings.interface.styleGlass")}
                    width={74}
                    height={66}
                    onPress={() => setSetting("interfaceStyle", v)}
                  >
                    <InterfaceStyleArt style={v} />
                  </Tile>
                ))}
              </View>
            </View>
          </View>
          <Row label={t("settings.interface.tintWithTheme")} control={<Switch label={t("settings.interface.tintWithTheme")} checked={s().tintWithTheme} onChange={(v) => setSetting("tintWithTheme", v)} />} />
        </Card>
      </Section>
      <Section title={t("settings.interface.toolbar")}>
        <Card>
          <Row
            first
            label={t("settings.interface.toolbarLayout")}
            control={
              <Segmented
                label={t("settings.interface.toolbarLayout")}
                testID="toolbar-layout"
                value={s().toolbarLayout}
                options={[
                  { value: "above" as ToolbarLayout, label: t("settings.interface.layoutAbove"), icon: "layoutAbove" },
                  { value: "left" as ToolbarLayout, label: t("settings.interface.layoutLeft"), icon: "layoutLeft" },
                  { value: "right" as ToolbarLayout, label: t("settings.interface.layoutRight"), icon: "layoutRight" },
                  { value: "below" as ToolbarLayout, label: t("settings.interface.layoutBelow"), icon: "layoutBelow" },
                ]}
                onChange={(v) => {
                  setSetting("toolbarLayout", v);
                  // A sidebar layout shows the sidebar.
                  if (v === "left" || v === "right") setSetting("sidebarVisible", true);
                }}
              />
            }
          />
          <Row label={t("settings.interface.toolbarBehavior")} control={<PopupSelect label={t("settings.interface.toolbarBehavior")} value={s().toolbarBehavior} options={visibilityOptions().filter((v) => v.value !== "showOnHover")} onChange={(v) => setSetting("toolbarBehavior", v)} />} />
          <DisclosureRow label={t("settings.interface.customizeTabs")} onPress={() => goTo("tabs")} testID="customize-tabs" />
        </Card>
      </Section>
      <Section title={t("settings.interface.panes")}>
        <Card>
          <Row
            first
            label={t("settings.interface.paneStyle")}
            control={
              <Segmented
                label={t("settings.interface.paneStyle")}
                value={s().paneStyle}
                options={[
                  { value: "comfortable" as PaneStyle, label: t("settings.interface.comfortable"), icon: "comfortable" },
                  { value: "compact" as PaneStyle, label: t("settings.interface.compact"), icon: "compact" },
                ]}
                onChange={(v) => setSetting("paneStyle", v)}
              />
            }
          />
          <Row label={t("settings.interface.paneHeaderBehavior")} control={<PopupSelect label={t("settings.interface.paneHeaderBehavior")} value={s().paneHeaderBehavior} options={visibilityOptions()} onChange={(v) => setSetting("paneHeaderBehavior", v)} />} />
          <DisclosureRow label={t("settings.interface.customizePanes")} onPress={() => goTo("panes")} testID="customize-panes" />
        </Card>
      </Section>
      <Section title={t("settings.interface.animation")}>
        <Card>
          <Row
            first
            label={t("settings.interface.animationStyle")}
            control={
              <Segmented
                label={t("settings.interface.animationStyle")}
                value={s().animationStyle}
                options={[
                  { value: "snappy" as const, label: t("settings.interface.snappy") },
                  { value: "natural" as const, label: t("settings.interface.natural") },
                  { value: "off" as const, label: t("common.off") },
                ]}
                onChange={(v) => setSetting("animationStyle", v)}
              />
            }
          />
        </Card>
      </Section>
      <Section title={t("settings.interface.closing")} footnote={t("settings.interface.closingFootnote")}>
        <Card>
          <Row
            first
            label={t("settings.interface.askBeforeClosing")}
            control={
              <PopupSelect
                label={t("settings.interface.askBeforeClosing")}
                value={s().closeConfirm}
                options={[
                  { value: "always" as CloseConfirm, label: t("settings.interface.closeAlways") },
                  { value: "ifRunning" as CloseConfirm, label: t("settings.interface.closeIfRunning") },
                  { value: "never" as CloseConfirm, label: t("settings.interface.closeNever") },
                ]}
                onChange={(v) => setSetting("closeConfirm", v)}
              />
            }
          />
        </Card>
      </Section>
    </View>
  );
}

export function TabsPage() {
  const s = settings;
  return (
    <View testID="page-tabs">
      <Section title={t("settings.tabs.behavior")}>
        <Card>
          <Row first label={t("settings.tabs.fillSpace")} control={<Switch label={t("settings.tabs.fillSpace")} checked={s().tabsFill} onChange={(v) => setSetting("tabsFill", v)} />} />
          <Row label={t("settings.tabs.showNumbers")} description={t("settings.tabs.showNumbersDesc")} control={<Switch label={t("settings.tabs.showNumbers")} checked={s().showTabNumbers} onChange={(v) => setSetting("showTabNumbers", v)} />} />
        </Card>
      </Section>
      <Section title={t("settings.tabs.icons")}>
        <Card class="py-2">
          <View class="h-[52px] rounded-[8px] border border-preview-border bg-preview-well flex-row items-center gap-2 px-2 my-1">
            <View
              class="h-[30px] flex-1 rounded-full border flex-row items-center gap-2 pl-1.5"
              style={
                glassOn()
                  ? { ...selectedGlass(), backgroundColor: selectedFill(), borderColor: selectedEdge() }
                  : { backgroundColor: color("tab"), borderColor: color("tab-border") }
              }
            >
              <TabIcon active preview={{
                layout: { Split: { axis: "Horizontal", children: [[1/3, { Pane: 0 }], [1/3, { Pane: 1 }], [1/3, { Pane: 2 }]] } },
                panes: [
                  { name: null, title: "Codex", program: "codex" },
                  { name: null, title: "Claude", program: "claude", activity: "Blocked" },
                  { name: null, title: "Antigravity", program: "agy" },
                ],
              }} />
              <Value text={t("settings.tabs.previewWork")} />
            </View>
            <View class="h-[30px] flex-1 rounded-full flex-row items-center gap-2 pl-1.5">
              <TabIcon active={false} preview={{
                layout: { Split: { axis: "Vertical", children: [
                  [0.5, { Split: { axis: "Horizontal", children: [[0.5, { Pane: 0 }], [0.5, { Pane: 1 }]] } }],
                  [0.5, { Split: { axis: "Horizontal", children: [[0.5, { Pane: 2 }], [0.5, { Pane: 3 }]] } }],
                ] } },
                panes: [
                  { name: null, title: "zsh", program: "zsh" },
                  { name: null, title: "zsh", program: "zsh", activity: "Working" },
                  { name: null, title: "zsh", program: "zsh" },
                  { name: null, title: "Pi", program: "pi", activity: "Done" },
                ],
              }} />
              <Value text={t("settings.tabs.previewReview")} />
            </View>
          </View>
          {agentIconThemes().length > 1 ? (
            <Row first label={t("settings.tabs.agentIcons")} control={
              <PopupSelect testID="agent-icon-theme" label={t("settings.tabs.agentIcons")} value={currentAgentIcons().id}
                options={agentIconThemes()} onChange={v => setSetting("agentIconTheme", v)} />
            } />
          ) : (
            <DisclosureRow first label={t("settings.tabs.agentIcons")} testID="agent-icon-plugins" value="Nex"
              description={t("settings.tabs.enableIconPack")} onPress={() => goTo("plugins")} />
          )}
          {tabIconRendererOptions().length > 1 ? (
            <Row label={t("settings.tabs.splitIcons")} control={
              <Segmented testID="tab-icon-layout" label={t("settings.tabs.splitIcons")} value={currentTabIconRenderer().id}
                options={tabIconRendererOptions()}
                onChange={v => setSetting("tabIconLayout", v as TabIconLayout)} />
            } />
          ) : null}
          {currentTabIconRenderer().supportsStackCount ? (
            <Row label={t("settings.tabs.stackedCount")} control={
              <Segmented label={t("settings.tabs.stackedCount")} testID="tab-icon-count" value={String(s().tabIconCount)}
                options={[{ value: "1", label: "1" }, { value: "2", label: "2" }, { value: "3", label: "3" }]}
                onChange={v => setSetting("tabIconCount", Number(v))} />
            } />
          ) : null}
          <Row
            label={t("settings.tabs.iconColor")}
            control={
              <PopupSelect
                label={t("settings.tabs.iconColor")}
                value={s().tabIconColor}
                options={[
                  { value: "always" as TabIconColor, label: t("settings.tabs.iconColorAlways") },
                  { value: "forActiveTabs" as TabIconColor, label: t("settings.tabs.iconColorActiveTabs") },
                  { value: "forActivePanes" as TabIconColor, label: t("settings.tabs.iconColorActivePanes") },
                  { value: "never" as TabIconColor, label: t("settings.tabs.iconColorNever") },
                ]}
                onChange={(v) => setSetting("tabIconColor", v)}
              />
            }
          />
          <Row
            label={t("settings.tabs.shellIconTheme")}
            control={
              <PopupSelect
                label={t("settings.tabs.shellIconTheme")}
                value={s().shellIconTheme}
                options={[
                  { value: "default" as ShellIconTheme, label: t("settings.tabs.shellThemeDefault") },
                  { value: "useTheme" as ShellIconTheme, label: t("settings.tabs.shellThemeUseTheme") },
                  { value: "useThemeAccent" as ShellIconTheme, label: t("settings.tabs.shellThemeUseAccent") },
                ]}
                onChange={(v) => setSetting("shellIconTheme", v)}
              />
            }
          />
          <Row label={t("settings.tabs.showActivitySidebar")} control={<Switch label={t("settings.tabs.showActivitySidebar")} checked={s().activityInTabs} onChange={(v) => setSetting("activityInTabs", v)} />} />
        </Card>
      </Section>
    </View>
  );
}

export function PanesPage() {
  const s = settings;
  return (
    <View testID="page-panes">
      <Section title={t("settings.panes.padding")}>
        <Card>
          <Row
            first
            label={t("settings.panes.minimumSize")}
            control={
              <View class="flex-row gap-1.5">
                <Stepper label={t("settings.panes.horizontalPadding")} value={s().paddingX} min={0} max={32} onChange={(v) => setSetting("paddingX", v)} />
                <Stepper label={t("settings.panes.verticalPadding")} value={s().paddingY} min={0} max={32} onChange={(v) => setSetting("paddingY", v)} />
              </View>
            }
          />
        </Card>
      </Section>
      <Section title={t("settings.panes.activePane")}>
        <Card class="mb-2.5">
          <Row first label={t("settings.panes.highlightActiveEdges")} control={<Switch label={t("settings.panes.highlightActiveEdges")} checked={s().highlightActiveEdges} onChange={(v) => setSetting("highlightActiveEdges", v)} />} />
        </Card>
        <Card>
          <Row
            first
            label={t("settings.panes.fadeInactive")}
            control={
              <PopupSelect
                label={t("settings.panes.fadeInactive")}
                value={s().fadeInactive}
                options={[
                  { value: "off" as FadeInactive, label: t("common.off") },
                  { value: "surface" as FadeInactive, label: t("settings.panes.fadeSurface") },
                  { value: "content" as FadeInactive, label: t("settings.panes.fadeContent") },
                  { value: "surfaceAndContent" as FadeInactive, label: t("settings.panes.fadeSurfaceAndContent") },
                ]}
                onChange={(v) => setSetting("fadeInactive", v)}
              />
            }
          />
          <Row label={t("settings.panes.fadeInactiveWindows")} control={<Switch label={t("settings.panes.fadeInactiveWindows")} checked={s().fadeForInactiveWindows} onChange={(v) => setSetting("fadeForInactiveWindows", v)} />} />
        </Card>
      </Section>
      <Section title={t("settings.panes.splitsFocus")}>
        <Card>
          <Row first label={t("settings.panes.focusFollowsMouse")} control={<Switch label={t("settings.panes.focusFollowsMouse")} checked={s().focusFollowsMouse} onChange={(v) => setSetting("focusFollowsMouse", v)} />} />
        </Card>
      </Section>
    </View>
  );
}

export type { ToastPosition };
