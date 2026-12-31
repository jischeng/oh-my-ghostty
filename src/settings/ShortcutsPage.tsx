// Settings ▸ Shortcuts: every command by Rex's groups, each with its
// shortcut chip. Pressing a chip records the next keystroke (Escape
// cancels, Backspace clears); a recorded shortcut takes priority over the
// defaults, and Revert returns to them. The filter finds commands by name
// or by key ("ctrl+shift+t").

import { cleanup, computed, platform, signal, Text, View, type KeyEvent } from "nsh";
import { Menu } from "nsh/desktop";
import { bindingsOf, commandGroupLabel, commands, commandsById, inspectorNumbers, KEYMAPS, SUPER_KEYS, type Command, type CommandGroup } from "../state/commands";
import { fuzzy } from "../state/fuzzy";
import { t } from "../state/i18n";
import { defaultSettings, inspectorModifiers, resetSettings, setSetting, settings, type InspectorModifier } from "../state/settings";
import { recordingShortcut } from "../state/ui";
import { Card, Footnote, IconButton, PopupSelect, Row, SearchField, Section, ShortcutChip, shortcutLabel } from "../ui";

const GROUP_ORDER: CommandGroup[] = ["Window", "App", "Session", "Tab", "Pane", "Edit", "Find", "View"];

const current = bindingsOf;

const CODE_KEYS: Record<string, string> = {
  ArrowLeft: "left",
  ArrowRight: "right",
  ArrowUp: "up",
  ArrowDown: "down",
  Enter: "enter",
  Tab: "tab",
  Space: "space",
  Backspace: "backspace",
  Delete: "delete",
  Home: "home",
  End: "end",
  PageUp: "pageup",
  PageDown: "pagedown",
  Insert: "insert",
  Escape: "escape",
  BracketLeft: "[",
  BracketRight: "]",
  Comma: ",",
  Period: ".",
  Slash: "/",
  Backslash: "\\",
  Minus: "-",
  Equal: "=",
  Semicolon: ";",
  Quote: "'",
  Backquote: "`",
};

/** A keystroke in nsh/keymap's spelling, from a key press; `null` for a
 * modifier alone. */
export function keystrokeOf(e: KeyEvent): string | null {
  if (e.modifiers.altGraph) return null;
  const code = e.code || e.key;
  let key: string | undefined;
  // Prefer physical keys (Option–1 may produce a symbol). A source with
  // no physical code can still name a plain letter, digit or function key.
  if (/^Key[A-Z]$/.test(code)) key = code.slice(3).toLowerCase();
  else if (/^Digit[0-9]$/.test(code)) key = code.slice(5);
  else if (/^F\d+$/.test(code)) key = code.toLowerCase();
  else if (!e.code && /^[a-z0-9]$/i.test(e.key)) key = e.key.toLowerCase();
  else key = CODE_KEYS[code];
  if (!key) return null;
  const m = e.modifiers;
  const parts: string[] = [];
  if (m.platform && platform.os === "macos") parts.push("cmd");
  if (m.control) parts.push("ctrl");
  if (m.alt) parts.push("alt");
  if (m.shift) parts.push("shift");
  if (m.platform && platform.os !== "macos") parts.push("super");
  parts.push(key);
  return parts.join("+");
}

