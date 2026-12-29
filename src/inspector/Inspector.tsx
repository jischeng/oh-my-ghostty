import { cleanup, computed, Scroll, signal, Text, View, type JSX } from "nsh";
import { bottomPanels, builtins, enabled, panels, selectedPanel, visiblePanel, type BuiltIn } from "../extensions/builtins";
import { bottomPanelFocused, editorOpen } from "../state/ui";
import { Icon, IconButton, InspectorGrip, InspectorTabs, PreserveInputFocus, size } from "../ui";
import { EditorHost } from "../extensions/editor";
import { settings, setSetting } from "../state/settings";
import { beginInspectorResize, defaultInspectorWidth, endInspectorResize, inspectorWidth, moveInspectorResize, setInspectorVisible, toggleInspector } from "./state";

/** One Inspector toggle follows the last choice. Commands can still
 * select Git or Quota directly while another panel is already open. */
export function ExtensionButtons(props: { hint: (id: string) => string; above?: boolean; right?: boolean }) {
  const preferred = computed(() => selectedPanel() ?? panels()[0]);
  return (
    <>
      {bottomPanels.map(ext => (
        <If when={enabled(ext)}>
          <IconButton variant="toolbar" icon={ext.bottom!.icon} testID={`${ext.id}-toggle`} label={props.hint(ext.bottom!.command)}
            hintSide={props.above ? "bottom" : "top"} hintAlign={props.right ? "end" : "start"}
            disabled={editorOpen()} pressed={ext.bottom!.visible()} onPress={ext.bottom!.toggle} />
        </If>
      ))}
      <If when={preferred()}>
        {ext => (
          <IconButton variant="toolbar" focusable={!bottomPanelFocused()} icon={ext().inspector!.icon} testID={`${ext().id}-toggle`}
            hintSide={props.above ? "bottom" : "top"} hintAlign={props.right ? "end" : "start"}
            label={props.hint(ext().inspector!.command)} pressed={!!visiblePanel()} onPress={() => toggleInspector(ext().id)} />
        )}
      </If>
    </>
  );
}

function InspectorHeader() {
  const options = computed(() => panels().map(p => ({ value: p.id, label: p.inspector!.label, icon: p.inspector!.icon })));
  return (
    <View class="h-10 flex-row items-center px-2 gap-1 border-b border-separator">
      {options().length > 1 ? (
        <InspectorTabs label="Inspector" testID="inspector-tabs" value={settings().inspectorTab}
          options={options()} onChange={id => setSetting("inspectorTab", id)} />
      ) : (
        <View class="pl-1 flex-row items-center gap-1.5">
          <Icon name={selectedPanel()?.inspector?.icon ?? "sidebarRight"} size={14} tone="fg-secondary" />
          <Text class="text-[13px] font-semibold text-foreground">{selectedPanel()?.inspector?.label}</Text>
        </View>
      )}
      <View class="flex-1" />
      <IconButton testID={`${settings().inspectorTab}-close`} variant="pane" hintSide="bottom" hintAlign="end" icon="close" label="Close Inspector"
        onPress={() => setInspectorVisible(false)} />
    </View>
  );
}

function BottomPanel(props: { ext: BuiltIn }) {
  return props.ext.bottom!.render();
}

/** The host owns layout and focus. Only mount a provider while visible. */
export function InspectorHost(props: { children?: JSX.Element; titleBar?: boolean }) {
  // Comfortable panes have a one-point border (padding under glass)
  // outside the header. Compact panes start at the window edge.
  const top = () => props.titleBar ? size.paneHeader + (settings().paneStyle === "compact" ? 0 : 1) : 0;
  const bodyHeight = signal(0);
  const room = signal(0);
  const bottomHeight = signal(0);
  // Leave space for the terminal and its title bar. Overlay in narrow windows.
  const overlay = computed(() => room() < 600);
  const maxWidth = () => Math.max(0, room() - (overlay() ? 0 : 320));
  const width = computed(() => Math.min(inspectorWidth(), maxWidth()));
  const compact = computed(() => settings().paneStyle === "compact");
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
        <View onLayout={e => bottomHeight.set(e.bounds.size.height)}>
          {bottomPanels.map(ext => (
            <If when={enabled(ext)}><BottomPanel ext={ext} /></If>
          ))}
        </View>
      </View>
      <If when={!!visiblePanel()}>
        <View
          testID="inspector"
          class={`overflow-hidden ${overlay() ? "absolute right-0" : ""}`}
          style={{
            width: width(), top: overlay() ? top() : undefined, bottom: overlay() ? bottomHeight() : undefined,
            paddingLeft: compact() || overlay() ? 0 : size.paneInset,
          }}
        >
          <PreserveInputFocus.Provider value={bottomPanelFocused}>
            <View testID="inspector-surface"
              class={`flex-1 overflow-hidden bg-sidebar border-pane-border ${compact() ? "border-l" : "border rounded-(--radius-pane)"}`}>
              <InspectorHeader />
              {/* Keep the provider mounted while the composer grows. A very
                  short overlay can scroll its controls below the fixed header. */}
              <Scroll class="flex-1" onLayout={e => bodyHeight.set(e.bounds.size.height)}>
                <View style={{ height: Math.max(bodyHeight(), 210) }}>
                  {builtins.filter(ext => ext.inspector).map(ext => (
                    <If when={visiblePanel() === ext}>{() => ext.inspector!.render()}</If>
                  ))}
                </View>
              </Scroll>
            </View>
          </PreserveInputFocus.Provider>
          <View
            testID="inspector-resize"
            focusable={false}
            class="group absolute top-0 bottom-0 left-0 w-2 items-center justify-center"
            style={{ cursor: "col-resize" }}
            onPressDown={(e) => beginInspectorResize(e.pagePosition.x, width(), maxWidth())}
            onPanEnd={(e) => endInspectorResize(e.translation.x, e.cancelled)}
            onPress={(e) => { if (e.clickCount === 2) setSetting("inspectorWidth", defaultInspectorWidth); }}
          >
            <InspectorGrip testID="inspector-grip" />
          </View>
        </View>
      </If>
      <EditorHost top={top()} />
    </View>
  );
}
