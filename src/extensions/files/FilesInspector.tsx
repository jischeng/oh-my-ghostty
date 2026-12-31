// Native Files Inspector panel for OMG 1.0 (Nex NSH + TSX).
//
// Architectural boundaries:
// - Strictly read-only v1 (open, expand/collapse, search/locate, copy path/relative/name,
//   insert shell-quoted path into terminal — NO delete, move, or rename).
// - All filesystem and Git queries execute through `FilesController` + `FilesHostAdapter`
//   bound to the focused pane's verified `PaneTarget` (zero direct SSH, zero local fallback).
// - Uses Nex's design system (`src/ui` + `theme.json` tokens) so Dark, Light, and Glass
//   appearances work seamlessly down to 220px narrow Inspector panels.

import {
  cleanup,
  computed,
  effect,
  keymap,
  List,
  signal,
  Text,
  untracked,
  View,
  type FontVariantName,
  type InputRef,
  type JSX,
  type ListRef,
  type Point,
  type ViewRef,
} from "nsh";
import { Button, colorTransition, InspectorNote, middleTruncate, rowFill, tooltip, type IconTone } from "../../ui";
import { t } from "../../state/i18n";
import { openSettings, resumeAfterPopup } from "../../state/ui";
import { createFilesController, filesTargetKey } from "./controller";
import {
  buildContextMenuItems,
  FileContextMenu,
  type FileContextActionId,
  type FileContextMenuTarget,
} from "./FileContextMenu";
import { FILE_ROW_HEIGHT, FileRow } from "./FileRow";
import { FilesSearchNavigation, FilesToolbar } from "./FilesToolbar";
import { createNexFilesHostAdapter } from "./host";
import { FilesIcon } from "./FilesIcon";
import { resolveShallowMatchIcon, type FilesGlyphName } from "./icons";
import { sanitizeDisplayName } from "./paths";
import type {
  DirectoryErrorCode,
  FilesCachedSnapshot,
  FilesController,
  FilesHostAdapter,
  FilesState,
  FlattenedFileRow,
  PaneTarget,
  ShallowLocateMatch,
  TargetStatus,
} from "./types";

const TABULAR_NUMS: { fontVariant: FontVariantName[] } = {
  fontVariant: ["tabular-nums"],
};

const NARROW_BREAKPOINT = 256;
const NOTICE_DURATION_MS = 1800;
const COLD_LOADING_DELAY_MS = 150;
const MAX_CACHE_ENTRIES = 6;

/** Target-keyed pure-data snapshot caches (zero live listeners or timers retained). */
const nexFilesCache = new Map<string, FilesCachedSnapshot>();
const adapterFilesCaches = new WeakMap<FilesHostAdapter, Map<string, FilesCachedSnapshot>>();

function cacheMapFor(externalAdapter?: FilesHostAdapter): Map<string, FilesCachedSnapshot> {
  if (!externalAdapter) return nexFilesCache;
  let map = adapterFilesCaches.get(externalAdapter);
  if (!map) {
    map = new Map();
    adapterFilesCaches.set(externalAdapter, map);
  }
  return map;
}

function readFilesCache(
  externalAdapter: FilesHostAdapter | undefined,
  target: PaneTarget | null,
): FilesCachedSnapshot | null {
  if (!target) return null;
  const map = cacheMapFor(externalAdapter);
  const key = filesTargetKey(target);
  const hit = map.get(key);
  if (!hit) return null;
  map.delete(key);
  map.set(key, hit);
  return hit;
}

