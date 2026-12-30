import { computed, platform, signal, Text, View, type InputRef } from "nsh";
import { Menu } from "nsh/desktop";
import {
  colorTransition, Icon, IconButton, InspectorRefresh, Pressable, rowFill, SearchField, tooltip,
} from "../../ui";
import { InspectorRemoteBadge, InspectorSectionHeader } from "../../ui/inspector";
import { FilesIcon } from "./FilesIcon";
import { sanitizeDisplayName } from "./paths";
import type { FilesState, PathBreadcrumb } from "./types";

/** Keep the last directory visible even beside a long parent name. */
function BreadcrumbTrail(props: {
  breadcrumbs: readonly PathBreadcrumb[];
  narrow: boolean;
  onNavigate: (path: string) => void;
}) {
  const tail = () => props.breadcrumbs.slice(props.narrow ? -2 : -3);
  return (
    <View testID="files-breadcrumbs" class="flex-1 flex-row items-center min-w-0 overflow-hidden">
      {tail().length < props.breadcrumbs.length ? <Text class="text-[11px] text-fg-secondary">…</Text> : null}
      <Each of={tail()} key={crumb => crumb.path}>
        {(crumb, i) => {
          const last = () => i() === tail().length - 1;
          const path = () => sanitizeDisplayName(crumb().path);
          const hovered = signal(false);
          return (
            <>
              {i() > 0 ? <Icon name="chevronRight" size={11} tone="fg-muted" /> : null}
              <View
                class="shrink min-w-0 rounded-(--radius-field)"
                style={{ flexShrink: last() ? 1 : 2, ...colorTransition(), backgroundColor: !last() ? rowFill(false, hovered()) : "transparent" }}
                onMouseEnter={() => { if (!last()) hovered.set(true); }}
                onMouseLeave={() => hovered.set(false)}
              >
                {last() ? (
                  <Text class="px-1 text-[11px] font-medium text-foreground line-clamp-1" style={{ textOverflow: "ellipsis-middle" }}
                    tooltip={tooltip(path(), "bottom", "end")}>{sanitizeDisplayName(crumb().name)}</Text>
                ) : (
                  <Pressable testID={`files-breadcrumb-${i()}`} label={`Open directory ${path()}`} tooltip={path()}
                    hintAlign="end" onPress={() => props.onNavigate(crumb().path)}
                    class="px-1 h-5 justify-center rounded-(--radius-field) focus-visible:outline-2 focus-visible:outline-ring">
                    <Text class="text-[11px] text-fg-secondary line-clamp-1">{sanitizeDisplayName(crumb().name)}</Text>
                  </Pressable>
                )}
              </View>
            </>
          );
        }}
      </Each>
    </View>
  );
}

export interface FilesToolbarProps {
  readonly state: FilesState;
  readonly panelWidth: number;
  readonly showClose: boolean;
  readonly searchOpen: boolean;
  readonly onSearchOpen: () => void;
  readonly onSearchClose: () => void;
  readonly searchInputRef?: (ref: InputRef) => void;
  readonly onParent: () => void;
  readonly onToggleHidden: () => void;
  readonly onCollapseAll: () => void;
  readonly onRefresh: () => void;
  readonly onClose?: () => void;
  readonly onNavigateBreadcrumb: (path: string) => void;
  readonly onReturnToCwd: () => void;
  readonly onSearchChange: (query: string) => void;
  readonly onSearchSubmit: () => void;
  readonly onSearchClear: () => void;
  readonly onSearchFocus: () => void;
  readonly onSearchBlur: () => void;
}

