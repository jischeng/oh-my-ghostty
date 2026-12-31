// Reusable native chrome bars for CodeViewer and DiffViewer.
// Styled strictly with `src/ui` primitives and `theme.json` semantic tokens
// (Dark & Light safe, zero raw hex colors).

import { cleanup, keymap, signal, Scroll, Text, View, type InputRef, type JSX } from "nsh";
import {
  Button, Icon, IconButton, InspectorHostLabel, InspectorRefresh, Pressable, PreserveInputFocus, ProgressBar, SearchField, size, TextField,
  ToolbarToggle, tooltip, WorkspaceHeader, type ColorToken, type IconName,
} from "../../ui";
import { liveFills } from "../../ui/button";
import { t } from "../../state/i18n";
import { resumeAfterPopup } from "../../state/ui";
import type {
  GoToLineBarProps,
  ViewerBannerProps,
  ViewerFindBarProps,
  ViewerNoticeProps,
  ViewerStatusBarProps,
  ViewerStatusItem,
  ViewerToolbarButtonProps,
} from "./types";

/** Strips ASCII control chars into readable escapes for headers/titles. */
export function sanitizeInlineText(text: string): string {
  return text.replace(/[\x00-\x1f\x7f]/g, (c) => JSON.stringify(c).slice(1, -1));
}

/** Extracts the file basename from a POSIX or Windows path. */
export function displayBasename(path: string): string {
  const clean = path.replace(/[\\/]+$/, "");
  const slash = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  return slash >= 0 ? clean.slice(slash + 1) : clean;
}

/** Formats byte counts into compact human-readable strings ("512 B", "8.0 MiB"). */
export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KiB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

/** Formats integer counts with thousands separators ("100,000"). */
export function formatCount(n: number): string {
  return Math.max(0, Math.floor(n)).toLocaleString("en-US");
}

/** Compact hairline vertical divider for viewer toolbars. */
export function ViewerDivider() {
  return <View class="w-px h-3.5 bg-separator mx-0.5" />;
}

/** Keep the document identity and the close button on one line. At small
 * widths the view controls have their own row instead of hiding actions. */
export function ViewerToolbar(props: {
  id: string;
  title: string;
  path?: string;
  icon: IconName;
  detail?: JSX.Element;
  tools?: () => JSX.Element;
  stacked?: boolean;
  actions?: JSX.Element;
  reloadLabel: string;
  onReload?: () => void;
  loading?: boolean;
  onClose?: () => void;
}) {
  const header = WorkspaceHeader();
  return (
    <View testID={`${props.id}-toolbar`} class="bg-pane border-b border-separator/70 px-3">
      <View class="flex-row items-center min-w-0 gap-2" desktop={{ windowDrag: header.draggable() || undefined }}
        style={{ height: size.paneHeader, paddingLeft: header.leading(), paddingRight: header.trailing() }}>
        <Icon name={props.icon} size={14} tone="fg-secondary" />
        <View class="flex-1 min-w-0 flex-row items-center gap-1.5 overflow-hidden">
          <Text testID={`${props.id}-title`} role="header" class="shrink min-w-0 text-[13px] font-semibold text-foreground line-clamp-1"
            style={{ textOverflow: "ellipsis-middle" }} tooltip={tooltip(props.path || props.title, "bottom")}>
            {props.title}
          </Text>
          {props.detail}
        </View>
        {props.stacked ? null : props.tools?.()}
        <View class="flex-row items-center gap-0.5 shrink-0">
          {props.actions}
          {props.onReload ? (
            <InspectorRefresh testID={`${props.id}-reload`} buttonTestID={`${props.id}-reload-btn`}
              label={props.reloadLabel} isRefreshing={props.loading} onPress={props.onReload} />
          ) : null}
          {props.onClose ? (
            <IconButton testID={`${props.id}-close-btn`} icon="close" variant="pane" hintSide="bottom" hintAlign="end"
              label={t("ext.viewer.closeViewer")} tooltip={t("ext.viewer.closeViewerTooltip")} onPress={props.onClose} />
          ) : null}
        </View>
      </View>
      {props.stacked ? props.tools?.() : null}
    </View>
  );
}

