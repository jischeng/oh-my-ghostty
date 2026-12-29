import { platform, Text, View, type InputRef } from "nsh";
import {
  Icon, IconButton, InspectorContext, InspectorHostLabel, InspectorRefresh, Pressable, SearchField, tooltip,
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
          return (
            <>
              {i() > 0 ? <Icon name="chevronRight" size={11} tone="fg-muted" /> : null}
              <View class="shrink min-w-0" style={{ flexShrink: last() ? 1 : 2 }}>
                {last() ? (
                  <Text class="px-1 text-[11px] font-medium text-foreground line-clamp-1" style={{ textOverflow: "ellipsis-middle" }}
                    tooltip={tooltip(path(), "bottom", "end")}>{sanitizeDisplayName(crumb().name)}</Text>
                ) : (
                  <Pressable testID={`files-breadcrumb-${i()}`} label={`Open directory ${path()}`} tooltip={path()}
                    hintAlign="end" onPress={() => props.onNavigate(crumb().path)}
                    class="px-1 h-5 justify-center rounded-(--radius-field) hover:bg-tab-hover focus-visible:outline-2 focus-visible:outline-ring">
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
  readonly onSearchPrev: () => void;
  readonly onSearchNext: () => void;
  readonly onLocateShallow: () => void;
  readonly onSearchFocus: () => void;
  readonly onSearchBlur: () => void;
}

export function FilesToolbar(props: FilesToolbarProps) {
  const narrow = () => props.panelWidth < 280;
  const hasTarget = () => props.state.target !== null;
  const isRemote = () => props.state.targetStatus.isRemote;
  const hostLabel = () => props.state.targetStatus.hostLabel;
  const headerTitle = () =>
    props.state.rootName ? sanitizeDisplayName(props.state.rootName) : "Files";
  const path = () => sanitizeDisplayName(props.state.rootPath ?? "");
  const count = () => props.state.searchMatchCount;
  const matchLabel = () => {
    const active = props.state.activeSearchMatchIndex;
    return active >= 0 && active < count() ? `${active + 1}/${count()}` : String(count());
  };

  return (
    <View testID="files-header" class="min-w-0 border-b border-separator">
      <InspectorContext
        title={<>
          <FilesIcon name={hasTarget() ? "folderOpen" : isRemote() ? "cloudOff" : "folder"} size={14} tone="fg-secondary" />
          <Text testID="files-root-name" role="header"
            class="flex-1 text-[13px] font-semibold text-foreground line-clamp-1"
            style={{ textOverflow: "ellipsis-middle" }}
            tooltip={tooltip(path(), "bottom", "end")}>
            {headerTitle()}
          </Text>
        </>}
        actions={<>
          <InspectorRefresh testID="files-refresh-slot" buttonTestID="files-action-refresh"
            label="Refresh Files" isRefreshing={props.state.refreshing || props.state.rootLoading}
            disabled={!hasTarget() || props.state.rootLoading} onPress={props.onRefresh} />
          {props.showClose ? (
            <IconButton testID="files-action-close" variant="pane" icon="close" label="Close Files Inspector"
              hintSide="bottom" hintAlign="end" onPress={props.onClose} />
          ) : null}
        </>}
      >
        <View class="flex-row items-center gap-1">
          {isRemote() || hasTarget() ? (
            <View class="flex-1 flex-row items-center gap-2 min-w-0">
              <InspectorHostLabel testID={isRemote() ? "files-host-badge" : "files-local-host"}
                host={isRemote() ? hostLabel() || "Remote" : "Local"} remote={isRemote()}
                unavailable={!hasTarget()} ownLine />
              {hasTarget() && !narrow() && !props.state.isNavigatedAway ? (
                <Text testID="files-path" class="flex-1 text-[11px] text-fg-secondary line-clamp-1"
                  style={{ userSelect: "text", textOverflow: "ellipsis-middle" }} tooltip={tooltip(path(), "bottom", "end")}>{path()}</Text>
              ) : null}
            </View>
          ) : null}
          <IconButton testID="files-action-parent" variant="pane" icon="arrowUp" label="Parent Directory (..)"
            disabled={!hasTarget() || !props.state.canNavigateUp} hintAlign="end" onPress={props.onParent} />
          <IconButton testID="files-action-hidden" variant="pane" icon={props.state.showHidden ? "eye" : "eyeOff"}
            label={props.state.showHidden ? "Hide Hidden Files" : "Show Hidden Files"}
            active={props.state.showHidden} pressed={props.state.showHidden} disabled={!hasTarget()}
            hintAlign="end" onPress={props.onToggleHidden} />
          <IconButton testID="files-action-collapse" variant="pane" icon="collapseAll" label="Collapse All Folders"
            hintAlign="end" disabled={!hasTarget() || props.state.expandedPaths.length === 0} onPress={props.onCollapseAll} />
        </View>
      </InspectorContext>

      <If when={hasTarget()}>
        <View class="px-3 pb-2 gap-1 min-w-0">
          {props.state.isNavigatedAway ? (
            <View testID="files-nav-context" class="flex-row items-center min-w-0 gap-1">
              <BreadcrumbTrail breadcrumbs={props.state.breadcrumbs} narrow={narrow()} onNavigate={props.onNavigateBreadcrumb} />
              <IconButton testID="files-return-cwd" variant="pane" icon="returnKey" hintAlign="end" hintSide="bottom"
                label={`Return to pane directory ${sanitizeDisplayName(props.state.paneCwd ?? "")}`} onPress={props.onReturnToCwd} />
            </View>
          ) : null}
          <View testID="files-search-bar" class="min-w-0">
            <SearchField variant="toolbar" inputRef={props.searchInputRef} testID="files-search-input"
              label="Filter files by name" placeholder={narrow() ? "Filter files (/)" : `Filter files (/ or ${platform.os === "macos" ? "⌘F" : "Ctrl+F"})`}
              value={props.state.searchQuery} onChange={props.onSearchChange} onSubmit={props.onSearchSubmit}
              onFocus={props.onSearchFocus} onBlur={props.onSearchBlur}
              clearTestID="files-search-clear" clearLabel="Clear filter" onClear={props.onSearchClear} />
          </View>
          {props.state.searchQuery.trim() ? (
            <View testID="files-search-navigation" class="h-6 flex-row items-center gap-1">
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
          ) : null}
        </View>
      </If>
    </View>
  );
}