export function FilesToolbar(props: FilesToolbarProps) {
  const narrow = () => props.panelWidth < 280;
  const showInlineHidden = () => props.panelWidth >= 290;
  const hasTarget = computed(() => props.state.target !== null);
  const isRemote = () => props.state.targetStatus.isRemote;
  const hostLabel = () => props.state.targetStatus.hostLabel;
  const headerTitle = () =>
    props.state.rootName ? sanitizeDisplayName(props.state.rootName) : "Files";
  const path = () => sanitizeDisplayName(props.state.rootPath ?? "");
  const shortcut = () => platform.os === "macos" ? "⌘F" : "Ctrl+F";
  const dirtyCount = () => props.state.git ? Object.keys(props.state.git.files).length : 0;

  const rootTooltip = () => {
    const lines: string[] = [];
    if (path()) lines.push(path());
    if (hasTarget() && props.state.rootTotalCount > 0) {
      const total = props.state.rootTotalCount;
      const parts = [`${total.toLocaleString()} ${total === 1 ? "item" : "items"}`];
      if (dirtyCount() > 0) parts.push(`${dirtyCount()} Git`);
      if (props.state.rootTruncated) parts.push("truncated");
      lines.push(parts.join(" · "));
    }
    return lines.join("\n") || undefined;
  };

  const openMoreMenu = () => {
    void Menu.popup([
      {
        label: props.state.showHidden ? "Hide Hidden Files" : "Show Hidden Files",
        checked: props.state.showHidden,
        disabled: !hasTarget(),
        onSelect: props.onToggleHidden,
      },
      {
        label: "Collapse All Folders",
        disabled: !hasTarget() || props.state.expandedPaths.length === 0,
        onSelect: props.onCollapseAll,
      },
      { type: "separator" },
      {
        label: "Parent Directory (..)",
        disabled: !hasTarget() || !props.state.canNavigateUp,
        onSelect: props.onParent,
      },
      ...(props.state.isNavigatedAway
        ? [{
            label: "Return to Pane Directory",
            onSelect: props.onReturnToCwd,
          }]
        : []),
    ]);
  };

  return (
    <View testID="files-header" class="min-w-0">
      <If
        when={props.searchOpen && hasTarget()}
        else={
          <InspectorSectionHeader
            testID="files-tools"
            leading={
              <>
                <FilesIcon
                  name={hasTarget() ? "folderOpen" : isRemote() ? "cloudOff" : "folder"}
                  size={14}
                  tone="fg-secondary"
                />
                <Text
                  testID="files-root-name"
                  role="header"
                  class="shrink text-[13px] font-medium text-foreground line-clamp-1"
                  style={{ textOverflow: "ellipsis-middle" }}
                  tooltip={tooltip(rootTooltip(), "bottom", "end")}
                >
                  {headerTitle()}
                </Text>
                {isRemote() ? (
                  <InspectorRemoteBadge
                    testID="files-host-badge"
                    host={hostLabel() || "Remote"}
                    unavailable={!hasTarget()}
                    maxWidth={narrow() ? 72 : 108}
                  />
                ) : null}
              </>
            }
            trailing={
              <>
                {showInlineHidden() ? (
                  <IconButton
                    testID="files-action-hidden"
                    variant="tab"
                    icon={props.state.showHidden ? "eye" : "eyeOff"}
                    size={13}
                    label={props.state.showHidden ? "Hide Hidden Files" : "Show Hidden Files"}
                    active={props.state.showHidden}
                    pressed={props.state.showHidden}
                    disabled={!hasTarget()}
                    hintAlign="end"
                    hintSide="bottom"
                    onPress={props.onToggleHidden}
                  />
                ) : null}
                <IconButton
                  testID="files-action-search"
                  variant="tab"
                  icon="search"
                  size={13}
                  label="Filter Files"
                  tooltip={`Filter Files (/ or ${shortcut()})`}
                  hintAlign="end"
                  hintSide="bottom"
                  focusable={false}
                  disabled={!hasTarget()}
                  onPress={props.onSearchOpen}
                />
                <IconButton
                  testID="files-action-more"
                  variant="tab"
                  icon="dots"
                  size={13}
                  label="More File Actions"
                  tooltip={!showInlineHidden() && props.state.showHidden ? "More Actions (Hidden files visible)" : "More Actions"}
                  active={!showInlineHidden() && props.state.showHidden}
                  hintAlign="end"
                  hintSide="bottom"
                  disabled={!hasTarget()}
                  onPress={openMoreMenu}
                />
                <InspectorRefresh
                  testID="files-refresh-slot"
                  buttonTestID="files-action-refresh"
                  label="Refresh Files"
                  isRefreshing={props.state.refreshing || props.state.rootLoading}
                  disabled={!hasTarget() || props.state.rootLoading}
                  onPress={props.onRefresh}
                />
                {props.showClose ? (
                  <IconButton
                    testID="files-action-close"
                    variant="tab"
                    icon="close"
                    size={13}
                    label="Close Files Inspector"
                    hintSide="bottom"
                    hintAlign="end"
                    onPress={props.onClose}
                  />
                ) : null}
              </>
            }
          />
        }
      >
        <View testID="files-search-bar" class="h-8 px-3 flex-row items-center gap-1.5 min-w-0 shrink-0">
          {isRemote() ? (
            <InspectorRemoteBadge
              testID="files-host-badge"
              host={hostLabel() || "Remote"}
              unavailable={!hasTarget()}
              maxWidth={narrow() ? 68 : 96}
            />
          ) : null}
          <View class="flex-1 min-w-0">
            <SearchField
              variant="toolbar"
              inputRef={props.searchInputRef}
              testID="files-search-input"
              autoFocus
              label="Filter files by name"
              placeholder="Filter files…"
              value={props.state.searchQuery}
              onChange={props.onSearchChange}
              onSubmit={props.onSearchSubmit}
              onFocus={props.onSearchFocus}
              onBlur={props.onSearchBlur}
              clearTestID="files-search-clear"
              clearLabel="Clear filter"
              onClear={props.onSearchClear}
              dismissTestID="files-search-close"
              onDismiss={props.onSearchClose}
            />
          </View>
        </View>
      </If>
      {hasTarget() && props.state.isNavigatedAway ? (
        <View testID="files-nav-context" class="h-6 px-3 flex-row items-center min-w-0 gap-1">
          <BreadcrumbTrail breadcrumbs={props.state.breadcrumbs} narrow={narrow()} onNavigate={props.onNavigateBreadcrumb} />
          <IconButton
            testID="files-return-cwd"
            variant="tab"
            icon="returnKey"
            size={12}
            hintAlign="end"
            hintSide="bottom"
            label={`Return to pane directory ${sanitizeDisplayName(props.state.paneCwd ?? "")}`}
            onPress={props.onReturnToCwd}
          />
        </View>
      ) : null}
    </View>
  );
}

