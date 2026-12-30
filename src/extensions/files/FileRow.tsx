// Virtualized tree row component for OMG 1.0's Files Inspector.
//
// Designed for `<List estimatedItemSize={FILE_ROW_HEIGHT}>` cell recycling:
// every reactive read stays inside accessors/JSX closures so recycled cells
// update cleanly with zero stale state. Never overflows even in 220px panels.

import { computed, Image, signal, Text, View, type Point } from "nsh";
import { appearance } from "../../state/appearance";
import { color, colorTransition, rowFill, tooltip } from "../../ui";
import { FilesIcon } from "./FilesIcon";
import { gitStatusPresentation, resolveEntryIcon } from "./icons";
import { sanitizeDisplayName } from "./paths";
import type { FlattenedFileRow } from "./types";

export const FILE_ROW_HEIGHT = 26;
// Bound visual indent so deep file extensions and Git status still fit.
const MAX_VISUAL_DEPTH = 8;

function rowTooltip(row: FlattenedFileRow) {
  if (!row.entry) return tooltip(row.message, "top", "end");

  const lines: string[] = [sanitizeDisplayName(row.entry.path)];
  if (row.entry.isSymlink) {
    if (row.entry.symlinkTargetKind === "broken") {
      lines.push(
        row.entry.symlinkTarget
          ? `Broken symlink → ${sanitizeDisplayName(row.entry.symlinkTarget)}`
          : "Broken symlink",
      );
    } else if (row.entry.symlinkTarget) {
      lines.push(`Symlink → ${sanitizeDisplayName(row.entry.symlinkTarget)}`);
    } else {
      lines.push("Symlink");
    }
  }
  if (row.gitStatus) {
    lines.push(`Git: ${gitStatusPresentation(row.gitStatus.kind).label}`);
  } else if (row.gitRollup) {
    const n = row.gitRollup.dirtyCount;
    lines.push(`Git: ${n} ${n === 1 ? "change" : "changes"} inside`);
  }

  return tooltip(lines.join("\n"), "top", "end");
}

/** Single-line filename with search match character emphasis. */
function HighlightedFilename(props: {
  text: string;
  indices: readonly number[];
  selected: boolean;
  dimmed: boolean;
  broken: boolean;
}) {
  const segments = computed(() => {
    const raw = props.text;
    const indices = props.indices;
    if (indices.length === 0) {
      return [{ text: raw, match: false }];
    }
    const set = new Set(indices);
    const out: Array<{ text: string; match: boolean }> = [];
    for (let i = 0; i < raw.length; i++) {
      const match = set.has(i);
      const ch = raw[i]!;
      const prev = out[out.length - 1];
      if (prev && prev.match === match) prev.text += ch;
      else out.push({ text: ch, match });
    }
    return out;
  });

  const baseColor = () => {
    if (props.broken) return "text-destructive";
    if (props.dimmed) return "text-fg-secondary";
    return "text-foreground";
  };

  return (
    <Text
      class={`text-[13px] line-clamp-1 ${baseColor()} ${props.selected ? "font-medium" : ""}`}
      style={{
        flexShrink: 1,
        minWidth: 0,
        numberOfLines: 1,
        textOverflow: "ellipsis-middle",
      }}
    >
      {segments().map((seg) =>
        seg.match ? (
          <Text class="font-semibold text-link">
            {seg.text}
          </Text>
        ) : (
          <Text>{seg.text}</Text>
        ),
      )}
    </Text>
  );
}

export interface FileRowProps {
  readonly row: () => FlattenedFileRow;
  readonly index: () => number;
  readonly panelFocused: () => boolean;
  readonly narrow: () => boolean;
  readonly hasGit?: () => boolean;
  readonly menuTargetPath: () => string | null;
  readonly onActivate: (row: FlattenedFileRow) => void;
  readonly onContextMenu: (row: FlattenedFileRow, at: Point) => void;
}