export function ViewerToolbarToggle(props: ViewerToolbarButtonProps) {
  return (
    <ToolbarToggle testID={props.testID} label={props.label} icon={props.icon} selected={props.active}
      width={props.width} disabled={props.disabled} onPress={props.onPress}>
      {props.caption ? <Text class={`text-[12px] line-clamp-1 ${props.active ? "text-foreground" : "text-fg-secondary"}`}>
        {props.caption}
      </Text> : props.children}
    </ToolbarToggle>
  );
}

function FindOptionChip(props: {
  label: string;
  title: string;
  active: boolean;
  onPress: () => void;
  testID?: string;
}) {
  return (
    <ToolbarToggle testID={props.testID} label={props.title} selected={props.active} onPress={props.onPress}>
      <Text class={`font-mono text-[12px] font-medium ${props.active ? "text-foreground" : "text-fg-secondary"}`}>
        {props.label}
      </Text>
    </ToolbarToggle>
  );
}

/**
 * Compact docked Find bar for both `CodeViewer` and `DiffViewer`.
 * Binds `escape` with `{ when: "always", overFocused: true }` on mount so it
 * intercepts Escape before `EditorHost` closes the whole viewer.
 */
export function ViewerFindBar(props: ViewerFindBarProps) {
  let inputRef: InputRef | undefined;

  cleanup(
    keymap.bind(
      {
        escape: () => props.onClose(),
        "mod+f": () => {
          inputRef?.focus();
          inputRef?.setSelection(0, props.query.length);
        },
        "shift+enter": () => props.onPrevious(),
        f3: () => props.onNext(),
        "shift+f3": () => props.onPrevious(),
      },
      { when: "always", overFocused: true },
    ),
  );

  const hasQuery = () => props.query.length > 0;
  const counter = () => {
    if (props.error) return t("ext.viewer.invalidRegex");
    if (!hasQuery()) return "";
    if (props.matchCount === 0) return t("common.noResults");
    const total = props.truncated ? `${formatCount(props.matchCount)}+` : formatCount(props.matchCount);
    if (props.currentMatch == null) return props.matchCount === 1 ? t("find.oneMatch", { count: total }) : t("find.manyMatches", { count: total });
    return `${formatCount(props.currentMatch + 1)}/${total}`;
  };

  const stacked = signal(false);
  const focused = signal(false);
  resumeAfterPopup(focused, () => inputRef?.focus());
  const noMatch = () => !hasQuery() || props.matchCount === 0 || !!props.error;
  return (
    <View testID={props.testID ?? "viewer-find-bar"} onLayout={e => stacked.set(e.bounds.size.width < 420)}
      class={`px-3 py-1 gap-1.5 bg-pane border-b border-separator/70 ${stacked() ? "" : "flex-row items-center"}`}>
      <View class={stacked() ? "min-w-0" : "flex-1 min-w-0"}>
        <SearchField variant="toolbar" inputRef={r => { inputRef = r; }} autoFocus invalid={!!props.error}
          testID="viewer-find-input" label={props.placeholder ?? t("ext.viewer.findInFile")} placeholder={props.placeholder ?? t("ext.viewer.findPlaceholder")}
          value={props.query} onChange={props.onQueryChange} onSubmit={props.onNext} clearTestID="viewer-find-clear"
          onFocus={() => focused.set(true)} onBlur={() => focused.set(false)}
          onClear={() => { props.onQueryChange(""); inputRef?.focus(); }} />
      </View>
      <PreserveInputFocus.Provider value={focused}>
        <View class="flex-row items-center gap-0.5 min-w-0">
          <FindOptionChip testID="viewer-find-case" label="Aa" title={t("ext.viewer.matchCase")}
            active={props.caseSensitive} onPress={() => props.onCaseSensitiveChange(!props.caseSensitive)} />
          <FindOptionChip testID="viewer-find-word" label="W" title={t("ext.viewer.matchWholeWord")}
            active={props.wholeWord} onPress={() => props.onWholeWordChange(!props.wholeWord)} />
          <FindOptionChip testID="viewer-find-regex" label=".*" title={t("ext.viewer.useRegex")}
            active={props.regex} onPress={() => props.onRegexChange(!props.regex)} />
          <View class={`min-w-0 items-end pr-1 ${stacked() ? "flex-1" : "w-[100px]"}`}>
            {counter() ? (
              <Text testID="viewer-find-count" role="status" tooltip={tooltip(props.error || counter(), "bottom", "end")}
                class={`text-[11px] line-clamp-1 ${noMatch() ? "text-destructive" : "text-fg-secondary"}`}
                style={{ fontVariant: ["tabular-nums"] }}>{counter()}</Text>
            ) : null}
          </View>
          <IconButton testID="viewer-find-prev" icon="chevronUp" label={t("find.previousMatch")} variant="pane" hintAlign="end"
            disabled={noMatch()} onPress={props.onPrevious} />
          <IconButton testID="viewer-find-next" icon="chevronDown" label={t("find.nextMatch")} variant="pane" hintAlign="end"
            disabled={noMatch()} onPress={props.onNext} />
          <IconButton testID="viewer-find-close" icon="close" label={t("find.closeFind")} variant="pane" hintAlign="end"
            onPress={props.onClose} />
        </View>
      </PreserveInputFocus.Provider>
    </View>
  );
}

