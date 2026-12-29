// Header, toolbar actions, breadcrumb / return-to-cwd context strip, and
// compact filename search/filter bar for OMG 1.0's Files Inspector.
//
// Strictly uses theme.json semantic tokens and src/ui primitives. Responsive
// down to 220px narrow Inspector panels with zero horizontal overflow.

import { platform, Text, View, type FontVariantName, type InputRef } from "nsh";
import { Button as BaseButton, Input, Tooltip } from "nsh/base";
import { colorTransition, glassOn, middleTruncate } from "../../ui";
import { FilesIcon } from "./FilesIcon";
import type { FilesGlyphName } from "./icons";
import { sanitizeDisplayName } from "./paths";
import type { FilesState, PathBreadcrumb } from "./types";

const TABULAR_NUMS: { fontVariant: FontVariantName[] } = {
  fontVariant: ["tabular-nums"],
};

const NARROW_BREAKPOINT = 256;

function tooltipBubble(text: string | undefined) {
  if (!text) return undefined;
  return (
    <Tooltip class="rounded-[6px] border border-panel-border bg-panel px-2 py-1">
      <Text class="text-[11px] text-popover-foreground">{text}</Text>
    </Tooltip>
  );
}

/** Compact 22x22 toolbar icon button with fixed frame (zero layout jitter). */
function ToolbarAction(props: {
  icon: FilesGlyphName;
  label: string;
  onPress?: () => void;
  disabled?: boolean;
  active?: boolean;
  size?: number;
  testID: string;
}) {
  const hoverCls = () =>
    glassOn()
      ? "hover:bg-glass-hover active:bg-glass-pressed"
      : "hover:bg-tab-hover active:bg-toolbar-pressed";
  return (
    <BaseButton
      testID={props.testID}
      accessibilityLabel={props.label}
      tooltip={props.disabled ? undefined : tooltipBubble(props.label)}
      disabled={props.disabled}
      selected={props.active}
      onPress={props.onPress}
      class={`w-[22px] h-[22px] rounded-[5px] items-center justify-center shrink-0 ${
        props.disabled ? "" : hoverCls()
      } ${props.active ? "bg-button-tinted" : ""}`}
      style={{ flexShrink: 0, ...colorTransition() }}
    >
      <FilesIcon
        name={props.icon}
        size={props.size ?? 13}
        tone={
          props.disabled
            ? "pane-icon-disabled"
            : props.active
              ? "primary"
              : "pane-icon"
        }
      />
    </BaseButton>
  );
}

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
              tooltip={tooltipBubble(crumb.path)}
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
      {/* Row 1: Current directory title (+ inline SSH badge on wider panels) + action icons */}
      <View class="h-9 flex-row items-center pl-2.5 pr-1.5 gap-1 min-w-0">
        <View
          class="flex-1 flex-row items-center gap-1.5 min-w-0 overflow-hidden"
          style={{ flexShrink: 1, minWidth: 0 }}
          tooltip={tooltipBubble(props.state.rootPath ?? undefined)}
        >
          <FilesIcon
            name={
              !hasTarget()
                ? isRemote()
                  ? "cloudOff"
                  : "folder"
                : "folderOpen"
            }
            size={14}
            tone={hasTarget() ? "status-working" : "fg-muted"}
          />
          <Text
            testID="files-root-name"
            role="header"
            class="text-[13px] font-semibold text-foreground"
            style={{
              flexShrink: 1,
              minWidth: 0,
              numberOfLines: 1,
              textOverflow: "ellipsis",
            }}
          >
            {headerTitle()}
          </Text>
          <If when={!narrow() && isRemote() ? hostLabel() : null}>
            {(host) => (
              <View
                testID="files-host-badge"
                class={`flex-row items-center gap-1 px-1.5 h-[18px] rounded-[4px] shrink-0 ${
                  hasTarget() ? "bg-button-tinted" : "bg-destructive-bg"
                }`}
                style={{ flexShrink: 0, maxWidth: 112 }}
                tooltip={tooltipBubble(
                  hasTarget()
                    ? `SSH host: ${host()}`
                    : `SSH host: ${host()} (unavailable)`,
                )}
              >
                <FilesIcon
                  name={hasTarget() ? "cloud" : "cloudOff"}
                  size={10}
                  tone={hasTarget() ? "link" : "status-error"}
                />
                <Text
                  class={`text-[10px] font-medium ${
                    hasTarget() ? "text-link" : "text-status-error"
                  }`}
                  style={{
                    flexShrink: 1,
                    minWidth: 0,
                    numberOfLines: 1,
                    textOverflow: "ellipsis",
                  }}
                >
                  {middleTruncate(host(), 14)}
                </Text>
              </View>
            )}
          </If>
        </View>

        {/* Action buttons: fixed-size slots prevent jitter across state changes */}
        <View class="flex-row items-center gap-0.5 shrink-0" style={{ flexShrink: 0 }}>
          <ToolbarAction
            testID="files-action-parent"
            icon="arrowUp"
            label="Parent Directory (..)"
            disabled={!hasTarget() || !props.state.canNavigateUp}
            onPress={props.onParent}
          />
          <ToolbarAction
            testID="files-action-hidden"
            icon={props.state.showHidden ? "eye" : "eyeOff"}
            label={props.state.showHidden ? "Hide Hidden Files" : "Show Hidden Files"}
            active={props.state.showHidden}
            disabled={!hasTarget()}
            onPress={props.onToggleHidden}
          />
          <ToolbarAction
            testID="files-action-collapse"
            icon="collapseAll"
            label="Collapse All Folders"
            disabled={!hasTarget() || props.state.expandedPaths.length === 0}
            onPress={props.onCollapseAll}
          />
          <ToolbarAction
            testID="files-action-refresh"
            icon={props.state.refreshing ? "spinner" : "refresh"}
            label="Refresh Files"
            disabled={!hasTarget() || props.state.refreshing || props.state.rootLoading}
            onPress={props.onRefresh}
          />
          <If when={props.showClose}>
            <ToolbarAction
              testID="files-action-close"
              icon="close"
              label="Close Files Inspector"
              onPress={props.onClose}
            />
          </If>
        </View>
      </View>

      {/* Compact SSH host strip on narrow panels (< 256px) so header never crowds */}
      <If when={narrow() && isRemote() ? hostLabel() : null}>
        {(host) => (
          <View
            testID="files-host-badge"
            class="flex-row items-center gap-1.5 px-2.5 pb-1 min-w-0"
            tooltip={tooltipBubble(`SSH host: ${host()}`)}
          >
            <FilesIcon
              name={hasTarget() ? "cloud" : "cloudOff"}
              size={11}
              tone={hasTarget() ? "link" : "status-error"}
            />
            <Text
              class={`flex-1 text-[11px] font-medium ${
                hasTarget() ? "text-link" : "text-status-error"
              }`}
              style={{
                flexShrink: 1,
                minWidth: 0,
                numberOfLines: 1,
                textOverflow: "ellipsis-middle",
              }}
            >
              {host()}
            </Text>
          </View>
        )}
      </If>

      {/* Navigated-away breadcrumb context + one-click return to pane cwd */}
      <If when={hasTarget() && props.state.isNavigatedAway}>
        <View
          testID="files-nav-context"
          class="flex-row items-center gap-1 px-2 pb-1.5 min-w-0"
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
            tooltip={tooltipBubble(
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
        <View class="px-2 pb-2 pt-0.5 min-w-0">
          <View
            testID="files-search-bar"
            class="h-[26px] flex-row items-center gap-1.5 px-2 rounded-[6px] bg-field border border-field-border min-w-0"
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
                    <BaseButton
                      testID="files-search-prev"
                      accessibilityLabel="Previous match"
                      tooltip={tooltipBubble("Previous match")}
                      onPress={props.onSearchPrev}
                      class="w-[18px] h-[18px] rounded-[4px] items-center justify-center hover:bg-tab-hover"
                    >
                      <FilesIcon name="arrowUp" size={11} tone="fg-secondary" />
                    </BaseButton>
                    <BaseButton
                      testID="files-search-next"
                      accessibilityLabel="Next match"
                      tooltip={tooltipBubble("Next match")}
                      onPress={props.onSearchNext}
                      class="w-[18px] h-[18px] rounded-[4px] items-center justify-center hover:bg-tab-hover"
                    >
                      <FilesIcon name="arrowDown" size={11} tone="fg-secondary" />
                    </BaseButton>
                  </View>
                </If>
                <BaseButton
                  testID="files-search-locate"
                  accessibilityLabel="Search subfolders (depth ≤ 2)"
                  tooltip={tooltipBubble("Search subfolders (depth ≤ 2)")}
                  onPress={props.onLocateShallow}
                  class="w-[18px] h-[18px] rounded-[4px] items-center justify-center hover:bg-tab-hover"
                >
                  <FilesIcon
                    name={props.state.shallowLocate?.loading ? "spinner" : "locate"}
                    size={11}
                    tone={props.state.shallowLocate ? "link" : "fg-secondary"}
                  />
                </BaseButton>
                <BaseButton
                  testID="files-search-clear"
                  accessibilityLabel="Clear filter"
                  tooltip={tooltipBubble("Clear filter (Esc)")}
                  onPress={props.onSearchClear}
                  class="w-[18px] h-[18px] rounded-[4px] items-center justify-center hover:bg-tab-hover"
                >
                  <FilesIcon name="close" size={11} tone="fg-muted" />
                </BaseButton>
              </View>
            </If>
          </View>
        </View>
      </If>
    </View>
  );
}
