import { cleanup, computed, signal, Text, View, type JSX } from "nsh";
import { builtins, enabled, panels, selectedPanel, visiblePanel, type BuiltIn } from "../extensions/builtins";
import { quickInput } from "../extensions/quick-input/integration";
import { IconButton, Segmented } from "../ui";
import { EditorHost } from "../extensions/editor";
import { settings, setSetting } from "../state/settings";
import { beginInspectorResize, defaultInspectorWidth, endInspectorResize, inspectorWidth, moveInspectorResize, setInspectorVisible, toggleInspector } from "./state";

/** One Inspector toggle follows the last choice. Commands can still
 * select Git or Quota directly while another panel is already open. */
export function ExtensionButtons(props: { hint: (id: string) => string }) {
  const preferred = computed(() => selectedPanel() ?? panels()[0]);
  return (
    <>
      {settings().quickInputEnabled ? (
        <IconButton variant="toolbar" icon="keyboard" testID="quick-input-toggle" label={props.hint("quickInput.toggle")}
          pressed={quickInput.visible()} onPress={() => quickInput.toggle()} />
      ) : null}
      <If when={preferred()}>
        {ext => (
          <IconButton variant="toolbar" icon={ext().inspector!.icon} testID={`${ext().id}-toggle`}
            label={props.hint(ext().inspector!.command)} pressed={!!visiblePanel()} onPress={() => toggleInspector(ext().id)} />
        )}
      </If>
    </>
  );
}

function InspectorHeader() {
  const options = computed(() => panels().map(p => ({ value: p.id, label: p.inspector!.label })));
  return (
    <View class="h-10 flex-row items-center pl-3 pr-2 gap-2">
      {options().length > 1 ? (
        <Segmented label="Inspector" testID="inspector-tabs" value={settings().inspectorTab}
          options={options()} onChange={id => setSetting("inspectorTab", id)} />
      ) : (
        <Text class="text-[13px] font-semibold text-foreground">{selectedPanel()?.inspector?.label}</Text>
      )}
      <View class="flex-1" />
      <IconButton testID={`${settings().inspectorTab}-close`} icon="close" label="Close Inspector"
        onPress={() => setInspectorVisible(false)} />
    </View>
  );
}

function BottomPanel(props: { ext: BuiltIn }) {
  return props.ext.bottom!();
}

/** The host owns layout and focus. Only mount a provider while visible. */
export function InspectorHost(props: { children?: JSX.Element }) {
  const room = signal(0);
  // Leave space for the terminal and its title bar. Overlay in narrow windows.
  const overlay = computed(() => room() < 600);
  const maxWidth = () => Math.max(0, room() - (overlay() ? 0 : 320));
  const width = computed(() => Math.min(inspectorWidth(), maxWidth()));
  cleanup(() => endInspectorResize(undefined, true));
  return (
    <View
      class="flex-1 flex-row overflow-hidden"
      testID="inspector-host"
      onLayout={(e) => room.set(e.bounds.size.width)}
      onMouseMove={(e) => moveInspectorResize(e.pagePosition.x)}
      onMouseUp={() => endInspectorResize()}
    >
      <View class="flex-1" testID="inspector-content">
        {props.children}
        {builtins.filter(ext => ext.bottom).map(ext => enabled(ext) ? <BottomPanel ext={ext} /> : null)}
      </View>
      {visiblePanel() ? (
        <View
          testID="inspector"
          class={`overflow-hidden bg-chrome border-l border-pane-border ${overlay() ? "absolute right-0 top-0 bottom-0" : ""}`}
          style={{ width: width() }}
        >
          <InspectorHeader />
          {builtins.filter(ext => ext.inspector).map(ext => (
            <If when={visiblePanel() === ext}>{() => ext.inspector!.render()}</If>
          ))}
          <View
            testID="inspector-resize"
            class="absolute top-0 bottom-0 left-0 w-[5px] hover:bg-primary"
            style={{ cursor: "col-resize" }}
            onPressDown={(e) => beginInspectorResize(e.pagePosition.x, width(), maxWidth())}
            onPanEnd={(e) => endInspectorResize(e.translation.x, e.cancelled)}
            onPress={(e) => { if (e.clickCount === 2) setSetting("inspectorWidth", defaultInspectorWidth); }}
          />
        </View>
      ) : null}
      <EditorHost />
    </View>
  );
}
