import { cleanup, platform, Text, View } from "nsh";
import { enabled, movePanel, orderedPanels, toggleBuiltIn } from "../extensions/builtins";
import { bindingsOf, commandsById } from "../state/commands";
import { setSetting, settings } from "../state/settings";
import { recordingShortcut } from "../state/ui";
import { Button, Card, Icon, IconButton, Row, Section, shortcutLabel, Switch } from "../ui";
import { CommandRow } from "./ShortcutsPage";

export function InspectorPage() {
  const toggle = commandsById.get("view.toggleInspector")!;
  cleanup(() => recordingShortcut.set(null));
  const numbered = () => platform.os === "macos" &&
    !(settings().keymap === "omarchy" && settings().superKey === "alt");
  return (
    <View testID="page-inspector">
      <Section title="Panels"
        trailing={<Button label="Reset Order" size="sm" testID="inspector-reset"
          disabled={!settings().inspectorOrder.length} onPress={() => setSetting("inspectorOrder", [])} />}
        footnote={numbered()
          ? "Option–number follows the order of enabled panels. Press the same shortcut again to close the sidebar."
          : "Enabled panels appear from left to right in this order. Change individual shortcuts in Shortcuts."}>
        <Card>
          <Each of={orderedPanels()} key={ext => ext.id}>
            {(item, index) => {
              const ext = item();
              const panel = ext.inspector!;
              const key = () => enabled(ext) ? shortcutLabel(bindingsOf(commandsById.get(panel.command)!)[0]) : null;
              return (
                <Row first={index() === 0} label={ext.title} testID={`inspector-row-${ext.id}`}
                  icon={<Icon name={panel.icon} tone="fg-secondary" size={15} />}
                  control={
                    <View class="flex-row items-center gap-2">
                      {key() ? <Text class="text-[13px] font-medium text-fg-secondary">{key()}</Text> : null}
                      <View class="flex-row items-center">
                        <IconButton icon="chevronUp" label={`Move ${panel.label} up`} disabled={index() === 0}
                          testID={`inspector-up-${ext.id}`} onPress={() => movePanel(ext.id, -1)} />
                        <IconButton icon="chevronDown" label={`Move ${panel.label} down`} disabled={index() === orderedPanels().length - 1}
                          testID={`inspector-down-${ext.id}`} onPress={() => movePanel(ext.id, 1)} />
                      </View>
                      <Switch testID={`inspector-enabled-${ext.id}`} label={`Enable ${ext.title}`}
                        checked={enabled(ext)} onChange={on => toggleBuiltIn(ext, on)} />
                    </View>
                  } />
              );
            }}
          </Each>
        </Card>
      </Section>
      {toggle.available?.() ? (
        <Section title="Keyboard Shortcut" footnote="Reopens the last panel you used.">
          <Card>
            <CommandRow first c={toggle} recording={recordingShortcut() === toggle.id}
              onRecord={() => recordingShortcut.set(toggle.id)} onStop={() => recordingShortcut.set(null)} />
          </Card>
        </Section>
      ) : null}
    </View>
  );
}