/** Results take over the existing footer. Typing the first character
 * changes neither the tree's origin nor the width of the input. */
export function FilesSearchNavigation(props: {
  readonly state: FilesState;
  readonly onSearchPrev: () => void;
  readonly onSearchNext: () => void;
  readonly onLocateShallow: () => void;
}) {
  const count = () => props.state.searchMatchCount;
  const matchLabel = () => {
    const active = props.state.activeSearchMatchIndex;
    return active >= 0 && active < count() ? `${active + 1}/${count()}` : String(count());
  };

  return (
    <View testID="files-search-navigation" class="flex-1 h-6 flex-row items-center gap-1">
      <Text testID="files-search-count" class="text-[11px] text-fg-secondary font-medium line-clamp-1"
        style={{ fontVariant: ["tabular-nums"] }}>{matchLabel()}</Text>
      <Text class="flex-1 text-[11px] text-fg-secondary line-clamp-1">{count() === 1 ? "match" : "matches"}</Text>
      <IconButton testID="files-search-prev" icon="chevronUp" label="Previous match" variant="tab" hintAlign="end"
        focusable={false} disabled={count() < 2} onPress={props.onSearchPrev} />
      <IconButton testID="files-search-next" icon="chevronDown" label="Next match" variant="tab" hintAlign="end"
        focusable={false} disabled={count() < 2} onPress={props.onSearchNext} />
      <IconButton testID="files-search-locate" icon={props.state.shallowLocate?.loading ? "spinner" : "locate"}
        label="Search subfolders (depth ≤ 2)" variant="tab" hintAlign="end" focusable={false}
        pressed={!!props.state.shallowLocate} disabled={props.state.shallowLocate?.loading} onPress={props.onLocateShallow} />
    </View>
  );
}
