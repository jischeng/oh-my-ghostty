// Settings ▸ Interface, and its Tabs and Panes pages.

import { View } from "nsh";
import { agentIconThemes, currentAgentIcons } from "../state/agentIcons";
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

const VISIBILITY = [
  { value: "alwaysShow" as Visibility, label: "Always show" },
  { value: "showOnHover" as Visibility, label: "Show on hover" },
  { value: "hidden" as Visibility, label: "Hidden" },
];

export function InterfacePage() {
  const s = settings;
  return (
    <View testID="page-interface">
      <Section title="Appearance">
        <Card>
          {/* Rex: Color scheme, a divider, then Interface style. */}
          <View class="pt-2.5 pb-2 flex-row">
            <View class="gap-1">
              <View class="px-1">
                <Caption text="Color scheme" />
              </View>
              <View class="flex-row" role="radiogroup" accessibilityLabel="Color scheme">
                {(["auto", "light", "dark"] as ColorScheme[]).map((c) => (
                  <Tile
                    testID={`scheme-${c}`}
                    selected={s().colorScheme === c}
                    label={c === "auto" ? "Auto" : c === "light" ? "Light" : "Dark"}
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
                <Caption text="Interface style" />
              </View>
              <View class="flex-row" role="radiogroup" accessibilityLabel="Interface style">
                {(["classic", "glass"] as InterfaceStyle[]).map((v) => (
                  <Tile
                    testID={`style-${v}`}
                    selected={s().interfaceStyle === v}
                    label={v === "classic" ? "Classic" : "Glass"}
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
          <Row label="Tint with theme" control={<Switch label="Tint with theme" checked={s().tintWithTheme} onChange={(v) => setSetting("tintWithTheme", v)} />} />
        </Card>
      </Section>
      <Section title="Toolbar">
        <Card>
          <Row
            first
            label="Toolbar layout"
            control={
              <Segmented
                label="Toolbar layout"
                testID="toolbar-layout"
                value={s().toolbarLayout}
                options={[
                  { value: "above" as ToolbarLayout, label: "Above", icon: "layoutAbove" },
                  { value: "left" as ToolbarLayout, label: "Left", icon: "layoutLeft" },
                  { value: "right" as ToolbarLayout, label: "Right", icon: "layoutRight" },
                  { value: "below" as ToolbarLayout, label: "Below", icon: "layoutBelow" },
                ]}
                onChange={(v) => {
                  setSetting("toolbarLayout", v);
                  // A sidebar layout shows the sidebar.
                  if (v === "left" || v === "right") setSetting("sidebarVisible", true);
                }}
              />
            }
          />
          <Row label="Toolbar behavior" control={<PopupSelect label="Toolbar behavior" value={s().toolbarBehavior} options={VISIBILITY.filter((v) => v.value !== "showOnHover")} onChange={(v) => setSetting("toolbarBehavior", v)} />} />
          <DisclosureRow label="Customize tabs" onPress={() => goTo("tabs")} testID="customize-tabs" />
        </Card>
      </Section>
      <Section title="Panes">
        <Card>
          <Row
            first
            label="Pane style"
            control={
              <Segmented
                label="Pane style"
                value={s().paneStyle}
                options={[
                  { value: "comfortable" as PaneStyle, label: "Comfortable", icon: "comfortable" },
                  { value: "compact" as PaneStyle, label: "Compact", icon: "compact" },
                ]}
                onChange={(v) => setSetting("paneStyle", v)}
              />
            }
          />
          <Row label="Pane header behavior" control={<PopupSelect label="Pane header behavior" value={s().paneHeaderBehavior} options={VISIBILITY} onChange={(v) => setSetting("paneHeaderBehavior", v)} />} />
          <DisclosureRow label="Customize panes" onPress={() => goTo("panes")} testID="customize-panes" />
        </Card>
      </Section>
      <Section title="Animation">
        <Card>
          <Row
            first
            label="Animation style"
            control={
              <Segmented
                label="Animation style"
                value={s().animationStyle}
                options={[
                  { value: "snappy" as const, label: "Snappy" },
                  { value: "natural" as const, label: "Natural" },
                  { value: "off" as const, label: "Off" },
                ]}
                onChange={(v) => setSetting("animationStyle", v)}
              />
            }
          />
        </Card>
      </Section>
      <Section title="Closing" footnote="Programs keep running when the window closes; closing a pane, tab or session ends its programs.">
        <Card>
          <Row
            first
            label="Ask before closing"
            control={
              <PopupSelect
                label="Ask before closing"
                value={s().closeConfirm}
                options={[
                  { value: "always" as CloseConfirm, label: "Always" },
                  { value: "ifRunning" as CloseConfirm, label: "If a program is running" },
                  { value: "never" as CloseConfirm, label: "Never" },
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
      <Section title="Tab behavior">
        <Card>
          <Row first label="Tabs fill available space" control={<Switch label="Tabs fill available space" checked={s().tabsFill} onChange={(v) => setSetting("tabsFill", v)} />} />
          <Row label="Show tab numbers" description="The number Go to Tab takes." control={<Switch label="Show tab numbers" checked={s().showTabNumbers} onChange={(v) => setSetting("showTabNumbers", v)} />} />
        </Card>
      </Section>
      <Section title="Tab icons">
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
              <Value text="Feature work" />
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
              <Value text="Code review" />
            </View>
          </View>
          {agentIconThemes().length > 1 ? (
            <Row first label="Agent icons" control={
              <PopupSelect testID="agent-icon-theme" label="Agent icons" value={currentAgentIcons().id}
                options={agentIconThemes()} onChange={v => setSetting("agentIconTheme", v)} />
            } />
          ) : (
            <DisclosureRow first label="Agent icons" testID="agent-icon-plugins" value="Nex"
              description="Enable an icon pack in Plugins." onPress={() => goTo("plugins")} />
          )}
          {tabIconRendererOptions().length > 1 ? (
            <Row label="Split icons" control={
              <Segmented testID="tab-icon-layout" label="Split icons" value={currentTabIconRenderer().id}
                options={tabIconRendererOptions()}
                onChange={v => setSetting("tabIconLayout", v as TabIconLayout)} />
            } />
          ) : null}
          {currentTabIconRenderer().supportsStackCount ? (
            <Row label="Stacked icons per tab" control={
              <Segmented label="Stacked icons per tab" testID="tab-icon-count" value={String(s().tabIconCount)}
                options={[{ value: "1", label: "1" }, { value: "2", label: "2" }, { value: "3", label: "3" }]}
                onChange={v => setSetting("tabIconCount", Number(v))} />
            } />
          ) : null}
          <Row
            label="Icon color"
            control={
              <PopupSelect
                label="Icon color"
                value={s().tabIconColor}
                options={[
                  { value: "always" as TabIconColor, label: "Always" },
                  { value: "forActiveTabs" as TabIconColor, label: "For active tabs" },
                  { value: "forActivePanes" as TabIconColor, label: "For active panes" },
                  { value: "never" as TabIconColor, label: "Never" },
                ]}
                onChange={(v) => setSetting("tabIconColor", v)}
              />
            }
          />
          <Row
            label="Shell icon theme"
            control={
              <PopupSelect
                label="Shell icon theme"
                value={s().shellIconTheme}
                options={[
                  { value: "default" as ShellIconTheme, label: "Default" },
                  { value: "useTheme" as ShellIconTheme, label: "Use theme" },
                  { value: "useThemeAccent" as ShellIconTheme, label: "Use theme accent" },
                ]}
                onChange={(v) => setSetting("shellIconTheme", v)}
              />
            }
          />
          <Row label="Show activity in the sidebar" control={<Switch label="Show activity in the sidebar" checked={s().activityInTabs} onChange={(v) => setSetting("activityInTabs", v)} />} />
        </Card>
      </Section>
    </View>
  );
}

export function PanesPage() {
  const s = settings;
  return (
    <View testID="page-panes">
      <Section title="Padding">
        <Card>
          <Row
            first
            label="Minimum size"
            control={
              <View class="flex-row gap-1.5">
                <Stepper label="Horizontal padding" value={s().paddingX} min={0} max={32} onChange={(v) => setSetting("paddingX", v)} />
                <Stepper label="Vertical padding" value={s().paddingY} min={0} max={32} onChange={(v) => setSetting("paddingY", v)} />
              </View>
            }
          />
        </Card>
      </Section>
      <Section title="Active Pane">
        <Card class="mb-2.5">
          <Row first label="Highlight active pane edges" control={<Switch label="Highlight active pane edges" checked={s().highlightActiveEdges} onChange={(v) => setSetting("highlightActiveEdges", v)} />} />
        </Card>
        <Card>
          <Row
            first
            label="Fade inactive panes"
            control={
              <PopupSelect
                label="Fade inactive panes"
                value={s().fadeInactive}
                options={[
                  { value: "off" as FadeInactive, label: "Off" },
                  { value: "surface" as FadeInactive, label: "Surface" },
                  { value: "content" as FadeInactive, label: "Content" },
                  { value: "surfaceAndContent" as FadeInactive, label: "Surface & Content" },
                ]}
                onChange={(v) => setSetting("fadeInactive", v)}
              />
            }
          />
          <Row label="Fade panes for inactive windows" control={<Switch label="Fade panes for inactive windows" checked={s().fadeForInactiveWindows} onChange={(v) => setSetting("fadeForInactiveWindows", v)} />} />
        </Card>
      </Section>
      <Section title="Splits & Focus">
        <Card>
          <Row first label="Focus follows mouse" control={<Switch label="Focus follows mouse" checked={s().focusFollowsMouse} onChange={(v) => setSetting("focusFollowsMouse", v)} />} />
        </Card>
      </Section>
    </View>
  );
}

export type { ToastPosition };