export function FileRow(props: FileRowProps) {
  const indentStep = () => (props.narrow() ? 8 : 14);
  const clampedDepth = () => Math.min(props.row().depth, MAX_VISUAL_DEPTH);
  const indentPx = () => clampedDepth() * indentStep();

  const hovered = signal(false);
  const isSelected = () => props.row().isSelected;
  const isStrongSelection = () => isSelected() && props.panelFocused();
  const isMenuTarget = () =>
    !isSelected() && props.menuTargetPath() === props.row().path && props.row().rowKind === "entry";

  const guideDepths = () => {
    const count = clampedDepth();
    const list: number[] = [];
    for (let i = 0; i < count; i++) list.push(i);
    return list;
  };

  const rowBackground = () => {
    if (isSelected()) return rowFill(strongSel(), true);
    if (isMenuTarget()) return rowFill(false, true);
    return rowFill(false, hovered());
  };
  const strongSel = () => isStrongSelection();

  return (
    <View class="px-1 w-full min-w-0" style={{ height: FILE_ROW_HEIGHT }}>
      <If
        when={props.row().rowKind === "entry" ? props.row().entry : null}
        else={
          /* Inline error (e.g. permission denied) or truncated directory notice */
          <View
            testID={
              props.row().rowKind === "error"
                ? `files-dir-error-${props.index()}`
                : `files-dir-truncated-${props.index()}`
            }
            class="flex-1 flex-row items-center px-1.5 gap-1.5 rounded-[6px] min-w-0 overflow-hidden"
            tooltip={rowTooltip(props.row())}
          >
            <View
              class="h-full relative shrink-0"
              style={{ width: indentPx() + 16, flexShrink: 0 }}
            >
              {guideDepths().map((d) => (
                <View
                  class="absolute top-0 bottom-0 w-px bg-separator"
                  style={{ left: d * indentStep() + 7, opacity: 0.45 }}
                />
              ))}
            </View>
            <FilesIcon
              name={
                props.row().rowKind === "error"
                  ? props.row().errorCode === "permission-denied"
                    ? "lock"
                    : "warning"
                  : "info"
              }
              size={12}
              tone={
                props.row().rowKind === "error"
                  ? props.row().errorCode === "permission-denied"
                    ? "status-error"
                    : "status-blocked"
                  : "fg-muted"
              }
            />
            <Text
              class={`flex-1 text-[11px] ${
                props.row().rowKind === "error" ? "text-fg-secondary" : "text-fg-muted"
              }`}
              style={{
                flexShrink: 1,
                minWidth: 0,
                numberOfLines: 1,
                textOverflow: "ellipsis",
              }}
            >
              {props.row().message ?? ""}
            </Text>
          </View>
        }
      >
        {(entry) => {
          const iconMeta = () => resolveEntryIcon(entry(), props.row().isExpanded, appearance() === "light");
          const displayName = () => sanitizeDisplayName(entry().name);
          const gitBadge = () => props.row().gitStatus;
          const gitRollup = () => (!gitBadge() ? props.row().gitRollup : null);
          const showGitColumn = () => (props.hasGit ? props.hasGit() : true);

          return (
            <View
              testID={`files-row-${props.index()}`}
              role="treeitem"
              accessibilityLabel={`${entry().isDirectory ? "Folder" : "File"} ${displayName()}`}
              accessibilityState={{
                selected: isSelected(),
                expanded: entry().isDirectory ? props.row().isExpanded : undefined,
              }}
              tooltip={rowTooltip(props.row())}
              class="flex-1 flex-row items-center px-2 rounded-[6px] min-w-0 overflow-hidden"
              style={{ ...colorTransition(), backgroundColor: rowBackground() }}
              onMouseEnter={() => hovered.set(true)}
              onMouseLeave={() => hovered.set(false)}
              onPress={() => props.onActivate(props.row())}
              onContextMenu={(e) => props.onContextMenu(props.row(), e.pagePosition)}
            >
              {/* Indentation & subtle vertical guides */}
              <If when={indentPx() > 0}>
                <View
                  class="h-full relative shrink-0"
                  style={{ width: indentPx(), flexShrink: 0 }}
                >
                  {guideDepths().map((d) => (
                    <View
                      class="absolute top-0 bottom-0 w-px bg-separator"
                      style={{
                        left: d * indentStep() + 7,
                        opacity: 0.45,
                      }}
                    />
                  ))}
                </View>
              </If>

              {/* Disclosure chevron slot (or alignment spacer for files) */}
              <View
                class="w-4 h-4 items-center justify-center shrink-0 mr-0.5"
                style={{ flexShrink: 0 }}
              >
                <If when={entry().isDirectory}>
                  <FilesIcon
                    name={
                      props.row().isLoading
                        ? "spinner"
                        : props.row().isExpanded
                          ? "chevronDown"
                          : "chevronRight"
                    }
                    size={props.row().isLoading ? 11 : 12}
                    tone="fg-muted"
                  />
                </If>
              </View>

              {/* File-type or folder icon (OMG 0.x Material Icon Theme SVG) */}
              <View
                testID={`files-row-icon-${props.index()}`}
                class="mr-1.5 w-[15px] h-[15px] items-center justify-center shrink-0"
                style={{ flexShrink: 0 }}
              >
                <If
                  when={iconMeta().svg}
                  else={
                    <FilesIcon
                      name={iconMeta().glyph}
                      size={14}
                      tone={iconMeta().tone}
                    />
                  }
                >
                  {(src) => (
                    <Image
                      src={src()}
                      style={{
                        width: 15,
                        height: 15,
                        opacity: entry().isHidden ? 0.68 : 1,
                      }}
                    />
                  )}
                </If>
              </View>

              {/* Single-line truncated filename with search highlights */}
              <View
                testID={`files-row-label-${props.index()}`}
                class="flex-1 flex-row items-center min-w-0 overflow-hidden"
              >
                <HighlightedFilename
                  text={displayName()}
                  indices={props.row().matchIndices}
                  selected={strongSel()}
                  dimmed={entry().isHidden}
                  broken={entry().isSymlink && entry().symlinkTargetKind === "broken"}
                />
              </View>

              {/* Subtle symlink badge */}
              <If when={entry().isSymlink}>
                <View
                  testID={`files-row-symlink-${props.index()}`}
                  class="ml-1 shrink-0 items-center justify-center"
                  style={{ flexShrink: 0 }}
                >
                  <FilesIcon
                    name={entry().symlinkTargetKind === "broken" ? "warning" : "link"}
                    size={10}
                    tone={entry().symlinkTargetKind === "broken" ? "destructive" : "fg-muted"}
                  />
                </View>
              </If>

              {/* Right-aligned Git status indicator — only reserved inside Git repos */}
              <If when={showGitColumn()}>
                <View class="ml-1.5 w-4 items-center justify-center shrink-0">
                  <If when={gitBadge()}>
                    {(status) => {
                      const pres = () => gitStatusPresentation(status().kind);
                      return (
                        <Text
                          testID={`files-row-git-${props.index()}`}
                          class={`font-mono text-[12px] font-semibold shrink-0 ${pres().badgeClass}`}
                          style={{ flexShrink: 0, numberOfLines: 1 }}
                        >
                          {status().badge}
                        </Text>
                      );
                    }}
                  </If>
                  <If when={gitRollup()}>
                    {(rollup) => {
                      const pres = () => gitStatusPresentation(rollup().status);
                      return (
                        <View
                          testID={`files-row-git-rollup-${props.index()}`}
                          class="items-center justify-center shrink-0"
                          style={{ flexShrink: 0 }}
                        >
                          <View
                            class="w-[6px] h-[6px] rounded-full"
                            style={{
                              backgroundColor: color(pres().dotToken),
                            }}
                          />
                        </View>
                      );
                    }}
                  </If>
                </View>
              </If>
            </View>
          );
        }}
      </If>
    </View>
  );
}
