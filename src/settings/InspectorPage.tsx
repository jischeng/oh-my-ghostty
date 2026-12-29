import { platform, View } from "nsh";
import { enabled, movePanel, orderedPanels, toggleBuiltIn } from "../extensions/builtins";
import { bindingsOf, commandsById } from "../state/commands";
import { setSetting, settings } from "../state/settings";
import { Button, Card, Icon, IconButton, Keycap, Row, Section, shortcutLabel, Switch } from "../ui";

export function InspectorPage() {
  const numbered = () => platform.os === "macos" &&
    !(settings().keymap === "omarchy" && settings().superKey === "alt");
  return (
    <View testID="page-inspector">
      <Section title="Panels"
        trailing={<Button label="Reset Order" size="sm" testID="inspector-reset"
          disabled={!settings().inspectorOrder.length} onPress={() => setSetting("inspectorOrder", [])} />}
        footnote={numbered()
          ? "Option–number follows the order of enabled panels. Press the same shortcut again to close the sidebar. You can change bindings in Shortcuts."
          : "Enabled panels appear from left to right in this order. You can change their shortcuts in Shortcuts."}>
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
                      {key() ? <Keycap label={key()!} /> : null}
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
    </View>
  );
}
