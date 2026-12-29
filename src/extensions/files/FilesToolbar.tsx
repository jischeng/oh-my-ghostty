// Header, toolbar actions, breadcrumb / return-to-cwd context strip, and
// compact filename search/filter bar for OMG 1.0's Files Inspector.
//
// Strictly uses theme.json semantic tokens and src/ui primitives. Responsive
// down to 220px narrow Inspector panels with zero horizontal overflow.

import { platform, Text, View, type FontVariantName, type InputRef } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";
import { colorTransition, IconButton, InspectorContext, InspectorHostLabel, InspectorRefresh, tooltip } from "../../ui";
import { FilesIcon } from "./FilesIcon";
import { sanitizeDisplayName } from "./paths";
import type { FilesState, PathBreadcrumb } from "./types";

const TABULAR_NUMS: { fontVariant: FontVariantName[] } = {
  fontVariant: ["tabular-nums"],
};

const NARROW_BREAKPOINT = 256;

/** Compact clickable breadcrumbs showing the tail segments when navigated away. */
function BreadcrumbTrail(props: {
  breadcrumbs: readonly PathBreadcrumb[];
  narrow: boolean;
  onNavigate: (path: string) => void;
}) {
  const visibleSegments = () => {
    const all = props.breadcrumbs;
    const maxSegments = props.narrow ? 2 : 3;
    if (all.length <= maxSegments) return { truncated: false, items: all };
    return { truncated: true, items: all.slice(all.length - maxSegments) };
  };

  return (
    <View
      testID="files-breadcrumbs"
      class="flex-1 flex-row items-center gap-0.5 min-w-0 overflow-hidden"
      style={{ flexShrink: 1, minWidth: 0 }}
    >
      <If when={visibleSegments().truncated}>
        <Text
          class="text-[11px] text-fg-muted shrink-0"
          style={{ flexShrink: 0, numberOfLines: 1 }}
        >
          …/
        </Text>
      </If>
      {visibleSegments().items.map((crumb, idx) => {
        const isLast = () => idx === visibleSegments().items.length - 1;
        const label = () => sanitizeDisplayName(crumb.name);
        return (
          <View
            class="flex-row items-center gap-0.5 min-w-0"
            style={{ flexShrink: isLast() ? 1 : 2, minWidth: 0 }}
          >
            <If when={idx > 0 && crumb.name !== "/"}>
              <Text
                class="text-[11px] text-fg-muted shrink-0"
                style={{ flexShrink: 0, numberOfLines: 1 }}
              >
                /
              </Text>
            </If>
            <BaseButton
              testID={`files-breadcrumb-${idx}`}
              accessibilityLabel={`Open directory ${crumb.path}`}
              tooltip={tooltip(crumb.path, "bottom", "end")}
              disabled={isLast()}
              onPress={() => props.onNavigate(crumb.path)}
              class={`px-1 h-[18px] rounded-[4px] justify-center min-w-0 ${
                isLast() ? "" : "hover:bg-tab-hover"
              }`}
              style={{ flexShrink: 1, minWidth: 0, ...colorTransition() }}
            >
              <Text
                class={`text-[11px] ${
                  isLast() ? "font-medium text-foreground" : "text-fg-secondary"
                }`}
                style={{
                  flexShrink: 1,
                  minWidth: 0,
                  numberOfLines: 1,
                  textOverflow: "ellipsis",
                }}
              >
                {label()}
              </Text>
            </BaseButton>
          </View>
        );
      })}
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
  const narrow = () => props.panelWidth < NARROW_BREAKPOINT;
  const hasTarget = () => props.state.target !== null;
  const isRemote = () => props.state.targetStatus.isRemote;
  const hostLabel = () => props.state.targetStatus.hostLabel;
  const headerTitle = () =>
    props.state.rootName ? sanitizeDisplayName(props.state.rootName) : "Files";
  const queryTrimmed = () => props.state.searchQuery.trim();
  const hasQuery = () => queryTrimmed().length > 0;
  const matchCountLabel = () => {
    const count = props.state.searchMatchCount;
    if (count === 0) return "0";
    const active = props.state.activeSearchMatchIndex;
    if (active >= 0 && active < count) {
      return `${active + 1}/${count}`;
    }
    return String(count);
  };

  return (
    <View testID="files-header" class="w-full min-w-0 border-b border-separator">
      <InspectorContext
        title={<>
          <FilesIcon name={hasTarget() ? "folderOpen" : isRemote() ? "cloudOff" : "folder"} size={14} tone="fg-secondary" />
          <Text testID="files-root-name" role="header"
            class="flex-1 text-[13px] font-semibold text-foreground line-clamp-1"
            style={{ textOverflow: "ellipsis-middle" }}
            tooltip={tooltip(props.state.rootPath ?? undefined, "bottom", "end")}>
            {headerTitle()}
          </Text>
        </>}
        actions={<>
          <InspectorRefresh testID="files-refresh-slot" buttonTestID="files-action-refresh"
            label="Refresh Files" isRefreshing={props.state.refreshing}
            disabled={!hasTarget() || props.state.rootLoading} onPress={props.onRefresh} />
          {props.showClose ? (
            <IconButton testID="files-action-close" variant="pane" icon="close" label="Close Files Inspector"
              hintSide="bottom" hintAlign="end" onPress={props.onClose} />
          ) : null}
        </>}
      >
        <View class="flex-row items-center gap-1">
          {isRemote() || hasTarget() ? (
            <View class="flex-1 flex-row min-w-0">
              <InspectorHostLabel testID={isRemote() ? "files-host-badge" : "files-local-host"}
                host={isRemote() ? hostLabel() || "Remote" : "Local"} remote={isRemote()}
                unavailable={!hasTarget()} ownLine />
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

      {/* Navigated-away breadcrumb context + one-click return to pane cwd */}
      <If when={hasTarget() && props.state.isNavigatedAway}>
        <View
          testID="files-nav-context"
          class="flex-row items-center gap-1 px-3 pb-1.5 min-w-0"
        >
          <BreadcrumbTrail
            breadcrumbs={props.state.breadcrumbs}
            narrow={narrow()}
            onNavigate={props.onNavigateBreadcrumb}
          />
          <BaseButton
            testID="files-return-cwd"
            accessibilityLabel={
              props.state.paneCwd
                ? `Return to pane directory ${props.state.paneCwd}`
                : "Return to pane directory"
            }
            tooltip={tooltip(
              props.state.paneCwd
                ? `Return to cwd: ${props.state.paneCwd}`
                : "Return to pane cwd",
            )}
            onPress={props.onReturnToCwd}
            class="flex-row items-center gap-1 h-[20px] px-1.5 rounded-[5px] bg-button-tinted hover:bg-button-tinted-hover shrink-0"
            style={{ flexShrink: 0, ...colorTransition() }}
          >
            <FilesIcon name="locate" size={11} tone="link" />
            <Text
              class="text-[11px] font-medium text-link"
              style={{ flexShrink: 0, numberOfLines: 1 }}
            >
              {narrow() ? "cwd" : "Return to cwd"}
            </Text>
          </BaseButton>
        </View>
      </If>

      {/* Compact filename filter / search bar (visible whenever target is ready) */}
      <If when={hasTarget()}>
        <View class="px-3 pb-2 min-w-0">
          <View
            testID="files-search-bar"
            class="h-7 flex-row items-center gap-1.5 px-1.5 rounded-(--radius-field) bg-field border border-field-border focus-within:border-ring min-w-0"
          >
            <FilesIcon name="search" size={12} tone="fg-placeholder" />
            <Input
              ref={props.searchInputRef}
              testID="files-search-input"
              accessibilityLabel="Filter files by name"
              class="flex-1 text-[12px] text-foreground placeholder:text-fg-placeholder min-w-0"
              style={{
                backgroundColor: "transparent",
                borderWidth: 0,
                padding: 0,
                minWidth: 0,
              }}
              placeholder={
                narrow()
                  ? "Filter…"
                  : `Filter files (/ or ${platform.os === "macos" ? "⌘F" : "Ctrl+F"})`
              }
              value={props.state.searchQuery}
              autoCorrect={false}
              autoCapitalize="none"
              submitBehavior="submit"
              onChange={(e) => props.onSearchChange(e.value)}
              onSubmit={props.onSearchSubmit}
              onFocus={props.onSearchFocus}
              onBlur={props.onSearchBlur}
            />
            <If when={hasQuery()}>
              <View class="flex-row items-center gap-0.5 shrink-0" style={{ flexShrink: 0 }}>
                <Text
                  testID="files-search-count"
                  class={`text-[10px] px-1 ${
                    props.state.searchMatchCount === 0
                      ? "text-fg-muted"
                      : "text-fg-secondary"
                  }`}
                  style={{ ...TABULAR_NUMS, flexShrink: 0, numberOfLines: 1 }}
                >
                  {matchCountLabel()}
                </Text>
                <If when={props.state.searchMatchCount > 1}>
                  <View class="flex-row items-center shrink-0" style={{ flexShrink: 0 }}>
                    <IconButton testID="files-search-prev" variant="pane" icon="arrowUp" size={12}
                      label="Previous match" hintAlign="end" focusable={false} onPress={props.onSearchPrev} />
                    <IconButton testID="files-search-next" variant="pane" icon="arrowDown" size={12}
                      label="Next match" hintAlign="end" focusable={false} onPress={props.onSearchNext} />
                  </View>
                </If>
                <IconButton testID="files-search-locate" variant="pane" size={12}
                  icon={props.state.shallowLocate?.loading ? "spinner" : "locate"}
                  active={!!props.state.shallowLocate} hintAlign="end" focusable={false}
                  label="Search subfolders (depth ≤ 2)" onPress={props.onLocateShallow} />
                <IconButton testID="files-search-clear" variant="pane" icon="close" size={12}
                  label="Clear filter" tooltip="Clear filter (Esc)" hintAlign="end" onPress={props.onSearchClear} />
              </View>
            </If>
          </View>
        </View>
      </If>
    </View>
  );
}
