import { preferredPanel, toggleRightSidebar, visiblePanel } from "../extensions/builtins";
import { bindingsOf, commandsById } from "../state/commands";
import { bottomPanelFocused } from "../state/ui";
import { IconButton, shortcutLabel } from "../ui";

/** A permanent glyph for the right sidebar, independent of its selected
 * tool. In a sidebar layout the top-right pane owns the window chrome. */
export function InspectorButton(props: { toolbar?: boolean }) {
  const label = () => {
    const key = shortcutLabel(bindingsOf(commandsById.get("view.toggleInspector")!)[0]);
    const action = visiblePanel() ? "Hide Right Sidebar" : "Show Right Sidebar";
    return key ? `${action} (${key})` : action;
  };
  return (
    <If when={preferredPanel()}>
      {ext => (
        <IconButton variant={props.toolbar ? "toolbar" : "pane"} focusable={!bottomPanelFocused()}
          icon="sidebarRight" hintSide="bottom" hintAlign="end" size={16} testID={`${ext().id}-toggle`}
          label={label()} pressed={!!visiblePanel()} onPress={toggleRightSidebar} />
      )}
    </If>
  );
}