function writeFilesCache(
  externalAdapter: FilesHostAdapter | undefined,
  snapshot: FilesCachedSnapshot | null,
) {
  if (!snapshot) return;
  const map = cacheMapFor(externalAdapter);
  map.delete(snapshot.targetKey);
  map.set(snapshot.targetKey, snapshot);
  while (map.size > MAX_CACHE_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export interface FilesInspectorProps {
  /** Keep the tree mounted under a preview, but let the front surface own its keys. */
  readonly keyboardSuspended?: boolean;
  /** Tell the host when the tree or filter takes or releases the keyboard. */
  readonly onFocusChange?: (focused: boolean) => void;
  /** Injectable host adapter (defaults to `createNexFilesHostAdapter(...)` when omitted). */
  readonly adapter?: FilesHostAdapter;
  /** Optional pre-created controller (caller retains ownership and disposal if provided). */
  readonly controller?: FilesController;
  /** Called when the user opens a file (`path` is the raw absolute path on `target`'s host). */
  readonly onOpenFile?: (target: PaneTarget, path: string) => void | Promise<void>;
  /** Called when the user inserts a path into the terminal (`path` is absolute on `target`'s host). */
  readonly onInsertPath?: (target: PaneTarget, path: string) => void | Promise<void>;
  /** Called when the user presses Close. When omitted (and adapter.onClose omitted), Close is hidden. */
  readonly onClose?: () => void;
  /** Initial dotfiles visibility (default `false`). */
  readonly initialShowHidden?: boolean;
  /** Explicit width override for deterministic narrow/wide layout testing; auto-measured via `onLayout` when omitted. */
  readonly width?: number;
  /** Root `testID` (default `"files-inspector"`). */
  readonly testID?: string;
}

function unavailableMeta(status: TargetStatus): {
  icon: FilesGlyphName;
  tone: IconTone;
  title: string;
  detail: string;
} {
  const host = status.hostLabel ? middleTruncate(status.hostLabel, 24) : null;
  switch (status.kind) {
    case "reconnecting":
      return {
        icon: "spinner",
        tone: "status-working",
        title: host ? `Reconnecting to ${host}` : "Reconnecting…",
        detail: status.message ?? "Waiting for remote connection. Local files are not shown.",
      };
    case "connecting":
      return {
        icon: "spinner",
        tone: "status-working",
        title: host ? `Connecting to ${host}` : "Connecting…",
        detail: status.message ?? "Waiting for remote session…",
      };
    case "disconnected":
      return {
        icon: "cloudOff",
        tone: "status-error",
        title: host ? `Disconnected from ${host}` : "Remote disconnected",
        detail: status.message ?? "Remote host is disconnected. Local files are not shown.",
      };
    case "attention":
      return {
        icon: "warning",
        tone: "status-blocked",
        title: host ? `Attention needed on ${host}` : "SSH attention required",
        detail: status.message ?? "Check SSH credentials or host key and retry connection.",
      };
    case "session-gone":
      return {
        icon: "cloudOff",
        tone: "status-error",
        title: host ? `Session ended on ${host}` : "Remote session ended",
        detail: status.message ?? "The remote terminal session is no longer available.",
      };
    case "unmanaged-remote":
      return {
        icon: "cloudOff",
        tone: "fg-secondary",
        title: t("ext.files.unmanagedTitle"),
        detail: t("ext.files.unmanagedDetail"),
      };
    case "server-disconnected":
      return {
        icon: "warning",
        tone: "fg-secondary",
        title: t("ext.files.serverOfflineTitle"),
        detail: status.message ?? t("ext.files.serverOfflineDetail"),
      };
    case "protocol-unsupported":
      return {
        icon: "warning",
        tone: "status-blocked",
        title: "Protocol update required",
        detail: status.message ?? "Restart with the OMG session server supporting protocol 9.",
      };
    case "no-pane":
      return {
        icon: "folder",
        tone: "fg-muted",
        title: t("ext.files.noPaneTitle"),
        detail: status.message ?? t("ext.files.noPaneDetail"),
      };
    default:
      return {
        icon: status.isRemote ? "cloud" : "folder",
        tone: "fg-secondary",
        title: host ? `Waiting for ${host}` : "Directory unavailable",
        detail: status.message ?? "Waiting for a verified host and working directory.",
      };
  }
}

function errorMeta(code: DirectoryErrorCode): {
  icon: FilesGlyphName;
  tone: IconTone;
  title: string;
} {
  switch (code) {
    case "permission-denied":
      return { icon: "lock", tone: "status-error", title: t("ext.files.permissionDenied") };
    case "not-found":
      return { icon: "warning", tone: "status-blocked", title: t("ext.files.dirNotFound") };
    case "not-a-directory":
      return { icon: "warning", tone: "status-blocked", title: t("ext.files.notADirectory") };
    case "timeout":
      return { icon: "warning", tone: "status-blocked", title: t("ext.files.timedOut") };
    case "output-limit":
      return { icon: "warning", tone: "status-blocked", title: t("ext.files.listingTooLarge") };
    case "transport-error":
      return { icon: "cloudOff", tone: "status-error", title: t("ext.files.remoteFailed") };
    default:
      return { icon: "warning", tone: "status-error", title: t("ext.files.unableToRead") };
  }
}

/** Centered empty/loading/error/unavailable state inside the tree viewport,
 * optically matched to InspectorNote. */
function CenterState(props: {
  testID: string;
  icon: FilesGlyphName;
  tone: IconTone;
  title: string;
  detail?: string;
  children?: JSX.Element;
}) {
  return (
    <View
      testID={props.testID}
      class="flex-1 items-center justify-center px-4 py-5 gap-2 min-w-0"
      style={{ paddingBottom: 32 }}
    >
      <FilesIcon name={props.icon} size={18} tone={props.tone} />
      <Text
        class="text-[12px] font-medium text-foreground text-center"
        style={{ numberOfLines: 2, textOverflow: "ellipsis" }}
      >
        {props.title}
      </Text>
      <If when={props.detail}>
        {(text) => (
          <Text
            class="text-[11px] text-fg-secondary text-center line-clamp-4"
            style={{ maxWidth: 240 }}
          >
            {text()}
          </Text>
        )}
      </If>
      <If when={props.children}>
        <View class="flex-row items-center justify-center flex-wrap gap-1.5 pt-1">
          {props.children}
        </View>
      </If>
    </View>
  );
}

/** Reactive unavailable/disconnected/reconnecting state panel. */
function UnavailableState(props: { status: TargetStatus }) {
  const meta = computed(() => unavailableMeta(props.status));
  const detail = () => {
    const { title, detail } = meta();
    return detail.startsWith(title) ? detail.slice(title.length).replace(/^[. …]+/, "") : detail;
  };
  return (
    <If
      when={props.status.kind === "unmanaged-remote"}
      else={
        <CenterState
          testID="files-unavailable-state"
          icon={meta().icon}
          tone={meta().tone}
          title={meta().title}
          detail={detail()}
        />
      }
    >
      <InspectorNote
        testID="files-unavailable-state"
        icon="cloud"
        title={t("ext.files.unmanagedTitle")}
        text={t("ext.files.unmanagedDetail")}
        action={{
          label: t("workspace.openRemoteHosts"),
          testID: "files-open-remote-hosts",
          onPress: () => openSettings("remote-hosts"),
        }}
      />
    </If>
  );
}

/** Bounded depth ≤ 2 subfolder search results panel. */
function ShallowLocatePanel(props: {
  state: FilesState;
  onSelectMatch: (match: ShallowLocateMatch) => void;
  onDismiss: () => void;
}) {
  const locate = () => props.state.shallowLocate;
  return (
    <If when={locate()}>
      {(res) => (
        <View
          testID="files-shallow-panel"
          class="border-t border-separator bg-muted/60 max-h-[45%] min-h-[72px] shrink-0"
        >
          <View class="h-7 flex-row items-center justify-between px-2.5 gap-1 border-b border-separator/70">
            <Text
              class="flex-1 text-[11px] font-semibold text-fg-secondary"
              style={{
                flexShrink: 1,
                minWidth: 0,
                numberOfLines: 1,
                textOverflow: "ellipsis",
              }}
            >
              {res().loading
                ? t("ext.files.searchingSubfolders")
                : t("ext.files.subfoldersCount", { count: `${res().matches.length}${res().truncated ? "+" : ""}` })}
            </Text>
            <Button
              testID="files-shallow-dismiss"
              label={t("common.done")}
              variant="link"
              size="sm"
              onPress={props.onDismiss}
            />
          </View>
          <If when={res().error}>
            {(err) => (
              <View class="px-2.5 py-2">
                <Text class="text-[11px] text-destructive">{err()}</Text>
              </View>
            )}
          </If>
          <If when={!res().loading && !res().error && res().matches.length === 0}>
            <View class="px-2.5 py-2.5">
              <Text class="text-[11px] text-fg-muted">
                {t("ext.files.noSubfolderMatches", { count: res().scannedDirs })}
              </Text>
            </View>
          </If>
          <If when={res().matches.length > 0}>
            <List
              testID="files-shallow-list"
              style={{ height: Math.min(160, Math.max(26, res().matches.length * 26 + 4)) }}
              contentClass="py-0.5"
              each={res().matches}
              keyExtractor={(m) => m.path}
              estimatedItemSize={26}
            >
              {(match, idx) => {
                const icon = () => resolveShallowMatchIcon(match());
                const parentRel = () => {
                  const rel = match().relativePath;
                  const slash = rel.lastIndexOf("/");
                  return slash > 0 ? rel.slice(0, slash) : "";
                };
                const hovered = signal(false);
                return (
                  <View class="px-1" style={{ height: 26 }}>
                    <View
                      testID={`files-shallow-result-${idx()}`}
                      role="button"
                      accessibilityLabel={`Reveal ${match().relativePath}`}
                      class="flex-1 flex-row items-center gap-1.5 px-1.5 rounded-[5px] min-w-0 overflow-hidden"
                      style={{ ...colorTransition(), backgroundColor: rowFill(false, hovered()) }}
                      onMouseEnter={() => hovered.set(true)}
                      onMouseLeave={() => hovered.set(false)}
                      onPress={() => props.onSelectMatch(match())}
                    >
                      <FilesIcon name={icon().glyph} size={13} tone={icon().tone} />
                      <Text
                        class="text-[12px] text-foreground"
                        style={{
                          flexShrink: 1,
                          minWidth: 0,
                          numberOfLines: 1,
                          textOverflow: "ellipsis",
                        }}
                      >
                        {sanitizeDisplayName(match().name)}
                      </Text>
                      <If when={parentRel()}>
                        {(dir) => (
                          <Text
                            class="text-[10px] text-fg-muted"
                            style={{
                              flexShrink: 2,
                              minWidth: 0,
                              numberOfLines: 1,
                              textOverflow: "ellipsis-middle",
                            }}
                          >
                            {sanitizeDisplayName(dir())}
                          </Text>
                        )}
                      </If>
                    </View>
                  </View>
                );
              }}
            </List>
          </If>
        </View>
      )}
    </If>
  );
}

export function FilesInspector(props: FilesInspectorProps) {
  // Resolve controller synchronously on first mount so `ctrl()` is never null,
  // and switch cleanly if an injected `controller` or `adapter` prop changes.
  let ownedController: FilesController | null = null;
  let boundAdapter: FilesHostAdapter | null = null;
  let savedScrollY = 0;
  let pendingRestoreScrollY = 0;

  const persistCurrentCache = () => {
    const snap = ownedController?.exportCache?.();
    if (!snap) return;
    writeFilesCache(props.adapter, { ...snap, scrollY: savedScrollY });
  };

  const disposeOwned = () => {
    if (ownedController) {
      persistCurrentCache();
      ownedController.dispose();
      ownedController = null;
    }
  };

  const resolveInitialController = (): FilesController => {
    if (props.controller) {
      boundAdapter = props.adapter ?? null;
      return props.controller;
    }
    const adapter =
      props.adapter ??
      createNexFilesHostAdapter({
        onOpenFile: props.onOpenFile,
        onInsertPath: props.onInsertPath,
        onClose: props.onClose,
      });
    boundAdapter = adapter;
    const cached = readFilesCache(props.adapter, adapter.getTarget());
    if (cached && cached.scrollY > 0) {
      savedScrollY = cached.scrollY;
      pendingRestoreScrollY = cached.scrollY;
    }
    ownedController = createFilesController({
      adapter,
      onOpenFile: props.onOpenFile,
      onInsertPath: props.onInsertPath,
      onClose: props.onClose,
      initialShowHidden: props.initialShowHidden,
      initialCache: cached,
    });
    return ownedController;
  };

  const activeController = signal<FilesController>(untracked(resolveInitialController));

  effect(() => {
    const externalController = props.controller;
    const externalAdapter = props.adapter;
    untracked(() => {
      if (externalController) {
        if (activeController() === externalController) return;
        disposeOwned();
        boundAdapter = externalAdapter ?? null;
        activeController.set(externalController);
        return;
      }

      if (!externalAdapter) {
        if (ownedController && boundAdapter) return;
      } else if (ownedController && boundAdapter === externalAdapter) {
        return;
      }

      const adapter =
        externalAdapter ??
        createNexFilesHostAdapter({
          onOpenFile: props.onOpenFile,
          onInsertPath: props.onInsertPath,
          onClose: props.onClose,
        });

      disposeOwned();
      boundAdapter = adapter;
      const cached = readFilesCache(externalAdapter, adapter.getTarget());
      savedScrollY = cached?.scrollY ?? 0;
      pendingRestoreScrollY = savedScrollY;
      ownedController = createFilesController({
        adapter,
        onOpenFile: props.onOpenFile,
        onInsertPath: props.onInsertPath,
        onClose: props.onClose,
        initialShowHidden: props.initialShowHidden,
        initialCache: cached,
      });
      activeController.set(ownedController);
    });
  });

  // Bridge custom adapters whose `getTarget()` / `getTargetStatus()` read NSH
  // signals directly without implementing `onTargetChange`.
  effect(() => {
    const adapter = props.adapter;
    const ctrl = activeController();
    if (!adapter || adapter.onTargetChange) return;
    adapter.getTarget();
    adapter.getTargetStatus?.();
    untracked(() => ctrl.syncTarget());
  });

  // UI-local state (panel geometry, focus, context menu, transient action notice).
  const measuredSize = signal({ width: 300, height: 600 });
  const panelPageOrigin = signal<Point>({ x: 0, y: 0 });
  const listHeight = signal(0);
  const panelFocused = signal(false);
  // The input's focus event arrives before the ancestor's focus-in event.
  // Notify the host immediately so a pending PTY focus restore cannot win.
  const setPanelFocused = (focused: boolean) => {
    panelFocused.set(focused);
    props.onFocusChange?.(focused);
  };
  const searchFocused = signal(false);
  const searchOpen = signal(false);
  const contextMenu = signal<FileContextMenuTarget | null>(null);
  const contextMenuIndex = signal(0);
  const transientNotice = signal<string | null>(null);
  const scrollRevealTick = signal(0);
  const showColdLoading = signal(false);

  let rootRef: ViewRef | undefined;
  let searchInputRef: InputRef | undefined;
  let listRef: ListRef | undefined;
  let noticeTimer: ReturnType<typeof setTimeout> | null = null;
  let coldLoadingTimer: ReturnType<typeof setTimeout> | null = null;
  let unmounted = false;

  const refreshPanelOrigin = () => {
    void rootRef?.measure().then((m) => {
      if (!unmounted && m) {
        panelPageOrigin.set(m.pagePosition);
        measuredSize.set({
          width: m.bounds.size.width,
          height: m.bounds.size.height,
        });
      }
    });
  };

  const clearNoticeTimer = () => {
    if (noticeTimer !== null) {
      clearTimeout(noticeTimer);
      noticeTimer = null;
    }
  };

  const showNotice = (text: string) => {
    clearNoticeTimer();
    transientNotice.set(text);
    noticeTimer = setTimeout(() => {
      noticeTimer = null;
      transientNotice.set(null);
    }, NOTICE_DURATION_MS);
  };

  cleanup(() => {
    unmounted = true;
    clearNoticeTimer();
    if (coldLoadingTimer !== null) clearTimeout(coldLoadingTimer);
    disposeOwned();
  });

  const ctrl = () => activeController();
  const state = () => ctrl().state();
  const rows = () => ctrl().rows();
  const showSearch = computed(() => searchOpen() || !!state().searchQuery);

  // Delay cold-start loading spinner by 150ms so fast local directories never flash.
  effect(() => {
    const waitingCold = state().target !== null && state().rootLoading && rows().length === 0;
    untracked(() => {
      if (coldLoadingTimer !== null) {
        clearTimeout(coldLoadingTimer);
        coldLoadingTimer = null;
      }
      if (!waitingCold) {
        showColdLoading.set(false);
        return;
      }
      coldLoadingTimer = setTimeout(() => {
        coldLoadingTimer = null;
        if (!unmounted) showColdLoading.set(true);
      }, COLD_LOADING_DELAY_MS);
    });
  });

  // Evict cached snapshot on disconnect so stale remote trees are never revived.
  effect(() => {
    const s = state();
    if (s.targetStatus.kind === "disconnected" || s.targetStatus.kind === "session-gone") {
      const map = cacheMapFor(props.adapter);
      if (s.targetStatus.hostLabel) {
        const needle = `ssh:${s.targetStatus.hostLabel}:`;
        for (const key of [...map.keys()]) {
          if (key.includes(needle)) map.delete(key);
        }
      }
    }
  });

  const panelWidth = () => props.width ?? measuredSize().width;
  const effectiveBounds = () => ({
    x: panelPageOrigin().x,
    y: panelPageOrigin().y,
    width: panelWidth(),
    height: measuredSize().height,
  });
  const narrow = () => panelWidth() < NARROW_BREAKPOINT;

  const showCloseButton = () =>
    Boolean(props.onClose || props.adapter?.onClose);

  // Dismiss any open context menu strictly when target or root directory changes
  // (NOT on selection changes triggered by opening the menu itself).
  let lastMenuTarget: PaneTarget | null = untracked(() => state().target);
  let lastMenuRoot: string | null = untracked(() => state().rootPath);
  effect(() => {
    const s = state();
    const changed = s.target !== lastMenuTarget || s.rootPath !== lastMenuRoot;
    lastMenuTarget = s.target;
    lastMenuRoot = s.rootPath;
    if (changed) {
      untracked(() => {
        savedScrollY = 0;
        pendingRestoreScrollY = 0;
        if (contextMenu()) contextMenu.set(null);
        if (searchOpen()) {
          searchOpen.set(false);
          searchFocused.set(false);
          setPanelFocused(false);
        }
      });
    }
  });

  // Auto-scroll selected row into view when selection moves via keyboard / search jump / reveal.
  const requestScrollReveal = () => {
    scrollRevealTick.set(untracked(scrollRevealTick) + 1);
  };

  const revealIndexInList = async (idx: number) => {
    const list = listRef;
    if (!list || idx < 0) return;
    try {
      const pos = await list.measureScrollPosition();
      const currentRows = untracked(rows);
      const selected = untracked(() => state().selectedPath);
      if (idx >= currentRows.length || currentRows[idx]?.path !== selected) {
        return;
      }
      if (!pos) {
        list.scrollToIndex({ index: idx, viewPosition: 0.5, animated: false });
        return;
      }
      if (idx < pos.index || (idx === pos.index && pos.offset > 0)) {
        list.scrollToIndex({ index: idx, viewPosition: 0, animated: false });
        return;
      }
      const viewportH = untracked(listHeight);
      const bottom = -pos.offset + (idx - pos.index + 1) * FILE_ROW_HEIGHT;
      if (viewportH > 0 && bottom > viewportH) {
        list.scrollToIndex({ index: idx, viewPosition: 1, animated: false });
      }
    } catch {
      list.scrollToIndex({ index: idx, viewPosition: 0.5, animated: false });
    }
  };

  effect(() => {
    const tick = scrollRevealTick();
    if (tick === 0) return;
    const selected = state().selectedPath;
    const all = rows();
    if (!selected) return;
    const idx = all.findIndex((r) => r.rowKind === "entry" && r.path === selected);
    if (idx < 0) return;
    void revealIndexInList(idx);
  });

  const focusPanelRoot = () => {
    setPanelFocused(true);
    searchFocused.set(false);
    rootRef?.focus();
  };

  const focusSearchField = () => {
    if (!state().target || props.keyboardSuspended) return;
    contextMenu.set(null);
    setPanelFocused(true);
    if (!searchOpen()) {
      searchOpen.set(true); // The mounted field takes focus.
    } else {
      searchInputRef?.focus();
      searchInputRef?.setSelection(0, state().searchQuery.length);
    }
  };

  const closeSearch = () => {
    ctrl().clearSearch();
    searchOpen.set(false);
    searchInputRef = undefined;
    focusPanelRoot();
  };

  // Restore the panel's ownership synchronously, before the pending
  // terminal focus check runs and before AppKit delivers the focus event.
  resumeAfterPopup(searchFocused, () => {
    if (!searchOpen() || !state().target) return;
    setPanelFocused(true);
    searchFocused.set(true);
    searchInputRef?.focus();
  });
  resumeAfterPopup(() => panelFocused() && !searchFocused(), focusPanelRoot);

  const dismissMenuAndRefocus = () => {
    contextMenu.set(null);
    focusPanelRoot();
  };

  const handleRowActivate = (row: FlattenedFileRow) => {
    if (!row.entry) return;
    contextMenu.set(null);
    focusPanelRoot();
    ctrl().select(row.entry.path);
    if (row.entry.isDirectory) {
      void ctrl().toggleExpand(row.entry.path);
    } else {
      void ctrl().openFile(row.entry.path);
    }
  };

  const handleOpenContextMenu = (row: FlattenedFileRow, at: Point) => {
    if (!row.entry) return;
    focusPanelRoot();
    ctrl().select(row.entry.path);
    refreshPanelOrigin();
    contextMenuIndex.set(0);
    contextMenu.set({
      entry: row.entry,
      isExpanded: row.isExpanded,
      at,
    });
  };

  const runContextAction = async (action: FileContextActionId) => {
    const menu = untracked(contextMenu);
    if (!menu) return;
    const entry = menu.entry;
    contextMenu.set(null);
    focusPanelRoot();

    switch (action) {
      case "open": {
        await ctrl().openFile(entry.path);
        break;
      }
      case "toggle": {
        await ctrl().toggleExpand(entry.path);
        break;
      }
      case "copyPath": {
        const res = await ctrl().copyPath(entry.path);
        if (res.ok) showNotice(t("ext.files.copiedPath"));
        break;
      }
      case "copyRelativePath": {
        const res = await ctrl().copyRelativePath(entry.path);
        if (res.ok) showNotice("Copied relative path");
        break;
      }
      case "copyName": {
        const res = await ctrl().copyName(entry.path);
        if (res.ok) showNotice("Copied name");
        break;
      }
      case "insertPath": {
        const res = await ctrl().insertPath(entry.path);
        if (res.ok) showNotice("Inserted path");
        break;
      }
    }
  };

  const handleSearchSubmit = () => {
    const current = untracked(state);
    if (!current.searchQuery.trim()) {
      closeSearch();
      return;
    }
    if (current.searchMatchCount > 0) {
      const next = ctrl().nextSearchMatch();
      if (next) requestScrollReveal();
      focusPanelRoot();
      return;
    }
    void ctrl().locateShallow();
  };

  const handleShallowMatchSelect = async (match: ShallowLocateMatch) => {
    const owner = ctrl();
    const target = owner.state().target;
    owner.clearSearch();
    searchOpen.set(false);
    // Expanding an ancestor can cross a pane switch or an unmount.
    // Never hand the old path to a controller for the new host.
    if (!await owner.revealPath(match.path) || owner !== ctrl() || owner.state().target !== target) return;
    requestScrollReveal();
    focusPanelRoot();
    if (!match.isDirectory) await owner.openFile(match.path);
  };

  // Focus-scoped keyboard navigation:
  // Zero bindings registered while focus is outside the Files Inspector panel,
  // ensuring terminal typing is never intercepted.
  effect(() => {
    // AppKit can deliver focus-in for the clicked row after a preview mounts.
    // A late tree binding would take Find, Escape and arrows from the viewer.
    if (props.keyboardSuspended) return;
    const menu = contextMenu();
    const inSearch = searchFocused();
    const inPanel = panelFocused();
    if (!menu && !inSearch && !inPanel) return;

    const offs: Array<() => void> = [];
    const bind = (
      key: string,
      fn: () => void,
      opts: { when?: "always" | "notEditing"; repeat?: boolean; forFocus?: boolean; overFocused?: boolean } = {},
    ) => {
      try {
        offs.push(keymap.bind(key, fn, opts));
      } catch {
        // Ignore unavailable bindings safely on platforms that reserve a key.
      }
    };

    if (menu) {
      const items = buildContextMenuItems(menu.entry, menu.isExpanded);
      const count = items.length;
      const move = (delta: number) => {
        contextMenuIndex.update((i) => (i + delta + count) % count);
      };
      bind("down", () => move(1), { when: "always", overFocused: true, repeat: true });
      bind("up", () => move(-1), { when: "always", overFocused: true, repeat: true });
      bind("home", () => contextMenuIndex.set(0), { when: "always", overFocused: true });
      bind("end", () => contextMenuIndex.set(count - 1), { when: "always", overFocused: true });
      bind("enter", () => {
        const chosen = items[untracked(contextMenuIndex)];
        if (chosen) void runContextAction(chosen.id);
      }, { when: "always", overFocused: true });
      bind("escape", dismissMenuAndRefocus, { when: "always", overFocused: true });
    } else if (inSearch) {
      bind("escape", closeSearch, { when: "always", overFocused: true });
      bind("down", () => {
        focusPanelRoot();
        const next = ctrl().selectNext();
        if (next) requestScrollReveal();
      }, { when: "always", overFocused: true });
      bind("up", () => {
        focusPanelRoot();
        const prev = ctrl().selectPrev();
        if (prev) requestScrollReveal();
      }, { when: "always", overFocused: true });
      bind("mod+f", focusSearchField, { when: "always", overFocused: true });
    } else if (inPanel) {
      const treeOpts = { when: "notEditing" as const, forFocus: true, overFocused: true };
      bind("down", () => {
        const next = ctrl().selectNext();
        if (next) requestScrollReveal();
      }, { ...treeOpts, repeat: true });
      bind("up", () => {
        const prev = ctrl().selectPrev();
        if (prev) requestScrollReveal();
      }, { ...treeOpts, repeat: true });
      bind("home", () => {
        const first = ctrl().selectFirst();
        if (first) requestScrollReveal();
      }, treeOpts);
      bind("end", () => {
        const last = ctrl().selectLast();
        if (last) requestScrollReveal();
      }, treeOpts);
      bind("right", () => {
        void ctrl().handleRightArrow().then(() => requestScrollReveal());
      }, treeOpts);
      bind("left", () => {
        ctrl().handleLeftArrow();
        requestScrollReveal();
      }, treeOpts);
      bind("enter", () => {
        void ctrl().activate();
      }, treeOpts);
      bind("/", focusSearchField, treeOpts);
      bind("mod+f", focusSearchField, { when: "always", forFocus: true, overFocused: true });
      bind("escape", () => {
        const s = untracked(state);
        if (searchOpen() || s.searchQuery || s.shallowLocate) {
          closeSearch();
          return;
        }
        setPanelFocused(false);
        rootRef?.blur();
      }, { when: "always", forFocus: true, overFocused: true });
    }

    cleanup(() => {
      for (const off of offs) off();
    });
  });

  // Footer summary text (item count, git dirty summary, or transient action feedback)
  const footerSummary = computed(() => {
    const s = state();
    if (!s.target || !s.rootPath) return "";
    const parts: string[] = [];
    if (s.rootTotalCount > 0) {
      parts.push(
        `${s.rootTotalCount.toLocaleString()} ${s.rootTotalCount === 1 ? "item" : "items"}`,
      );
    }
    const dirtyCount = s.git ? Object.keys(s.git.files).length : 0;
    if (dirtyCount > 0) {
      parts.push(`${dirtyCount} Git`);
    }
    if (s.rootTruncated) {
      parts.push("truncated");
    }
    return parts.join(" · ");
  });

  return (
    <View
      testID={props.testID ?? "files-inspector"}
      ref={(r) => {
        rootRef = r;
      }}
      focusable
      accessibilityLabel="Files Inspector"
      class="flex-1 relative overflow-hidden min-w-0"
      style={props.width !== undefined ? { width: props.width } : undefined}
      onLayout={(e) => {
        measuredSize.set({
          width: e.bounds.size.width,
          height: e.bounds.size.height,
        });
        refreshPanelOrigin();
      }}
      onFocusIn={() => setPanelFocused(true)}
      onFocusOut={() => {
        setPanelFocused(false);
        searchFocused.set(false);
      }}
    >
      {/* Header, actions, breadcrumb / return-to-cwd bar, and search input */}
      <FilesToolbar
        state={state()}
        panelWidth={panelWidth()}
        showClose={showCloseButton()}
        searchOpen={showSearch()}
        onSearchOpen={focusSearchField}
        onSearchClose={closeSearch}
        searchInputRef={(r) => {
          searchInputRef = r;
        }}
        onParent={() => void ctrl().navigateToParent()}
        onToggleHidden={() => ctrl().toggleShowHidden()}
        onCollapseAll={() => ctrl().collapseAll()}
        onRefresh={() => void ctrl().refresh()}
        onClose={() => ctrl().close()}
        onNavigateBreadcrumb={(p) => void ctrl().navigateTo(p)}
        onReturnToCwd={() => void ctrl().returnToPaneCwd()}
        onSearchChange={(q) => ctrl().setSearchQuery(q)}
        onSearchSubmit={handleSearchSubmit}
        onSearchClear={() => {
          ctrl().clearSearch();
          searchInputRef?.focus();
        }}
        onSearchFocus={() => {
          setPanelFocused(true);
          searchFocused.set(true);
        }}
        onSearchBlur={() => searchFocused.set(false)}
      />

      {/* Main content area */}
      <View testID="files-tree-container" class="flex-1 min-h-0 min-w-0">
        <If
          when={state().target}
          else={<UnavailableState status={state().targetStatus} />}
        >
          <If
            when={state().rootError}
            else={
              <If
                when={state().rootLoading && rows().length === 0}
                else={
                  <If
                    when={state().rootEmpty && !state().searchQuery.trim()}
                    else={
                      <If
                        when={state().searchQuery.trim().length > 0 && rows().length === 0}
                        else={
                          <List
                            testID="files-tree-list"
                            ref={(l: ListRef) => {
                              listRef = l;
                            }}
                            class="flex-1 min-w-0"
                            contentClass="pb-1"
                            each={rows()}
                            keyExtractor={(r) => r.key}
                            estimatedItemSize={FILE_ROW_HEIGHT}
                            onLayout={(e) => {
                              listHeight.set(e.bounds.size.height);
                              if (pendingRestoreScrollY > 0) {
                                const y = pendingRestoreScrollY;
                                pendingRestoreScrollY = 0;
                                listRef?.scrollToOffset({ offset: y, animated: false });
                              }
                            }}
                            onScroll={(e) => {
                              savedScrollY = Math.max(0, e.offset.y);
                            }}
                          >
                            {(row, index) => (
                              <FileRow
                                row={row}
                                index={index}
                                narrow={narrow}
                                hasGit={() => state().git !== null}
                                menuTargetPath={() => contextMenu()?.entry.path ?? null}
                                onActivate={handleRowActivate}
                                onContextMenu={handleOpenContextMenu}
                              />
                            )}
                          </List>
                        }
                      >
                        <CenterState
                          testID="files-no-matches-state"
                          icon="search"
                          tone="fg-muted"
                          title="No matching files"
                          detail={`No loaded entries match “${middleTruncate(state().searchQuery.trim(), 24)}”.`}
                        >
                          <Button
                            testID="files-empty-locate-shallow"
                            label="Search subfolders"
                            variant="tinted"
                            size="sm"
                            onPress={() => void ctrl().locateShallow()}
                          />
                          <Button
                            testID="files-empty-clear-search"
                            label="Clear filter"
                            variant="secondary"
                            size="sm"
                            onPress={closeSearch}
                          />
                        </CenterState>
                      </If>
                    }
                  >
                    <CenterState
                      testID="files-empty-state"
                      icon={state().rootCompletelyEmpty ? "folder" : "eyeOff"}
                      tone="fg-muted"
                      title={
                        state().rootCompletelyEmpty
                          ? "Empty directory"
                          : "Only hidden files"
                      }
                      detail={
                        state().rootCompletelyEmpty
                          ? "This directory contains no files or folders."
                          : "Hidden files are currently turned off."
                      }
                    >
                      <If when={!state().rootCompletelyEmpty}>
                        <Button
                          testID="files-empty-show-hidden"
                          label="Show hidden files"
                          variant="tinted"
                          size="sm"
                          onPress={() => ctrl().setShowHidden(true)}
                        />
                      </If>
                    </CenterState>
                  </If>
                }
              >
                {showColdLoading() ? (
                  <CenterState
                    testID="files-loading-state"
                    icon="spinner"
                    tone="status-working"
                    title={
                      state().targetStatus.isRemote && state().targetStatus.hostLabel
                        ? `Loading ${middleTruncate(state().targetStatus.hostLabel!, 18)}…`
                        : "Loading directory…"
                    }
                  />
                ) : (
                  <View class="flex-1" />
                )}
              </If>
            }
          >
            {(err) => {
              const meta = () => errorMeta(err().code);
              return (
                <CenterState
                  testID="files-error-state"
                  icon={meta().icon}
                  tone={meta().tone}
                  title={meta().title}
                  detail={err().message}
                >
                  <Button
                    testID="files-error-retry"
                    label="Retry"
                    variant="secondary"
                    size="sm"
                    onPress={() => void ctrl().refresh()}
                  />
                  <If when={state().isNavigatedAway}>
                    <Button
                      testID="files-error-return-cwd"
                      label="Return to cwd"
                      variant="tinted"
                      size="sm"
                      onPress={() => void ctrl().returnToPaneCwd()}
                    />
                  </If>
                  <If when={!state().isNavigatedAway && state().canNavigateUp}>
                    <Button
                      testID="files-error-parent"
                      label="Parent folder"
                      variant="secondary"
                      size="sm"
                      onPress={() => void ctrl().navigateToParent()}
                    />
                  </If>
                </CenterState>
              );
            }}
          </If>
        </If>

        {/* Optional bounded shallow-locate results drawer */}
        <ShallowLocatePanel
          state={state()}
          onSelectMatch={(m) => void handleShallowMatchSelect(m)}
          onDismiss={() => ctrl().clearShallowLocate()}
        />
      </View>

      {/* Transient status, search match bar, or large-directory count — hidden when idle */}
      <If when={state().actionError || transientNotice() || state().searchQuery.trim() || state().rootTruncated || state().rootTotalCount >= 500}>
        <View
          testID="files-footer"
          class="h-7 flex-row items-center px-3 border-t border-separator/50 min-w-0 shrink-0"
          style={{ flexShrink: 0 }}
        >
          {state().searchQuery.trim() && !state().actionError && !transientNotice() ? (
            <FilesSearchNavigation state={state()}
              onSearchPrev={() => {
                const prev = ctrl().prevSearchMatch();
                if (prev) requestScrollReveal();
              }}
              onSearchNext={() => {
                const next = ctrl().nextSearchMatch();
                if (next) requestScrollReveal();
              }}
              onLocateShallow={() => void ctrl().locateShallow()}
            />
          ) : (
            <Text
              testID={state().actionError || transientNotice() ? "files-footer-text" : "files-root-count"}
              tooltip={tooltip(state().actionError ?? transientNotice() ?? footerSummary(), "top", "end")}
              class={`flex-1 text-[11px] ${
                state().actionError
                  ? "text-destructive"
                  : transientNotice()
                    ? "text-link font-medium"
                    : "text-fg-secondary"
              }`}
              style={{
                ...TABULAR_NUMS,
                flexShrink: 1,
                minWidth: 0,
                numberOfLines: 1,
                textOverflow: "ellipsis",
              }}
            >
              {state().actionError ?? transientNotice() ?? footerSummary()}
            </Text>
          )}
        </View>
      </If>

      {/* Positioned read-only right-click context menu */}
      <If when={contextMenu()}>
        {(menu) => (
          <FileContextMenu
            target={menu()}
            activeIndex={contextMenuIndex()}
            panelBounds={effectiveBounds()}
            onHoverIndex={(i) => contextMenuIndex.set(i)}
            onAction={(id) => void runContextAction(id)}
            onDismiss={dismissMenuAndRefocus}
          />
        )}
      </If>
    </View>
  );
}
