import { cleanup, computed, Scroll, signal, Text, View, type JSX } from "nsh";
import { bottomPanels, builtins, enabled, panels, preferredPanel, selectedPanel, visiblePanel, type BuiltIn } from "../extensions/builtins";
import { InspectorButton, WorkspaceButtonsInset } from "./InspectorButton";
import { bottomPanelFocused, editorOpen, windowMaximized } from "../state/ui";
import { IconButton, Segmented, size, WindowControls } from "../ui";
import { EditorHost } from "../extensions/editor";
import { settings, setSetting } from "../state/settings";
import { beginInspectorResize, defaultInspectorWidth, endInspectorResize, inspectorWidth, moveInspectorResize, setInspectorVisible } from "./state";

/** Quick Input and other bottom panels live with the session controls. */
export function ExtensionButtons(props: { hint: (id: string) => string }) {
  return (
    <>
      {bottomPanels.map(ext => (
        <If when={enabled(ext)}>
          <IconButton variant="toolbar" icon={ext.bottom!.icon} testID={`${ext.id}-toggle`} label={props.hint(ext.bottom!.command)}
            disabled={editorOpen()} pressed={ext.bottom!.visible()} onPress={ext.bottom!.toggle} />
        </If>
      ))}
    </>
  );
}

function InspectorHeader(props: { inset: number; width: number }) {
  const options = computed(() => panels().map(p => ({ value: p.id, label: p.inspector!.label })));
  // In a narrow docked Inspector, put the tabs below the caption buttons.
  const stacked = () => props.inset > 0 && props.width - props.inset < 32 + options().length * 64;
  return (
    <View class="h-10 flex-row items-center pl-3 pr-2 gap-2"
      style={{ height: props.inset && !stacked() ? size.paneHeader + 2 : 40, marginTop: stacked() ? size.paneHeader : 0, marginRight: stacked() ? 0 : props.inset }}>
      {options().length > 1 ? (
        <Segmented label="Inspector" testID="inspector-tabs" value={settings().inspectorTab}
          options={options()} onChange={id => setSetting("inspectorTab", id)} />
      ) : (
        <Text class="text-[13px] font-semibold text-foreground">{selectedPanel()?.inspector?.label}</Text>
      )}
      <View class="flex-1" />
      {props.inset === 0 ? (
        <IconButton testID={`${settings().inspectorTab}-close`} focusable={!bottomPanelFocused()} icon="close" label="Close Inspector"
          onPress={() => setInspectorVisible(false)} />
      ) : null}
    </View>
  );
}

function BottomPanel(props: { ext: BuiltIn }) {
  return props.ext.bottom!.render();
}

/** The host owns layout and focus. Only mount a provider while visible. */
export function InspectorHost(props: { children?: JSX.Element; titleBar?: boolean; windowControls?: boolean }) {
  // Comfortable panes have a one-point border (padding under glass)
  // outside the header. Compact panes start at the window edge.
  const edge = () => settings().paneStyle === "compact" ? 0 : 1;
  const titleBar = () => !!props.titleBar || settings().toolbarBehavior === "hidden";
  const showButton = () => titleBar() && !!preferredPanel() && settings().onboarded &&
    (props.windowControls || settings().paneHeaderBehavior !== "hidden");
  const top = () => titleBar() ? size.paneHeader + edge() : 0;
  const bodyHeight = signal(0);
  const room = signal(0);
  const bottomHeight = signal(0);
  // Leave space for the terminal and its title bar. Overlay in narrow windows.
  const overlay = computed(() => room() < 600);
  // Pin the controls to the workspace, even when the inspector opens.
  // Reserve their actual width on whichever side is underneath them.
  const buttonsWidth = signal(0);
  const docked = () => !!visiblePanel() && !overlay();
  const paneInset = () => docked() ? 0 : buttonsWidth();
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
        <WorkspaceButtonsInset.Provider value={paneInset}>{props.children}</WorkspaceButtonsInset.Provider>
        <View onLayout={e => bottomHeight.set(e.bounds.size.height)}>
          {bottomPanels.map(ext => (
            <If when={enabled(ext)}><BottomPanel ext={ext} /></If>
          ))}
        </View>
      </View>
      {visiblePanel() ? (
        <View
          testID="inspector"
          class={`overflow-hidden bg-chrome border-l border-pane-border ${overlay() ? "absolute right-0" : ""}`}
          style={{ width: width(), top: overlay() ? top() : undefined, bottom: overlay() ? bottomHeight() : undefined }}
        >
          <InspectorHeader inset={docked() ? buttonsWidth() : 0} width={width()} />
          {/* Keep the provider mounted while the composer grows. A very
              short overlay can scroll its controls below the fixed header. */}
          <Scroll class="flex-1" onLayout={e => bodyHeight.set(e.bounds.size.height)}>
            <View style={{ height: Math.max(bodyHeight(), 210) }}>
              {builtins.filter(ext => ext.inspector).map(ext => (
                <If when={visiblePanel() === ext}>{() => ext.inspector!.render()}</If>
              ))}
            </View>
          </Scroll>
          <View
            testID="inspector-resize"
            focusable={false}
            class="absolute top-0 bottom-0 left-0 w-[5px] hover:bg-primary"
            style={{ cursor: "col-resize" }}
            onPressDown={(e) => beginInspectorResize(e.pagePosition.x, width(), maxWidth())}
            onPanEnd={(e) => endInspectorResize(e.translation.x, e.cancelled)}
            onPress={(e) => { if (e.clickCount === 2) setSetting("inspectorWidth", defaultInspectorWidth); }}
          />
        </View>
      ) : null}
      <EditorHost top={top()} />
      <View class={`absolute right-0 flex-row items-center ${props.windowControls && room() < 600 ? "bg-chrome rounded-(--radius-field)" : ""}`} testID="workspace-buttons"
        style={{ top: edge() }} onLayout={e => buttonsWidth.set(e.bounds.size.width)}>
        {showButton() ? (
          <View class="justify-center pr-2" style={{ height: size.paneHeader }}>
            <InspectorButton replacesClose={docked()} />
          </View>
        ) : null}
        {props.windowControls ? <WindowControls maximized={windowMaximized()} height={size.paneHeader} /> : null}
      </View>
    </View>
  );
}
