// Read-only right-click context menu for OMG 1.0's Files Inspector.
//
// Styled natively with Nex's `PanelFrame`, `PanelRow`, and `PanelSeparator`
// primitives (`src/ui/panel.tsx`), clamped strictly inside the panel bounds so
// it never clips in narrow 220px panels and renders cleanly in Dark, Light,
// and Glass themes across headless and GTK4/macOS windows.
//
// Strictly read-only v1: NO delete, move, or rename items.

import { View, type Point } from "nsh";
import { PanelFrame, PanelRow, PanelSeparator, type IconName } from "../../ui";
import { t } from "../../state/i18n";
import type { FileEntry } from "./types";

export type FileContextActionId =
  | "open"
  | "toggle"
  | "copyPath"
  | "copyRelativePath"
  | "copyName"
  | "insertPath";

export interface FileContextMenuItem {
  readonly id: FileContextActionId;
  readonly label: string;
  readonly icon: IconName;
  readonly testID: string;
  readonly separatorBefore?: boolean;
}

export interface FileContextMenuTarget {
  readonly entry: FileEntry;
  readonly isExpanded: boolean;
  /** Pointer coordinates in window/page space (`e.pagePosition`). */
  readonly at: Point;
}

export function buildContextMenuItems(
  entry: FileEntry,
  isExpanded: boolean,
): readonly FileContextMenuItem[] {
  const primary: FileContextMenuItem = entry.isDirectory
    ? {
        id: "toggle",
        label: isExpanded ? t("ext.files.collapse") : t("ext.files.expand"),
        icon: isExpanded ? "chevronDown" : "chevronRight",
        testID: "files-menu-toggle",
      }
    : {
        id: "open",
        label: t("ext.files.openFile"),
        icon: "externalLink",
        testID: "files-menu-open",
      };

  return [
    primary,
    {
      id: "copyPath",
      label: t("ext.files.copyPath"),
      icon: "copy",
      testID: "files-menu-copy-path",
      separatorBefore: true,
    },
    {
      id: "copyRelativePath",
      label: t("ext.files.copyRelativePath"),
      icon: "copyPlus",
      testID: "files-menu-copy-relative",
    },
    {
      id: "copyName",
      label: t("ext.files.copyName"),
      icon: "file",
      testID: "files-menu-copy-name",
    },
    {
      id: "insertPath",
      label: t("ext.files.insertPath"),
      icon: "terminal",
      testID: "files-menu-insert-path",
      separatorBefore: true,
    },
  ];
}

const MENU_ROW_HEIGHT = 28;
const MENU_SEPARATOR_HEIGHT = 9;
const MENU_CHROME_PADDING = 14;
const MENU_EDGE_MARGIN = 6;

export interface FileContextMenuProps {
  readonly target: FileContextMenuTarget;
  readonly activeIndex: number;
  readonly panelBounds: { x: number; y: number; width: number; height: number };
  readonly onHoverIndex: (index: number) => void;
  readonly onAction: (action: FileContextActionId) => void;
  readonly onDismiss: () => void;
}

export function FileContextMenu(props: FileContextMenuProps) {
  const items = () =>
    buildContextMenuItems(props.target.entry, props.target.isExpanded);

  const menuWidth = () => {
    const pw = props.panelBounds.width;
    if (pw <= 0) return 236;
    return Math.min(244, Math.max(168, pw - MENU_EDGE_MARGIN * 2));
  };

  const menuHeight = () => {
    const list = items();
    const sepCount = list.filter((item) => item.separatorBefore).length;
    return (
      list.length * MENU_ROW_HEIGHT +
      sepCount * MENU_SEPARATOR_HEIGHT +
      MENU_CHROME_PADDING
    );
  };

  const position = () => {
    const bounds = props.panelBounds;
    const rawX = props.target.at.x - bounds.x;
    const rawY = props.target.at.y - bounds.y;
    const w = menuWidth();
    const h = menuHeight();

    const maxLeft = Math.max(MENU_EDGE_MARGIN, bounds.width - w - MENU_EDGE_MARGIN);
    const maxTop = Math.max(MENU_EDGE_MARGIN, bounds.height - h - MENU_EDGE_MARGIN);

    const left =
      bounds.width > 0
        ? Math.max(MENU_EDGE_MARGIN, Math.min(rawX, maxLeft))
        : MENU_EDGE_MARGIN;
    const top =
      bounds.height > 0
        ? Math.max(MENU_EDGE_MARGIN, Math.min(rawY, maxTop))
        : MENU_EDGE_MARGIN;

    return { left, top };
  };

  return (
    <View testID="files-context-menu-layer" class="absolute inset-0">
      {/* Transparent backdrop dismisses on click or secondary-click outside */}
      <View
        testID="files-context-menu-backdrop"
        class="absolute inset-0"
        onPress={props.onDismiss}
        onContextMenu={props.onDismiss}
      />
      <View
        class="absolute"
        style={{ left: position().left, top: position().top }}
      >
        <PanelFrame
          testID="files-context-menu"
          width={menuWidth()}
          enter="zoomIn"
          elevation="popover"
          radius={10}
        >
          <View role="menu" accessibilityLabel="File actions">
            {items().map((item, idx) => (
              <View>
                <If when={item.separatorBefore}>
                  <PanelSeparator />
                </If>
                <PanelRow
                  testID={item.testID}
                  label={item.label}
                  icon={item.icon}
                  height={MENU_ROW_HEIGHT}
                  selected={props.activeIndex === idx}
                  onHover={() => props.onHoverIndex(idx)}
                  onPress={() => props.onAction(item.id)}
                />
              </View>
            ))}
          </View>
        </PanelFrame>
      </View>
    </View>
  );
}
