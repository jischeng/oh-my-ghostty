import { cleanup, computed, effect, keymap, signal, untracked, View, type JSX } from "nsh";
import { focusedPaneId } from "../nex/client";
import { inPaneView, visibleView } from "../extensions/pane";
import { panePanels, bottomPanels, builtins, enabled, movePanel, panels, preferredPanel, selectedPanel, visiblePanel, type BuiltIn } from "../extensions/builtins";
import { InspectorButton, WorkspaceButtonsInset } from "./InspectorButton";
import { bottomPanelFocused, confirmClose, dialogsOpen, editorOpen, find, windowFocused, windowMaximized, workspaceInputCovered } from "../state/ui";
import { color, frosted, glassOn, IconButton, InspectorGrip, InspectorHeader, inspectorLayout, paneGlassEdge, PreserveInputFocus, shadow, shortcutLabel, sidebarBevel, size, WindowControls, WorkspaceHeader } from "../ui";
import { createDrawerMotion, drawerAnimationsReady, SidebarDrawer } from "../ui/sidebar-drawer";
import { EditorHost } from "../extensions/editor";
import { inspectorNumbers } from "../state/commands";
import { settings, setSetting } from "../state/settings";
import { beginInspectorResize, defaultInspectorWidth, endInspectorResize, inspectorWidth, moveInspectorResize, setInspectorVisible } from "./state";

/** Quick Input and other bottom panels live with the session controls. */
export function ExtensionButtons(props: { hint: (id: string) => string; above?: boolean; right?: boolean }) {
  return (
    <>
      {panePanels.map(ext => (
        <If when={enabled(ext)}>
          <IconButton variant="toolbar" icon={ext.pane!.icon} testID={ext.id + "-toggle"} label={props.hint(ext.pane!.command)}
            hintSide={props.above ? "bottom" : "top"} hintAlign={props.right ? "end" : "start"}
            disabled={editorOpen()} pressed={ext.pane!.visible()} onPress={ext.pane!.toggle} />
        </If>
      ))}
      {bottomPanels.map(ext => (
        <If when={enabled(ext)}>
          <IconButton variant="toolbar" icon={ext.bottom!.icon} testID={`${ext.id}-toggle`} label={props.hint(ext.bottom!.command)}
            hintSide={props.above ? "bottom" : "top"} hintAlign={props.right ? "end" : "start"}
            disabled={editorOpen() || inPaneView()} pressed={ext.bottom!.visible()} onPress={ext.bottom!.toggle} />
        </If>
      ))}
    </>
  );
}

function BottomPanel(props: { ext: BuiltIn }) {
  return props.ext.bottom!.render();
}