/** Parses `"42"` or `"42:10"` into 1-based `{ line, column? }`, or `null` when invalid. */
export function parseLineSpec(raw: string): { line: number; column?: number } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = /^(\d+)(?::(\d+))?$/.exec(trimmed);
  if (!match) return null;
  const line = Number(match[1]);
  const column = match[2] != null ? Number(match[2]) : undefined;
  if (!Number.isSafeInteger(line) || line < 1) return null;
  if (column != null && (!Number.isSafeInteger(column) || column < 1)) return null;
  return { line, column };
}

/**
 * Compact Go-to-Line bar (`line` or `line:col`).
 * Binds `escape` with `{ when: "always", overFocused: true }` so Escape closes
 * this bar before `EditorHost` dismisses the viewer.
 */
export function GoToLineBar(props: GoToLineBarProps) {
  let inputRef: InputRef | undefined;
  const focused = signal(false);
  resumeAfterPopup(focused, () => inputRef?.focus());
  const raw = signal(props.initialValue ?? "");
  const invalid = signal<string | null>(null);

  cleanup(
    keymap.bind(
      {
        escape: () => props.onClose(),
      },
      { when: "always", overFocused: true },
    ),
  );

  const submit = () => {
    const parsed = parseLineSpec(raw());
    if (!parsed) {
      invalid.set(t("ext.viewer.goToLineInvalid"));
      return;
    }
    const max = Math.max(1, props.maxLine);
    const clampedLine = Math.min(parsed.line, max);
    invalid.set(null);
    props.onSubmit(clampedLine, parsed.column);
  };

  const compact = signal(false);
  return (
    <View testID={props.testID ?? "viewer-goto-bar"} class="px-3 py-1 bg-pane border-b border-separator/70"
      onLayout={e => compact.set(e.bounds.size.width < 500)}>
      <View class="h-7 flex-row items-center gap-2">
        {compact() ? null : <Text class="text-[12px] font-medium text-fg-secondary">{t("ext.viewer.goToLine")}</Text>}
        <View class={compact() ? "flex-1 min-w-0" : "w-44"}>
          <TextField testID="viewer-goto-input" label={t("ext.viewer.goToLine")} mono autoFocus selectTextOnFocus
            inputRef={r => { inputRef = r; }} onFocus={() => focused.set(true)} onBlur={() => focused.set(false)}
            placeholder={`1–${formatCount(Math.max(1, props.maxLine))} (line:col)`} value={raw()}
            onChange={v => { raw.set(v); invalid.set(null); }} onSubmit={submit} />
        </View>
        <Button testID="viewer-goto-submit" label={t("ext.viewer.go")} size="sm" variant="tinted" onPress={submit} />
        {compact() ? null : <Text class="flex-1 text-[11px] text-fg-secondary line-clamp-1">
          {t("ext.viewer.maxLine", { max: formatCount(Math.max(1, props.maxLine)) })}
        </Text>}
        <IconButton testID="viewer-goto-close" icon="close" variant="pane" hintAlign="end" label={t("ext.viewer.closeGoToLine")} onPress={props.onClose} />
      </View>
      {invalid() ? <Text testID="viewer-goto-error" class="py-1 text-[11px] text-destructive">{invalid()}</Text> : null}
    </View>
  );
}

