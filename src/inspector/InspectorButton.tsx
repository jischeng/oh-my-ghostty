import { context } from "nsh";
import { preferredPanel, toggleRightSidebar, visiblePanel } from "../extensions/builtins";
import { bindingsOf, commandsById } from "../state/commands";
import { bottomPanelFocused } from "../state/ui";
import { IconButton, shortcutLabel } from "../ui";

/** The part of the pane headers covered by the shared title bar controls. */
export const WorkspaceButtonsInset = context<() => number>(() => 0);

/** Same glyph and position regardless of which tool was used last. */
export function InspectorButton(props: { toolbar?: boolean; replacesClose?: boolean }) {
  const label = () => {
    const key = shortcutLabel(bindingsOf(commandsById.get("view.toggleInspector")!)[0]);
    const action = visiblePanel() ? "Hide Right Sidebar" : "Show Right Sidebar";
    return key ? `${action} (${key})` : action;
  };
  return (
    <If when={preferredPanel()}>
      {ext => (
        <IconButton variant={props.toolbar ? "toolbar" : "pane"} focusable={!bottomPanelFocused()}
          icon="sidebarRight" hintSide="bottom" hintAlign="end" size={props.toolbar ? 16 : 14}
          testID={`${ext().id}-${props.replacesClose ? "close" : "toggle"}`}
          label={label()} pressed={!!visiblePanel()} onPress={toggleRightSidebar} />
      )}
    </If>
  );
}