/** The host owns layout and focus. Only mount a provider while visible. */
export function InspectorHost(props: { children?: JSX.Element; titleBar?: boolean; leadingInset?: number; windowControls?: boolean }) {
  const options = computed(() => panels().map((p, i) => {
    const number = inspectorNumbers()[i];
    return { value: p.id, label: p.inspector!.label, icon: p.inspector!.icon,
      shortcut: number && !number.conflict ? shortcutLabel(number.key) ?? undefined : undefined };
  }));
  // Comfortable panes have a one-point border (padding under glass)
  // outside the header. Compact panes start at the window edge.
  const edge = () => settings().paneStyle === "compact" ? 0 : 1;
  const titleBar = () => !!props.titleBar || settings().toolbarBehavior === "hidden";
  const showButton = () => !(editorOpen() && overlay()) && titleBar() && !!preferredPanel() && settings().onboarded &&
    (props.windowControls || settings().paneHeaderBehavior !== "hidden");
  const top = () => titleBar() ? size.paneHeader + edge() : 0;
  const room = signal(0);
  const bottomHeight = signal(0);
  const resizing = signal(false);
  // Leave space for the terminal and its title bar. Overlay in narrow windows.
  const overlay = computed(() => room() < 600);
  // One Escape owner for the workspace. Focused tools, previews and dialogs
  // handle their own keys. A floating drawer covers the foreground pane,
  // while a docked inspector stays open beside it.
  effect(() => {
    if (!windowFocused() || workspaceInputCovered() || dialogsOpen() || confirmClose()) return;
    const id = focusedPaneId();
    const view = id == null ? undefined : visibleView(id);
    if (view?.composing()) return;
    const floating = overlay() && !!visiblePanel();
    if (!floating && !view) return;
    cleanup(keymap.bind("escape", () => {
      if (floating) setInspectorVisible(false);
      else view?.dismiss("escape");
    }, { when: "always", overFocused: true }));
  });

  // Pin the controls to the workspace, even when the inspector opens.
  // Reserve their actual width on whichever side is underneath them.
  const buttonsWidth = signal(0);
  const maxWidth = () => Math.max(0, room() - (overlay() ? 0 : 320));
  const width = computed(() => Math.min(inspectorWidth(), maxWidth()));
  const drawer = createDrawerMotion({
    open: () => !!visiblePanel(),
    targetWidth: width,
    resizing,
    animate: () => room() > 0 && drawerAnimationsReady() && !!selectedPanel(),
  });
  // Keep the closing panel's content visible until its exit slide finishes
  // (unless its extension was disabled), then unmount cleanly so zero
  // background polling survives closure.
  let lastPanel: BuiltIn | undefined = untracked(visiblePanel);
  const activePanel = computed(() => {
    const current = visiblePanel();
    if (current) {
      lastPanel = current;
      return current;
    }
    if (!drawer.mounted()) {
      lastPanel = undefined;
      return undefined;
    }
    return lastPanel && enabled(lastPanel) ? lastPanel : undefined;
  });
  const docked = () => !!visiblePanel() && !overlay();
  const dockedMounted = () => drawer.mounted() && !overlay();
  const paneInset = () => (drawer.expanded() && !overlay() ? 0 : buttonsWidth());
  const header = { leading: () => props.leadingInset ?? 0, trailing: paneInset, draggable: titleBar };
  const compact = computed(() => settings().paneStyle === "compact");
  const surfaceWidthHint = computed(() => Math.max(0, width() - (compact() || overlay() ? 0 : size.paneInset)));
  // Mirror the left sidebar's material when docked (transparent over the
  // window's Liquid Glass ground or clean Classic chrome with zero double-box
  // borders); float on frosted panel glass when overlaying the terminal.
  const surfaceClass = computed(() => {
    if (overlay()) {
      if (glassOn()) {
        return `flex-1 overflow-hidden ${compact() ? "border-l border-pane-border" : "rounded-(--radius-pane)"}`;
      }
      return `flex-1 overflow-hidden bg-panel border-panel-border ${compact() ? "border-l" : "border rounded-(--radius-pane)"}`;
    }
    if (glassOn()) return "flex-1 overflow-hidden";
    return `flex-1 overflow-hidden bg-chrome ${compact() ? "border-l border-separator" : ""}`;
  });
  const surfaceStyle = computed(() => {
    if (overlay()) {
      return glassOn()
        ? {
            ...frosted(color("panel"), "popover"),
            boxShadow: compact() ? shadow.glass : `${paneGlassEdge()}, ${shadow.panel}`,
          }
        : { boxShadow: shadow.panel };
    }
    return compact() ? undefined : { paddingTop: edge() };
  });
  cleanup(() => {
    resizing.set(false);
    endInspectorResize(undefined, true);
  });
  return (
    <View
      class="flex-1 flex-row overflow-hidden"
      testID="inspector-host"
      onLayout={(e) => room.set(e.bounds.size.width)}
      onMouseMove={(e) => moveInspectorResize(e.pagePosition.x)}
      onMouseUp={() => {
        resizing.set(false);
        endInspectorResize();
      }}
    >
      <View class="flex-1" testID="inspector-content">
        <WorkspaceButtonsInset.Provider value={paneInset}>{props.children}</WorkspaceButtonsInset.Provider>
        <View onLayout={e => bottomHeight.set(e.bounds.size.height)}>
          {bottomPanels.map(ext => (
            <If when={enabled(ext) && !inPaneView()}><BottomPanel ext={ext} /></If>
          ))}
        </View>
        <WorkspaceHeader.Provider value={header}>
          <EditorHost />
        </WorkspaceHeader.Provider>
      </View>
      <If when={drawer.mounted()}>
        <SidebarDrawer
          edge="right"
          testID="inspector"
          width={drawer.width()}
          contentWidth={width()}
          class={overlay() ? "absolute right-0" : undefined}
          style={{
            // Temporarily uncover terminal Find without destroying a tree,
            // filter or scroll position. Docked panels can stay in place.
            display: overlay() && (find() || editorOpen()) ? "none" : "flex",
            top: overlay() ? top() : undefined,
            bottom: overlay() ? bottomHeight() : undefined,
          }}
          contentStyle={{
            paddingLeft: compact() || overlay() ? 0 : size.paneInset,
          }}
        >
          <PreserveInputFocus.Provider value={bottomPanelFocused}>
            <View testID="inspector-surface" class={surfaceClass()} style={surfaceStyle()}>
              <InspectorHeader
                inset={dockedMounted() ? buttonsWidth() : 0}
                widthHint={surfaceWidthHint()}
                options={options()}
                value={settings().inspectorTab}
                onMove={movePanel}
                onReset={settings().inspectorOrder.length ? () => setSetting("inspectorOrder", []) : undefined}
                onChange={id => setSetting("inspectorTab", id)}
                onClose={() => setInspectorVisible(false)}
              />
              <View class="flex-1 min-h-0">
                {builtins.filter(ext => ext.inspector).map(ext => (
                  <If when={activePanel() === ext}>{() => ext.inspector!.render()}</If>
                ))}
              </View>
              {compact() && dockedMounted() && glassOn() ? (
                <View class="absolute top-0 bottom-0 left-0 w-[2px] flex-row" style={{ pointerEvents: "none" }}>
                  <View class="w-px h-full" style={{ backgroundColor: sidebarBevel().outer }} />
                  <View class="w-px h-full" style={{ backgroundColor: sidebarBevel().inner }} />
                </View>
              ) : null}
            </View>
          </PreserveInputFocus.Provider>
          <View
            testID="inspector-resize"
            focusable={false}
            class="group absolute top-0 bottom-0 left-0 w-2 items-center justify-center"
            style={{ cursor: "col-resize" }}
            onPressDown={(e) => {
              resizing.set(true);
              beginInspectorResize(e.pagePosition.x, width(), maxWidth());
            }}
            onPanEnd={(e) => {
              resizing.set(false);
              endInspectorResize(e.translation.x, e.cancelled);
            }}
            onPress={(e) => { if (e.clickCount === 2) setSetting("inspectorWidth", defaultInspectorWidth); }}
          >
            <InspectorGrip testID="inspector-grip" />
          </View>
        </SidebarDrawer>
      </If>
      <View class={`absolute right-0 flex-row items-center ${props.windowControls && room() < 600 ? "bg-chrome rounded-(--radius-field)" : ""}`} testID="workspace-buttons"
        style={{ top: edge() }} onLayout={e => buttonsWidth.set(e.bounds.size.width)}>
        {showButton() ? (
          <View class="justify-center" style={{ height: size.paneHeader, paddingRight: props.windowControls ? 8 : inspectorLayout.toggleInset }}>
            <InspectorButton replacesClose={docked()} />
          </View>
        ) : null}
        {props.windowControls ? <WindowControls maximized={windowMaximized()} height={size.paneHeader} /> : null}
      </View>
    </View>
  );
}