/** Inline non-blocking banner (truncation, degraded highlighting, lossy encoding, notices). */
export function ViewerBanner(props: ViewerBannerProps) {
  const tone = () => props.tone ?? "info";
  const boxClass = () =>
    tone() === "error"
      ? "bg-destructive-bg border-b border-pane-border"
      : tone() === "warning"
        ? "bg-card border-b border-pane-border"
        : "bg-button-tinted border-b border-pane-border";
  const iconTone = (): ColorToken =>
    tone() === "error" ? "destructive" : tone() === "warning" ? "status-blocked" : "link";
  const textClass = () =>
    tone() === "error" ? "text-destructive" : "text-foreground";
  const iconName = (): IconName =>
    props.icon ?? (tone() === "error" ? "errorCircle" : tone() === "warning" ? "warning" : "info");

  return (
    <View
      testID={props.testID ?? "viewer-banner"}
      class={`min-h-8 px-3 py-1 flex-row items-center gap-2 ${boxClass()}`}
    >
      <Icon name={iconName()} size={13} tone={iconTone()} />
      <Text tooltip={tooltip(props.text, "bottom")} class={`flex-1 text-[12px] line-clamp-2 ${textClass()}`}>{props.text}</Text>
      {props.secondaryActionLabel && props.onSecondaryAction ? (
        <Button
          testID={props.testID ? `${props.testID}-secondary` : "viewer-banner-secondary"}
          label={props.secondaryActionLabel}
          size="sm"
          variant="quiet"
          onPress={props.onSecondaryAction}
        />
      ) : null}
      {props.actionLabel && props.onAction ? (
        <Button
          testID={props.testID ? `${props.testID}-action` : "viewer-banner-action"}
          label={props.actionLabel}
          size="sm"
          variant={tone() === "error" ? "destructive" : "tinted"}
          onPress={props.onAction}
        />
      ) : null}
      {props.onDismiss ? (
        <IconButton
          testID={props.testID ? `${props.testID}-dismiss` : "viewer-banner-dismiss"}
          icon="close"
          size={12}
          label={t("common.dismiss")}
          onPress={props.onDismiss}
        />
      ) : null}
    </View>
  );
}

