// Reusable native chrome bars for CodeViewer and DiffViewer.
// Styled strictly with `src/ui` primitives and `theme.json` semantic tokens
// (Dark & Light safe, zero raw hex colors).

import { cleanup, keymap, signal, Text, View, type InputRef, type JSX } from "nsh";
import { Input } from "nsh/base";
import { Button, color, Icon, IconButton, Pressable, ProgressBar, type ColorToken, type IconName } from "../../ui";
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

/** Compact icon/text toggle button matching Zed/Nex toolbar density. */
export function ViewerToolbarToggle(props: ViewerToolbarButtonProps) {
  return (
    <Pressable
      testID={props.testID}
      label={props.label}
      selected={props.active}
      onPress={props.disabled ? undefined : props.onPress}
      class={`h-6 px-1.5 flex-row items-center gap-1 rounded-[5px] ${
        props.disabled
          ? "opacity-40"
          : props.active
            ? "bg-button-tinted border border-ring/40"
            : "hover:bg-tab-hover active:bg-toolbar-pressed"
      }`}
    >
      <Icon
        name={props.icon}
        size={13}
        tone={props.disabled ? "pane-icon-disabled" : props.active ? "link" : "fg-secondary"}
      />
      {props.children}
    </Pressable>
  );
}

/** Small text toggle chip inside the find bar (`Aa`, `W`, `.*`). */
function FindOptionChip(props: {
  label: string;
  title: string;
  active: boolean;
  onPress: () => void;
  testID?: string;
}) {
  return (
    <Pressable
      testID={props.testID}
      label={props.title}
      selected={props.active}
      onPress={props.onPress}
      class={`h-[22px] min-w-[24px] px-1.5 items-center justify-center rounded-[5px] border ${
        props.active
          ? "bg-button-tinted border-ring/50"
          : "border-transparent hover:bg-tab-hover active:bg-toolbar-pressed"
      }`}
    >
      <Text class={`font-mono text-[11px] font-medium ${props.active ? "text-link" : "text-fg-secondary"}`}>
        {props.label}
      </Text>
    </Pressable>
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
        "shift+enter": () => props.onPrevious(),
        f3: () => props.onNext(),
        "shift+f3": () => props.onPrevious(),
      },
      { when: "always", overFocused: true },
    ),
  );

  const hasQuery = () => props.query.length > 0;
  const counter = () => {
    if (props.error) return "Invalid regex";
    if (!hasQuery()) return "";
    if (props.matchCount === 0) return "No results";
    const total = props.truncated ? `${formatCount(props.matchCount)}+` : formatCount(props.matchCount);
    const current = props.currentMatch != null ? formatCount(props.currentMatch + 1) : "–";
    return `${current}/${total}`;
  };

  return (
    <View
      testID={props.testID ?? "viewer-find-bar"}
      class="min-h-9 px-2.5 py-1 flex-row items-center gap-1.5 bg-panel border-b border-pane-border"
    >
      <View
        class={`flex-1 h-7 flex-row items-center gap-1.5 px-2 rounded-(--radius-field) bg-field border ${
          props.error ? "border-destructive" : "border-field-border"
        }`}
      >
        <Icon name="search" size={13} tone="fg-placeholder" />
        <Input
          ref={(r) => {
            inputRef = r;
          }}
          testID="viewer-find-input"
          accessibilityLabel={props.placeholder ?? "Find in file"}
          class="flex-1 text-[12px] text-foreground placeholder:text-fg-placeholder"
          style={{ backgroundColor: "transparent", borderWidth: 0, padding: 0, caretColor: color("link") }}
          placeholder={props.placeholder ?? "Find…"}
          value={props.query}
          autoFocus
          autoCorrect={false}
          autoCapitalize="none"
          submitBehavior="submit"
          onChange={(e) => props.onQueryChange(e.value)}
          onSubmit={() => props.onNext()}
        />
        {hasQuery() ? (
          <IconButton
            testID="viewer-find-clear"
            icon="errorCircle"
            size={12}
            label="Clear search"
            onPress={() => {
              props.onQueryChange("");
              inputRef?.focus();
            }}
          />
        ) : null}
      </View>

      <View class="flex-row items-center gap-0.5">
        <FindOptionChip
          testID="viewer-find-case"
          label="Aa"
          title="Match Case"
          active={props.caseSensitive}
          onPress={() => props.onCaseSensitiveChange(!props.caseSensitive)}
        />
        <FindOptionChip
          testID="viewer-find-word"
          label="W"
          title="Match Whole Word"
          active={props.wholeWord}
          onPress={() => props.onWholeWordChange(!props.wholeWord)}
        />
        <FindOptionChip
          testID="viewer-find-regex"
          label=".*"
          title="Use Regular Expression"
          active={props.regex}
          onPress={() => props.onRegexChange(!props.regex)}
        />
      </View>

      {counter() ? (
        <Text
          testID="viewer-find-count"
          class={`font-mono text-[11px] px-1 ${
            props.error || (hasQuery() && props.matchCount === 0) ? "text-destructive" : "text-fg-secondary"
          }`}
        >
          {counter()}
        </Text>
      ) : null}

      <ViewerDivider />

      <IconButton
        testID="viewer-find-prev"
        icon="chevronUp"
        label="Previous Match"
        dim={!hasQuery() || props.matchCount === 0}
        disabled={!hasQuery() || props.matchCount === 0}
        onPress={props.onPrevious}
      />
      <IconButton
        testID="viewer-find-next"
        icon="chevronDown"
        label="Next Match"
        dim={!hasQuery() || props.matchCount === 0}
        disabled={!hasQuery() || props.matchCount === 0}
        onPress={props.onNext}
      />
      <IconButton
        testID="viewer-find-close"
        icon="close"
        label="Close Find"
        onPress={props.onClose}
      />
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
      invalid.set("Enter line or line:column");
      return;
    }
    const max = Math.max(1, props.maxLine);
    const clampedLine = Math.min(parsed.line, max);
    invalid.set(null);
    props.onSubmit(clampedLine, parsed.column);
  };

  return (
    <View
      testID={props.testID ?? "viewer-goto-bar"}
      class="min-h-9 px-2.5 py-1 flex-row items-center gap-2 bg-panel border-b border-pane-border"
    >
      <Text class="text-[12px] font-medium text-fg-secondary">Go to Line</Text>
      <View
        class={`w-48 h-7 flex-row items-center px-2 rounded-(--radius-field) bg-field border ${
          invalid() ? "border-destructive" : "border-field-border"
        }`}
      >
        <Input
          testID="viewer-goto-input"
          accessibilityLabel="Go to line number"
          class="flex-1 font-mono text-[12px] text-foreground placeholder:text-fg-placeholder"
          style={{ backgroundColor: "transparent", borderWidth: 0, padding: 0, caretColor: color("link") }}
          placeholder={`1–${formatCount(Math.max(1, props.maxLine))} (line:col)`}
          value={raw()}
          autoFocus
          selectTextOnFocus
          autoCorrect={false}
          autoCapitalize="none"
          submitBehavior="submit"
          onChange={(e) => {
            raw.set(e.value);
            if (invalid()) invalid.set(null);
          }}
          onSubmit={submit}
        />
      </View>
      <Button testID="viewer-goto-submit" label="Go" size="sm" variant="tinted" onPress={submit} />
      {invalid() ? (
        <Text testID="viewer-goto-error" class="text-[11px] text-destructive">
          {invalid()}
        </Text>
      ) : (
        <Text class="text-[11px] text-fg-muted">
          Max {formatCount(Math.max(1, props.maxLine))}
        </Text>
      )}
      <View class="flex-1" />
      <IconButton testID="viewer-goto-close" icon="close" label="Close Go to Line" onPress={props.onClose} />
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
      <Text class={`flex-1 text-[12px] line-clamp-2 ${textClass()}`}>{props.text}</Text>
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
          label="Dismiss"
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
      class="flex-1 items-center justify-center gap-2.5 px-6 py-8 bg-pane"
    >
      <Icon name={iconName()} size={22} tone={iconTone()} />
      <Text class="text-[13px] font-medium text-foreground text-center">{props.title}</Text>
      {props.detail ? (
        <Text class="text-[12px] text-fg-secondary text-center max-w-[440px] line-clamp-5">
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
        onPress={props.item.onPress}
        class="h-5 px-1.5 rounded-[4px] justify-center hover:bg-tab-hover active:bg-toolbar-pressed"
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

/** Compact bottom status bar (host, line/col, stats, language, encoding, size). */
export function ViewerStatusBar(props: ViewerStatusBarProps) {
  return (
    <View
      testID={props.testID ?? "viewer-status-bar"}
      class="h-6 px-2.5 flex-row items-center justify-between gap-2 bg-chrome border-t border-pane-border overflow-hidden"
    >
      <View class="flex-row items-center gap-2 overflow-hidden" style={{ flexShrink: 1 }}>
        {props.left.map((item) => (
          <StatusChip item={item} />
        ))}
      </View>
      <View class="flex-row items-center gap-2 shrink-0">
        {props.right.map((item) => (
          <StatusChip item={item} />
        ))}
      </View>
    </View>
  );
}
