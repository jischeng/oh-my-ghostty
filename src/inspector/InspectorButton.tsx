import { context } from "nsh";
import { preferredPanel, toggleRightSidebar, visiblePanel } from "../extensions/builtins";
import { bindingsOf, commandsById } from "../state/commands";
import { t } from "../state/i18n";
import { bottomPanelFocused } from "../state/ui";
import { IconButton, shortcutLabel } from "../ui";
import { InspectorIconButton } from "../ui/inspector";

/** The part of the pane headers covered by the shared title bar controls. */
export const WorkspaceButtonsInset = context<() => number>(() => 0);

/** Same glyph and position regardless of which tool was used last. Matches
 * Row 1's uniform 28×28 borderless icon button geometry when docked/floating. */
export function InspectorButton(props: { toolbar?: boolean; replacesClose?: boolean }) {
  const label = () => {
    const key = shortcutLabel(bindingsOf(commandsById.get("view.toggleInspector")!)[0]);
    const action = visiblePanel() ? t("menu.hideRightSidebar") : t("menu.showRightSidebar");
    return key ? `${action} (${key})` : action;
  };
  return (
    <If when={preferredPanel()}>
      {ext => (
        props.toolbar ? (
          <IconButton variant="toolbar" focusable={!bottomPanelFocused()}
            icon="sidebarRight" hintSide="bottom" hintAlign="end" size={16}
            testID={`${ext().id}-${props.replacesClose ? "close" : "toggle"}`}
            label={label()} pressed={!!visiblePanel()} onPress={toggleRightSidebar} />
        ) : (
          <InspectorIconButton focusable={!bottomPanelFocused()}
            icon="sidebarRight" hintSide="bottom" hintAlign="end" size={15}
            testID={`${ext().id}-${props.replacesClose ? "close" : "toggle"}`}
            label={label()} onPress={toggleRightSidebar} />
        )
      )}
    </If>
  );
}