/** Full-area empty, loading, binary, unavailable, or error state. */
export function ViewerNotice(props: ViewerNoticeProps) {
  const tone = () => props.tone ?? "neutral";
  const iconName = (): IconName =>
    props.icon ?? (tone() === "error" ? "errorCircle" : tone() === "warning" ? "warning" : "file");
  const iconTone = (): ColorToken =>
    tone() === "error" ? "destructive" : tone() === "warning" ? "status-blocked" : "fg-secondary";

  return (
    <View
      testID={props.testID ?? "viewer-notice"}
      class="flex-1 items-center justify-center gap-2 px-4 py-3 bg-pane"
    >
      <Icon name={iconName()} size={22} tone={iconTone()} />
      <Text class="text-[13px] font-medium text-foreground text-center line-clamp-2">{props.title}</Text>
      {props.detail ? (
        <Text class="text-[12px] text-fg-secondary text-center max-w-[440px] line-clamp-5" tooltip={tooltip(props.detail)}>
          {props.detail}
        </Text>
      ) : null}
      {props.progress != null ? (
        <View class="w-48 pt-1">
          <ProgressBar value={props.progress} />
        </View>
      ) : null}
      {props.actionLabel || props.secondaryActionLabel ? (
        <View class="flex-row items-center gap-2 pt-1">
          {props.actionLabel && props.onAction ? (
            <Button
              testID={props.testID ? `${props.testID}-action` : "viewer-notice-action"}
              label={props.actionLabel}
              size="md"
              variant="tinted"
              onPress={props.onAction}
            />
          ) : null}
          {props.secondaryActionLabel && props.onSecondaryAction ? (
            <Button
              testID={props.testID ? `${props.testID}-secondary` : "viewer-notice-secondary"}
              label={props.secondaryActionLabel}
              size="md"
              variant="secondary"
              onPress={props.onSecondaryAction}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function statusTextClass(tone: ViewerStatusItem["tone"]): string {
  switch (tone) {
    case "accent":
      return "text-link";
    case "success":
      return "text-success";
    case "warning":
      return "text-status-blocked";
    case "error":
      return "text-destructive";
    case "default":
      return "text-foreground";
    default:
      return "text-fg-secondary";
  }
}

function statusIconTone(tone: ViewerStatusItem["tone"]): ColorToken {
  switch (tone) {
    case "accent":
      return "link";
    case "success":
      return "success";
    case "warning":
      return "status-blocked";
    case "error":
      return "destructive";
    case "default":
      return "foreground";
    default:
      return "fg-secondary";
  }
}

function StatusChip(props: { item: ViewerStatusItem }) {
  const content = () => (
    <View class="flex-row items-center gap-1">
      {props.item.icon ? <Icon name={props.item.icon} size={11} tone={statusIconTone(props.item.tone)} /> : null}
      <Text
        class={`${props.item.mono ? "font-mono " : ""}text-[11px] line-clamp-1 ${statusTextClass(props.item.tone)}`}
      >
        {props.item.label}
      </Text>
    </View>
  );

  if (props.item.onPress) {
    return (
      <Pressable
        testID={props.item.testID}
        label={props.item.label}
        tooltip={props.item.label}
        hintAlign="end"
        onPress={props.item.onPress}
        class={liveFills("h-5 px-1.5 rounded-[4px] justify-center hover:bg-tab-hover active:bg-toolbar-pressed")}
      >
        {content()}
      </Pressable>
    );
  }
  return (
    <View testID={props.item.testID} class="h-5 px-1 justify-center">
      {content()}
    </View>
  );
}

/** Keep host identity in sight. Stats scroll together, even when a very
 * narrow editor cannot fit all the metadata on one line. */
export function ViewerStatusBar(props: ViewerStatusBarProps) {
  return (
    <If when={!!props.host || props.left.length > 0 || props.right.length > 0}>
      <View testID={props.testID ?? "viewer-status-bar"}
        class="h-6 px-2 flex-row items-center gap-1.5 bg-pane border-t border-separator/70 min-w-0">
        {props.host ? <InspectorHostLabel testID={props.hostTestID} host={props.host.host} remote={props.host.remote} /> : null}
        <Scroll horizontal scrollbar={false} class="flex-1 min-w-0" contentClass="grow flex-row items-center gap-1">
          {props.left.map(item => <StatusChip item={item} />)}
          <View class="flex-1" />
          {props.right.map(item => <StatusChip item={item} />)}
        </Scroll>
      </View>
    </If>
  );
}
