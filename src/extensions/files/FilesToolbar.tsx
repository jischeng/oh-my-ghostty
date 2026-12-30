import { computed, platform, signal, Text, View, type InputRef } from "nsh";
import {
  colorTransition, Icon, IconButton, InspectorContext, InspectorHostLabel, InspectorRefresh, Pressable, rowFill, SearchField, tooltip,
} from "../../ui";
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
  // On standard Inspector widths, group directory actions directly beside Refresh
  // on Row 1 so Row 2 stays a clean, uncluttered Host · path line. Below the narrow
  // threshold (e.g. 220px), move the 4 action buttons onto Row 2 to avoid crowding.
  const actionsOnRow1 = () => props.panelWidth >= (props.showClose ? 320 : 292);
  const hasTarget = computed(() => props.state.target !== null);
  const isRemote = () => props.state.targetStatus.isRemote;
  const hostLabel = () => props.state.targetStatus.hostLabel;
  const showPath = () => hasTarget() && !props.state.isNavigatedAway && (actionsOnRow1() || !narrow());
  const headerTitle = () =>
    props.state.rootName ? sanitizeDisplayName(props.state.rootName) : "Files";
  const path = () => sanitizeDisplayName(props.state.rootPath ?? "");
  const shortcut = () => platform.os === "macos" ? "⌘F" : "Ctrl+F";
  const dirtyCount = () => props.state.git ? Object.keys(props.state.git.files).length : 0;
  const itemCountTooltip = () => {
    const total = props.state.rootTotalCount;
    const parts = [`${total.toLocaleString()} ${total === 1 ? "item" : "items"}`];
    if (dirtyCount() > 0) parts.push(`${dirtyCount()} Git`);
    if (props.state.rootTruncated) parts.push("truncated");
    return parts.join(" · ");
  };
  const host = () => (
    <InspectorHostLabel testID={isRemote() ? "files-host-badge" : "files-local-host"}
      host={isRemote() ? hostLabel() || "Remote" : "Local"} remote={isRemote()}
      unavailable={!hasTarget()} ownLine={!props.searchOpen && !showPath()} />
  );
  const actionButtons = (inRow1: boolean) => (
    <View class="flex-row items-center shrink-0">
      <IconButton testID="files-action-parent" variant="pane" icon="arrowUp" label="Parent Directory (..)"
        disabled={!hasTarget() || !props.state.canNavigateUp} hintAlign="end" onPress={props.onParent} />
      <IconButton testID="files-action-hidden" variant="pane" icon={props.state.showHidden ? "eye" : "eyeOff"}
        label={props.state.showHidden ? "Hide Hidden Files" : "Show Hidden Files"}
        active={props.state.showHidden} pressed={props.state.showHidden} disabled={!hasTarget()}
        hintAlign="end" onPress={props.onToggleHidden} />
      <IconButton testID="files-action-collapse" variant="pane" icon="collapseAll" label="Collapse All Folders"
        hintAlign="end" disabled={!hasTarget() || props.state.expandedPaths.length === 0} onPress={props.onCollapseAll} />
      {inRow1 && props.searchOpen ? (
        <View class="w-6 h-6 shrink-0" />
      ) : (
        <IconButton testID="files-action-search" variant="pane" icon="search" label="Filter Files"
          tooltip={`Filter Files (/ or ${shortcut()})`} hintAlign="end" hintSide="bottom" focusable={false}
          disabled={!hasTarget()} onPress={props.onSearchOpen} />
      )}
    </View>
  );

  return (
    <View testID="files-header" class="min-w-0 border-b border-separator">
      <InspectorContext
        title={<>
          <FilesIcon name={hasTarget() ? "folderOpen" : isRemote() ? "cloudOff" : "folder"} size={14} tone="fg-secondary" />
          <Text testID="files-root-name" role="header"
            class="shrink text-[13px] font-semibold text-foreground line-clamp-1"
            style={{ textOverflow: "ellipsis-middle" }}
            tooltip={tooltip(path(), "bottom", "end")}>
            {headerTitle()}
          </Text>
          {hasTarget() && props.state.rootTotalCount > 0 && !(props.searchOpen && isRemote()) ? (
            <Text testID="files-root-count" class="text-[11px] text-fg-muted shrink-0"
              style={{ fontVariant: ["tabular-nums"] }}
              tooltip={tooltip(itemCountTooltip(), "bottom", "end")}>
              {props.state.rootTotalCount.toLocaleString()}
            </Text>
          ) : null}
          <View class="flex-1" />
        </>}
        actions={<>
          {props.searchOpen && isRemote() ? host() : null}
          {actionsOnRow1() ? actionButtons(true) : null}
          <InspectorRefresh testID="files-refresh-slot" buttonTestID="files-action-refresh"
            label="Refresh Files" isRefreshing={props.state.refreshing || props.state.rootLoading}
            disabled={!hasTarget() || props.state.rootLoading} onPress={props.onRefresh} />
          {props.showClose ? (
            <IconButton testID="files-action-close" variant="pane" icon="close" label="Close Files Inspector"
              hintSide="bottom" hintAlign="end" onPress={props.onClose} />
          ) : null}
        </>}
      >
        <If when={props.searchOpen && hasTarget()} else={
          <View testID="files-tools" class="h-7 flex-row items-center gap-0.5 min-w-0">
            <View class="flex-1 flex-row items-center gap-1.5 min-w-0">
              {isRemote() || hasTarget() ? host() : null}
              {showPath() ? (
                <>
                  <Text class="text-[11px] text-fg-muted shrink-0">·</Text>
                  <Text testID="files-path" class="flex-1 text-[11px] text-fg-muted line-clamp-1"
                    style={{ userSelect: "text", textOverflow: "ellipsis-middle" }} tooltip={tooltip(path(), "bottom", "end")}>{path()}</Text>
                </>
              ) : null}
            </View>
            {!actionsOnRow1() ? actionButtons(false) : null}
          </View>
        }>
          <View testID="files-search-bar" class="h-7 min-w-0">
            <SearchField variant="toolbar" inputRef={props.searchInputRef} testID="files-search-input" autoFocus
              label="Filter files by name" placeholder="Filter files…"
              value={props.state.searchQuery} onChange={props.onSearchChange} onSubmit={props.onSearchSubmit}
              onFocus={props.onSearchFocus} onBlur={props.onSearchBlur}
              clearTestID="files-search-clear" clearLabel="Clear filter" onClear={props.onSearchClear}
              dismissTestID="files-search-close" onDismiss={props.onSearchClose} />
          </View>
        </If>
        {hasTarget() && props.state.isNavigatedAway ? (
          <View testID="files-nav-context" class="flex-row items-center min-w-0 gap-1">
            <BreadcrumbTrail breadcrumbs={props.state.breadcrumbs} narrow={narrow()} onNavigate={props.onNavigateBreadcrumb} />
            <IconButton testID="files-return-cwd" variant="pane" icon="returnKey" hintAlign="end" hintSide="bottom"
              label={`Return to pane directory ${sanitizeDisplayName(props.state.paneCwd ?? "")}`} onPress={props.onReturnToCwd} />
          </View>
        ) : null}
      </InspectorContext>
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
      <IconButton testID="files-search-prev" icon="chevronUp" label="Previous match" variant="pane" hintAlign="end"
        focusable={false} disabled={count() < 2} onPress={props.onSearchPrev} />
      <IconButton testID="files-search-next" icon="chevronDown" label="Next match" variant="pane" hintAlign="end"
        focusable={false} disabled={count() < 2} onPress={props.onSearchNext} />
      <IconButton testID="files-search-locate" icon={props.state.shallowLocate?.loading ? "spinner" : "locate"}
        label="Search subfolders (depth ≤ 2)" variant="pane" hintAlign="end" focusable={false}
        pressed={!!props.state.shallowLocate} disabled={props.state.shallowLocate?.loading} onPress={props.onLocateShallow} />
    </View>
  );
}