/** A command with its shortcut chip. */
export function CommandRow(props: { c: Command; first: boolean; recording: boolean; onRecord: () => void; onStop: () => void }) {
  const keys = () => current(props.c);
  const overridden = () => props.c.id in settings().shortcuts;
  const set = (v: string | null | undefined) => {
    const next = { ...settings().shortcuts };
    if (v === undefined) delete next[props.c.id];
    else next[props.c.id] = v;
    setSetting("shortcuts", next);
  };
  return (
    <Row
      first={props.first}
      label={props.c.title}
      testID={`shortcut-${props.c.id}`}
      control={
        <View class="flex-row items-center gap-1.5">
          {props.recording ? (
            <View
              focusable
              captureKeys="all"
              ref={(r: any) => setTimeout(() => r?.focus?.(), 0)}
              // Focus elsewhere ends the recording, so the app's shortcuts
              // (unbound while it records) come back.
              onBlur={() => props.onStop()}
              onKeyDown={(e) => {
                if (e.isComposing || e.repeat) return;
                const code = e.code || e.key;
                if (code === "Escape") return props.onStop();
                if (code === "Backspace" && !e.modifiers.control) {
                  set(null);
                  return props.onStop();
                }
                const k = keystrokeOf(e);
                if (k) {
                  set(k);
                  props.onStop();
                }
              }}
            >
              <ShortcutChip label={null} recording />
            </View>
          ) : (
            <View class="flex-row items-center gap-1.5">
              {keys().length > 1 ? <Text class="text-[11px] text-fg-muted">{`+${keys().length - 1}`}</Text> : null}
              <ShortcutChip testID={`chip-${props.c.id}`} label={keys().length ? shortcutLabel(keys()[0]) : null} onPress={props.onRecord} />
            </View>
          )}
          {overridden() ? <IconButton icon="resetKey" label={t("settings.shortcuts.revertDefault")} onPress={() => set(undefined)} /> : null}
        </View>
      }
    />
  );
}

// The key belongs to a position, not the name of the plugin in it.
// Cmd+digits (Ctrl+Alt+digits on other platforms) already switch tabs.
const mac = platform.os === "macos";
function modifierLabelOf(key: InspectorModifier): string {
  switch (key) {
    case "alt": return mac ? "Option (⌥)" : "Alt";
    case "ctrl": return mac ? "Control (⌃)" : "Ctrl";
    case "alt+shift": return mac ? "Shift + Option" : "Alt + Shift";
    case "ctrl+shift": return mac ? "Control + Shift" : "Ctrl + Shift";
    case "cmd+alt": return "Option + Command";
    case "off": return t("common.off");
  }
}
const modifierOptions = () =>
  inspectorModifiers.filter(key => mac || key !== "cmd+alt")
    .map(value => ({ value, label: modifierLabelOf(value) }));

function PanelShortcuts() {
  const toggle = commandsById.get("view.toggleInspector")!;
  const hint = () => {
    const slots = inspectorNumbers();
    if (!slots.length) return t("settings.shortcuts.enablePanelHint");
    if (settings().inspectorModifier === "off") return t("settings.shortcuts.switchUsingTabs");
    const free = slots.filter(slot => !slot.conflict);
    return free.length ? free.map(slot => `${shortcutLabel(slot.key)} ${slot.label}`).join("   ·   ") : t("settings.shortcuts.numbersInUse");
  };
  const note = () => {
    const slots = inspectorNumbers();
    if (!slots.length) return undefined;
    const taken = slots.filter(slot => slot.conflict);
    if (taken.length) return taken.map(slot => t("settings.shortcuts.keyUsedBy", { key: shortcutLabel(slot.key) ?? slot.key, title: slot.conflict })).join(" ");
    const key = shortcutLabel(current(toggle)[0]);
    return t("settings.shortcuts.dragToReorder") + (key ? ` ${t("settings.shortcuts.toggleRightSidebarHint", { key })}` : "");
  };
  return (
    <Section title={t("settings.shortcuts.rightSidebar")} footnote={note()}>
      <Card>
        <Row first testID="inspector-number-shortcuts" label={t("settings.shortcuts.switchPanels")} description={hint()}
          control={<PopupSelect testID="inspector-modifier" label={t("settings.shortcuts.panelModifierLabel")}
            disabled={!inspectorNumbers().length} value={settings().inspectorModifier} options={modifierOptions()}
            onChange={value => setSetting("inspectorModifier", value)} />} />
      </Card>
    </Section>
  );
}

