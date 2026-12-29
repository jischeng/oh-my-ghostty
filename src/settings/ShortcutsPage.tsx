// Settings ▸ Shortcuts: every command by Rex's groups, each with its
// shortcut chip. Pressing a chip records the next keystroke (Escape
// cancels, Backspace clears); a recorded shortcut takes priority over the
// defaults, and Revert returns to them. The filter finds commands by name
// or by key ("ctrl+shift+t").

import { cleanup, computed, platform, signal, Text, View, type KeyEvent } from "nsh";
import { Menu } from "nsh/desktop";
import { bindingsOf, commands, commandsById, inspectorNumbers, KEYMAPS, SUPER_KEYS, type Command, type CommandGroup } from "../state/commands";
import { fuzzy } from "../state/fuzzy";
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
          {overridden() ? <IconButton icon="resetKey" label="Revert to Default" onPress={() => set(undefined)} /> : null}
        </View>
      }
    />
  );
}

// The key belongs to a position, not the name of the plugin in it.
// Cmd+digits (Ctrl+Alt+digits on other platforms) already switch tabs.
const mac = platform.os === "macos";
const modifierLabel: Record<InspectorModifier, string> = {
  alt: mac ? "Option (⌥)" : "Alt", ctrl: mac ? "Control (⌃)" : "Ctrl",
  "alt+shift": mac ? "Shift + Option" : "Alt + Shift",
  "ctrl+shift": mac ? "Control + Shift" : "Ctrl + Shift",
  "cmd+alt": "Option + Command", off: "Off",
};
const modifiers = inspectorModifiers.filter(key => mac || key !== "cmd+alt")
  .map(value => ({ value, label: modifierLabel[value] }));

function PanelShortcuts() {
  const toggle = commandsById.get("view.toggleInspector")!;
  const hint = () => {
    const slots = inspectorNumbers();
    if (!slots.length) return "Enable a panel in Plugins to use number shortcuts.";
    if (settings().inspectorModifier === "off") return "Switch using the sidebar tabs or the View menu.";
    const free = slots.filter(slot => !slot.conflict);
    return free.length ? free.map(slot => `${shortcutLabel(slot.key)} ${slot.label}`).join("   ·   ") : "These numbers are already in use.";
  };
  const note = () => {
    const slots = inspectorNumbers();
    if (!slots.length) return undefined;
    const taken = slots.filter(slot => slot.conflict);
    if (taken.length) return taken.map(slot => `${shortcutLabel(slot.key)} is used by ${slot.conflict}.`).join(" ");
    const key = shortcutLabel(current(toggle)[0]);
    return "Drag the panel tabs to reorder them." + (key ? ` ${key} toggles the right sidebar.` : "");
  };
  return (
    <Section title="Right Sidebar" footnote={note()}>
      <Card>
        <Row first testID="inspector-number-shortcuts" label="Switch panels by number" description={hint()}
          control={<PopupSelect testID="inspector-modifier" label="Panel number modifier"
            disabled={!inspectorNumbers().length} value={settings().inspectorModifier} options={modifiers}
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
    return !q || fuzzy(q, c.title) || current(c).some(k => k.toLowerCase() === q || shortcutLabel(k)?.toLowerCase() === q);
  };
  const isPanel = (c: Command) => c.inspectorPanel || c.id === "view.toggleInspector";
  const showPanels = computed(() => !query() || "right sidebar inspector switch panels by number modifier".includes(query()) ||
    modifierLabel[settings().inspectorModifier].toLowerCase().includes(query()) ||
    commands.some(c => isPanel(c) && matches(c)));
  const showKeymap = computed(() => !query() || "keymap default omarchy super key".includes(query()));
  // Leaving the page mid-recording gives the app its shortcuts back.
  cleanup(() => recording.set(null));
  const groups = computed(() => GROUP_ORDER.map(group => ({
    group, list: commands.filter(c => c.group === group && !isPanel(c) && matches(c)),
  })).filter(g => g.list.length));
  return (
    <View testID="page-shortcuts">
      <SearchField placeholder="Filter Shortcuts..." label="Filter Shortcuts" value={filter()} onChange={(v) => filter.set(v)} testID="shortcuts-filter" />
      <View class="mt-1.5 mb-5">
        <Footnote text="A shortcut recorded here takes priority over the defaults. Search for a key, such as ctrl+shift+t, to see everything bound to it. The first result is the one the key performs." />
      </View>
      {showKeymap() ? (
        <Section
          title="Keymap"
          footnote={
            settings().keymap === "omarchy"
              ? "Omarchy's Super keys for panes (its windows) and tabs (its workspaces): Super+Enter splits, Super+W closes, Super+arrows move focus, Super+F finds, Super+O zooms the pane, Super+T and Super+N open a tab and a session, Super+1–9 go to a tab. Everything else keeps its Default key. " + (platform.os === "linux" ? "With Super itself, OMG takes the Super keys from Omarchy while an OMG window is focused; Omarchy has them back in every other window. " : "") + "Super can be Alt, Ctrl, Shift or Ctrl+Shift instead, to leave the Super keys to the system; the stand-in then takes those keys from the shell."
              : "Omarchy uses Omarchy's Super keys for panes (its windows) and tabs (its workspaces). Everything else keeps its Default key."
          }
        >
          <Card>
            <Row
              first
              label="Keymap"
              control={
                <PopupSelect
                  testID="keymap-select"
                  label="Keymap"
                  value={settings().keymap}
                  options={KEYMAPS.map((k) => ({ value: k.id, label: k.name }))}
                  onChange={(v) => setSetting("keymap", v)}
                />
              }
            />
            {settings().keymap === "omarchy" ? (
              <Row
                label="Super key"
                control={
                  <PopupSelect
                    testID="super-key-select"
                    label="Super key"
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
        <Section title={g.group}>
          <Card>
            {g.list.map((c, i) => (
              <CommandRow c={c} first={i === 0} recording={recording() === c.id} onRecord={() => recording.set(c.id)} onStop={() => recording.set(null)} />
            ))}
          </Card>
        </Section>
      ))}
      {groups().length === 0 && !showPanels() && !showKeymap() ? <Text class="px-2.5 mb-6 text-[13px] text-fg-muted">No shortcuts match.</Text> : null}
    </View>
  );
}

/** The Shortcuts page's Configuration menu (the title bar's "…"). */
export function shortcutsMenu() {
  const s = settings();
  return Menu.popup([{
    label: "Reset All Shortcuts",
    disabled: !Object.keys(s.shortcuts).length && s.inspectorModifier === defaultSettings.inspectorModifier,
    onSelect: () => resetSettings(["shortcuts", "inspectorModifier"]),
  }]);
}