export function ShortcutsPage() {
  const filter = signal("");
  const recording = recordingShortcut;
  const query = computed(() => filter().trim().toLowerCase());
  const matches = (c: Command) => {
    if (c.available && !c.available()) return false;
    const q = query();
    return !q || fuzzy(q, `${c.title} ${c.keywords ?? ""}`) || current(c).some(k => k.toLowerCase() === q || shortcutLabel(k)?.toLowerCase() === q);
  };
  const isPanel = (c: Command) => c.inspectorPanel || c.id === "view.toggleInspector";
  const showPanels = computed(() => !query() || "right sidebar inspector switch panels by number modifier 右侧栏 面板 数字".includes(query()) ||
    modifierLabelOf(settings().inspectorModifier).toLowerCase().includes(query()) ||
    commands.some(c => isPanel(c) && matches(c)));
  const showKeymap = computed(() => !query() || "keymap default omarchy super key 键位 方案".includes(query()));
  // Leaving the page mid-recording gives the app its shortcuts back.
  cleanup(() => recording.set(null));
  const groups = computed(() => GROUP_ORDER.map(group => ({
    group, list: commands.filter(c => c.group === group && !isPanel(c) && matches(c)),
  })).filter(g => g.list.length));
  return (
    <View testID="page-shortcuts">
      <SearchField placeholder={t("settings.shortcuts.filterPlaceholder")} label={t("settings.shortcuts.filterLabel")} value={filter()} onChange={(v) => filter.set(v)} testID="shortcuts-filter" />
      <View class="mt-1.5 mb-5">
        <Footnote text={t("settings.shortcuts.footnote")} />
      </View>
      {showKeymap() ? (
        <Section
          title={t("settings.shortcuts.keymap")}
          footnote={
            settings().keymap === "omarchy"
              ? t("settings.shortcuts.omarchyFootnoteActive", { linuxNote: platform.os === "linux" ? t("settings.shortcuts.omarchyLinuxNote") : "" })
              : t("settings.shortcuts.omarchyFootnoteDefault")
          }
        >
          <Card>
            <Row
              first
              label={t("settings.shortcuts.keymap")}
              control={
                <PopupSelect
                  testID="keymap-select"
                  label={t("settings.shortcuts.keymap")}
                  value={settings().keymap}
                  options={KEYMAPS.map((k) => ({ value: k.id, label: k.name }))}
                  onChange={(v) => setSetting("keymap", v)}
                />
              }
            />
            {settings().keymap === "omarchy" ? (
              <Row
                label={t("settings.shortcuts.superKey")}
                control={
                  <PopupSelect
                    testID="super-key-select"
                    label={t("settings.shortcuts.superKey")}
                    value={settings().superKey}
                    options={SUPER_KEYS}
                    onChange={(v) => setSetting("superKey", v)}
                  />
                }
              />
            ) : null}
          </Card>
        </Section>
      ) : null}
      {showPanels() ? <PanelShortcuts /> : null}
      {groups().map((g) => (
        <Section title={commandGroupLabel(g.group)}>
          <Card>
            {g.list.map((c, i) => (
              <CommandRow c={c} first={i === 0} recording={recording() === c.id} onRecord={() => recording.set(c.id)} onStop={() => recording.set(null)} />
            ))}
          </Card>
        </Section>
      ))}
      {groups().length === 0 && !showPanels() && !showKeymap() ? <Text class="px-2.5 mb-6 text-[13px] text-fg-muted">{t("settings.shortcuts.noMatch")}</Text> : null}
    </View>
  );
}

/** The Shortcuts page's Configuration menu (the title bar's "…"). */
export function shortcutsMenu() {
  const s = settings();
  return Menu.popup([{
    label: t("settings.shortcuts.resetAll"),
    disabled: !Object.keys(s.shortcuts).length && s.inspectorModifier === defaultSettings.inspectorModifier,
    onSelect: () => resetSettings(["shortcuts", "inspectorModifier"]),
  }]);
}
