// Standalone native read-only Code Viewer for OMG 1.0.
// Built on `nsh/base`'s virtualized Rust `Editor` (`ropey::Rope` + off-thread `syntect`),
// `src/ui` controls, `theme.json` semantic tokens, and target-bound chunked I/O.

import { cleanup, Clipboard, colorScheme, computed, effect, keymap, platform, signal, Text, untracked, View } from "nsh";
import { Editor, type EditorRef, type EditorSearch, type EditorSearchResult, type EditorSelection } from "nsh/base";
import { Icon, IconButton, middleTruncate } from "../../ui";
import { decideHighlight, detectLanguage } from "./diffModel";
import { loadFileBounded, resolveViewerSource } from "./source";
import { MarkdownDocument } from "../../ui/markdown";
import type { TextViewRef } from "nsh/base";
import {
  DEFAULT_CHUNK_BYTES,
  DEFAULT_HIGHLIGHT_MAX_BYTES,
  DEFAULT_HIGHLIGHT_MAX_LINE_LENGTH,
  DEFAULT_MAX_BYTES,
  type CodeViewerProps,
  type FileLoadError,
  type LoadedFile,
  type ViewerStatusItem,
} from "./types";
import {
  displayBasename,
  formatByteSize,
  formatCount,
  GoToLineBar,
  sanitizeInlineText,
  ViewerBanner,
  ViewerDivider,
  ViewerFindBar,
  ViewerNotice,
  ViewerStatusBar,
  ViewerToolbarToggle,
} from "./ViewerBars";

interface TextStats {
  lineCount: number;
  maxLineLength: number;
  bytes: number;
}

const utf8Encoder = new TextEncoder();

/** Single-pass O(n) stats for inline content without allocating a split-lines array. */
function measureTextStats(text: string): TextStats {
  if (!text) return { lineCount: 0, maxLineLength: 0, bytes: 0 };
  let lineCount = 1;
  let maxLineLength = 0;
  let currentLineLength = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 10) {
      if (currentLineLength > maxLineLength) maxLineLength = currentLineLength;
      currentLineLength = 0;
      if (i + 1 < text.length) lineCount++;
    } else if (code !== 13) {
      currentLineLength++;
    }
  }
  if (currentLineLength > maxLineLength) maxLineLength = currentLineLength;
  const bytes = utf8Encoder.encode(text).byteLength;
  return { lineCount, maxLineLength, bytes };
}

const LANGUAGE_LABELS: Record<string, string> = {
  ts: "TypeScript",
  typescript: "TypeScript",
  tsx: "TSX",
  js: "JavaScript",
  javascript: "JavaScript",
  jsx: "JSX",
  rs: "Rust",
  rust: "Rust",
  py: "Python",
  python: "Python",
  go: "Go",
  c: "C",
  cpp: "C++",
  "c++": "C++",
  cs: "C#",
  csharp: "C#",
  java: "Java",
  kt: "Kotlin",
  kotlin: "Kotlin",
  swift: "Swift",
  rb: "Ruby",
  ruby: "Ruby",
  php: "PHP",
  lua: "Lua",
  sh: "Shell",
  bash: "Shell",
  zsh: "Shell",
  shell: "Shell",
  ps1: "PowerShell",
  powershell: "PowerShell",
  sql: "SQL",
  html: "HTML",
  xml: "XML",
  css: "CSS",
  scss: "SCSS",
  json: "JSON",
  jsonc: "JSON",
  yaml: "YAML",
  yml: "YAML",
  toml: "TOML",
  md: "Markdown",
  markdown: "Markdown",
  dockerfile: "Dockerfile",
  makefile: "Makefile",
  make: "Makefile",
  zig: "Zig",
  proto: "Protobuf",
  protobuf: "Protobuf",
  cmake: "CMake",
  ini: "INI",
  diff: "Diff",
  graphql: "GraphQL",
  terraform: "Terraform",
  hcl: "Terraform",
  nix: "Nix",
};

function formatLanguageLabel(lang: string | null): string {
  if (!lang) return "Plain Text";
  const key = lang.trim().toLowerCase();
  if (LANGUAGE_LABELS[key]) return LANGUAGE_LABELS[key];
  return lang.charAt(0).toUpperCase() + lang.slice(1);
}

function errorTitle(err: FileLoadError): string {
  switch (err.code) {
    case "not_found":
      return "File not found";
    case "is_directory":
      return "Path is a directory";
    case "not_regular":
      return "Cannot preview special file";
    case "permission_denied":
      return "Permission denied";
    case "binary":
      return "Binary file";
    case "timeout":
      return "File read timed out";
    case "limit_exceeded":
      return "Command output limit exceeded";
    case "remote_error":
      return "Remote connection unavailable";
    case "aborted":
      return "Active pane changed";
    default:
      return "Unable to open file";
  }
}

export function CodeViewer(props: CodeViewerProps) {
  const rootId = () => props.testID ?? "code-viewer";
  const inlineMode = computed(() => props.content !== undefined);
  const effectiveSource = computed(() => (inlineMode() ? null : resolveViewerSource(props.target, props.source)));
  const effectivePath = computed(() => props.path?.trim() ?? "");

  const loaded = signal<LoadedFile | null>(null);
  const loading = signal(false);
  const loadingMore = signal(false);
  const loadError = signal<FileLoadError | null>(null);
  const staleNotice = signal<string | null>(null);
  const byteBudget = signal(props.maxBytes ?? DEFAULT_MAX_BYTES);
  const reloadNonce = signal(0);

  const softWrap = signal(props.initialSoftWrap ?? false);
  const showWhitespaces = signal(props.initialShowWhitespaces ?? false);
  const highlightOverride = signal<boolean | null>(null);
  const bannerDismissed = signal(false);
  const containerWidth = signal(960);

  const findOpen = signal(false);
  const findQuery = signal("");
  const findCase = signal(false);
  const findWord = signal(false);
  const findRegex = signal(false);
  const searchCount = signal(0);
  const searchCurrent = signal<number | null>(null);
  const searchError = signal<string | null>(null);

  const gotoOpen = signal(false);
  const cursorLine = signal(1);
  const cursorCol = signal(1);
  const hasSelection = signal(false);
  const copied = signal(false);
  const preview = signal(false);
  let documentRef: TextViewRef | undefined;
  let savedCursor: { line: number; column: number } | null = null;

  let editorRef: EditorRef | undefined;
  let revision = 0;
  let disposed = false;
  let activeAbort: AbortController | undefined;
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  let focusTimer: ReturnType<typeof setTimeout> | undefined;
  let initialLineTimer: ReturnType<typeof setTimeout> | undefined;
  let appliedInitialKey = "";

  const focusEditorLater = () => {
    clearTimeout(focusTimer);
    focusTimer = setTimeout(() => {
      if (!disposed) editorRef?.focus();
    }, 0);
  };

  cleanup(() => {
    disposed = true;
    ++revision;
    activeAbort?.abort();
    activeAbort = undefined;
    clearTimeout(copyTimer);
    clearTimeout(focusTimer);
    clearTimeout(initialLineTimer);
  });

  // Load file whenever target/source, path, or manual reload changes.
  effect(() => {
    const isInline = inlineMode();
    const src = effectiveSource();
    const path = effectivePath();
    const maxBytes = props.maxBytes ?? DEFAULT_MAX_BYTES;
    const chunkBytes = props.chunkBytes ?? DEFAULT_CHUNK_BYTES;
    const explicitLang = props.language;
    const _reload = reloadNonce();
    void _reload;

    untracked(() => {
      const id = ++revision;
      activeAbort?.abort();
      activeAbort = undefined;
      // A file-backed editor is unmounted while the next target loads.
      // Don't send a delayed focus or initial-line call to its retired ref.
      clearTimeout(focusTimer);
      clearTimeout(initialLineTimer);
      if (!isInline) editorRef = undefined;
      preview.set(false);
      documentRef = undefined;
      savedCursor = null;
      byteBudget.set(maxBytes);
      highlightOverride.set(null);
      bannerDismissed.set(false);
      staleNotice.set(null);
      cursorLine.set(1);
      cursorCol.set(1);
      hasSelection.set(false);
      appliedInitialKey = "";

      if (isInline) {
        loaded.set(null);
        loading.set(false);
        loadingMore.set(false);
        loadError.set(null);
        return;
      }

      if (!src || !path) {
        loaded.set(null);
        loading.set(false);
        loadingMore.set(false);
        loadError.set(null);
        return;
      }

      loaded.set(null);
      loadError.set(null);
      loading.set(true);
      loadingMore.set(false);

      const abort = new AbortController();
      activeAbort = abort;

      void loadFileBounded(src, path, {
        maxBytes,
        chunkBytes,
        language: explicitLang,
        signal: abort.signal,
        isStale: () => disposed || id !== revision,
        onProgress: (partial) => {
          if (disposed || id !== revision) return;
          loaded.set(partial);
          loading.set(false);
        },
      }).then((res) => {
        if (disposed || id !== revision) return;
        loading.set(false);
        if (res.ok) {
          loadError.set(null);
          loaded.set(res.file);
        } else if (res.stale) {
          loaded.set(null);
          staleNotice.set("The active pane changed or disconnected while reading this file.");
        } else {
          loaded.set(null);
          loadError.set(res.error);
        }
      });
    });
  });

  const inlineStats = computed<TextStats>(() =>
    inlineMode() ? measureTextStats(props.content ?? "") : { lineCount: 0, maxLineLength: 0, bytes: 0 },
  );

  const activeText = computed<string | null>(() => {
    if (inlineMode()) return props.content ?? "";
    const file = loaded();
    return file && !file.binary ? file.content : null;
  });

  const activeLineCount = computed(() =>
    inlineMode() ? inlineStats().lineCount : (loaded()?.lineCount ?? 0),
  );

  const activeBytes = computed(() =>
    inlineMode() ? inlineStats().bytes : (loaded()?.bytesLoaded ?? 0),
  );

  const activeTotalBytes = computed(() =>
    inlineMode() ? inlineStats().bytes : (loaded()?.totalBytes ?? 0),
  );

  const activeMaxLineLength = computed(() =>
    inlineMode() ? inlineStats().maxLineLength : (loaded()?.maxLineLength ?? 0),
  );

  const resolvedLanguage = computed<string | null>(() => {
    if (props.language) return props.language;
    if (!inlineMode() && loaded()?.language) return loaded()!.language;
    return detectLanguage(effectivePath() || props.title);
  });

  const highlightDecision = computed(() =>
    decideHighlight(activeBytes(), activeMaxLineLength(), {
      maxBytes: props.highlightMaxBytes ?? DEFAULT_HIGHLIGHT_MAX_BYTES,
      maxLineLength: props.highlightMaxLineLength ?? DEFAULT_HIGHLIGHT_MAX_LINE_LENGTH,
    }),
  );

  const highlightingEnabled = computed(() => highlightOverride() ?? highlightDecision().enabled);

  const editorSearch = computed<EditorSearch | null>(() => {
    if (!findOpen() || !findQuery()) return null;
    return {
      query: findQuery(),
      caseSensitive: findCase(),
      wholeWord: findWord(),
      regex: findRegex(),
    };
  });

  const applyInitialLine = () => {
    const targetLine = props.initialLine;
    const text = activeText();
    if (!editorRef || text == null || targetLine == null || targetLine < 1) return;
    const key = `${effectiveSource()?.id ?? "inline"}:${effectivePath()}:${targetLine}`;
    if (appliedInitialKey === key) return;
    appliedInitialKey = key;
    const maxLine = Math.max(1, activeLineCount());
    const zeroBased = Math.max(0, Math.min(targetLine - 1, maxLine - 1));
    const ref = editorRef;
    if (inlineMode()) ref.goToLine(zeroBased);
    else {
      // For asynchronously loaded files the native editor is installed
      // after the ref callback. Do not target a retired component.
      clearTimeout(initialLineTimer);
      initialLineTimer = setTimeout(() => {
        if (!disposed && editorRef === ref && appliedInitialKey === key) ref.goToLine(zeroBased);
      }, 0);
    }
    cursorLine.set(zeroBased + 1);
    cursorCol.set(1);
  };

  effect(() => {
    activeText();
    props.initialLine;
    untracked(applyInitialLine);
  });

  // TextView lays out the entire document. Keep the virtualized editor
  // for partial, lossy or unusually large input, without another file read.
  const markdown = computed(() => /^(md|markdown)$/i.test(resolvedLanguage() ?? ""));
  const canPreview = computed(() => markdown() && !loading() && !loadingMore() &&
    !loadError() && !staleNotice() && !loaded()?.truncated && loaded()?.encoding !== "utf-8-lossy" &&
    activeBytes() > 0 && activeBytes() <= 256 * 1024 && activeMaxLineLength() <= 8192 &&
    activeLineCount() <= 5000 && !!activeText()?.trim());
  const previewing = computed(() => preview() && canPreview());

  function showSource() {
    if (!preview()) return;
    documentRef = undefined;
    hasSelection.set(false);
    preview.set(false);
  }
  function toggleMarkdown() {
    if (!canPreview()) return;
    if (previewing()) {
      showSource();
      focusEditorLater();
      return;
    }
    savedCursor = { line: cursorLine() - 1, column: cursorCol() - 1 };
    editorRef = undefined;
    hasSelection.set(false);
    findOpen.set(false);
    gotoOpen.set(false);
    preview.set(true);
  }
  effect(() => {
    if (canPreview()) cleanup(keymap.bind({ "mod+shift+m": toggleMarkdown }, { when: "always", overFocused: true }));
  });
  // Editor-only commands reveal the source, including the toolbar toggles.
  effect(() => {
    softWrap();
    showWhitespaces();
    untracked(showSource);
  });

  const openFind = () => {
    showSource();
    if (!canRenderEditor()) return;
    gotoOpen.set(false);
    findOpen.set(true);
  };

  const closeFind = () => {
    findOpen.set(false);
    searchCount.set(0);
    searchCurrent.set(null);
    searchError.set(null);
    focusEditorLater();
  };

  const openGoToLine = () => {
    showSource();
    if (!canRenderEditor()) return;
    findOpen.set(false);
    gotoOpen.set(true);
  };

  const closeGoToLine = () => {
    gotoOpen.set(false);
    focusEditorLater();
  };

  const goToLine = (line: number, column?: number) => {
    const maxLine = Math.max(1, activeLineCount());
    const clampedLine = Math.max(1, Math.min(line, maxLine));
    const zeroLine = clampedLine - 1;
    if (column != null && column >= 1) {
      const pos = { line: zeroLine, column: column - 1 };
      editorRef?.setSelections([{ anchor: pos, head: pos }]);
      editorRef?.revealPosition(pos, true);
      cursorLine.set(clampedLine);
      cursorCol.set(column);
    } else {
      editorRef?.goToLine(zeroLine);
      cursorLine.set(clampedLine);
      cursorCol.set(1);
    }
    gotoOpen.set(false);
    focusEditorLater();
  };

  const handleCopy = async () => {
    const text = activeText();
    if (text == null) return;
    let payload = "";
    const selection = previewing() ? documentRef : editorRef;
    const id = revision;
    if (hasSelection() && selection) {
      try {
        payload = await selection.selectedText();
      } catch {
        payload = "";
      }
    }
    if (disposed || id !== revision || activeText() !== text) return;
    if (!payload) payload = text;
    await Clipboard.writeText(payload);
    copied.set(true);
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => {
      if (!disposed) copied.set(false);
    }, 1500);
  };

  const handleLoadMore = () => {
    const src = effectiveSource();
    const path = effectivePath();
    const current = loaded();
    if (!src || !path || !current || !current.truncated || loadingMore()) return;
    const id = ++revision;
    activeAbort?.abort();
    const abort = new AbortController();
    activeAbort = abort;
    const step = props.maxBytes ?? DEFAULT_MAX_BYTES;
    const nextBudget = Math.max(byteBudget() + step, current.bytesLoaded + step);
    byteBudget.set(nextBudget);
    loadingMore.set(true);

    void loadFileBounded(src, path, {
      maxBytes: nextBudget,
      chunkBytes: props.chunkBytes ?? DEFAULT_CHUNK_BYTES,
      language: props.language,
      existing: current,
      signal: abort.signal,
      isStale: () => disposed || id !== revision,
      onProgress: (partial) => {
        if (disposed || id !== revision) return;
        loaded.set(partial);
      },
    }).then((res) => {
      if (disposed || id !== revision) return;
      loadingMore.set(false);
      if (res.ok) {
        loaded.set(res.file);
      } else if (res.stale) {
        staleNotice.set("The active pane changed or disconnected while loading more content.");
      } else {
        loadError.set(res.error);
      }
    });
  };

  // Viewer-level shortcuts (`overFocused: true` so they work while Editor's hidden sink has focus).
  // Avoid binding both `mod+g` and `ctrl+g` on non-macOS where `mod` === `ctrl`.
  const shortcutBindings: Record<string, () => void> = {
    "mod+f": () => openFind(),
    "mod+g": () => openGoToLine(),
    "alt+z": () => softWrap.update((v) => !v),
    f3: () => {
      if (findOpen() && findQuery()) editorRef?.run("findNext");
    },
    "shift+f3": () => {
      if (findOpen() && findQuery()) editorRef?.run("findPrevious");
    },
  };
  if (platform.os === "macos") {
    shortcutBindings["ctrl+g"] = () => openGoToLine();
  }
  cleanup(keymap.bind(shortcutBindings, { when: "always", overFocused: true }));

  const handleSelectionChange = (selections: EditorSelection[]) => {
    const primary = selections[selections.length - 1];
    if (!primary) return;
    cursorLine.set(primary.head.line + 1);
    cursorCol.set(primary.head.column + 1);
    hasSelection.set(
      primary.anchor.line !== primary.head.line || primary.anchor.column !== primary.head.column,
    );
  };

  const handleSearchChange = (result: EditorSearchResult) => {
    searchCount.set(result.count);
    searchCurrent.set(result.current ?? null);
    searchError.set(result.error ?? null);
  };

  const headerTitle = computed(() => {
    if (props.title) return sanitizeInlineText(props.title);
    const p = effectivePath();
    return p ? sanitizeInlineText(displayBasename(p)) : "Code Viewer";
  });

  const headerDir = computed(() => {
    const p = effectivePath();
    if (!p) return "";
    const slash = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
    return slash > 0 ? sanitizeInlineText(p.slice(0, slash + 1)) : "";
  });

  const compactToolbar = computed(() => containerWidth() < 560);
  const canRenderEditor = computed(() => activeText() !== null && !loadError() && !staleNotice());
  const fontSize = () => props.fontSize ?? 13;
  const lineHeight = () => Math.round(fontSize() * 1.54);

  const editorClasses = computed(() => {
    const dark = colorScheme() === "dark";
    return {
      gutter: "bg-pane border-r border-pane-border",
      lineNumber: "text-fg-muted",
      activeLineNumber: "text-foreground font-medium",
      foldMarker: "text-fg-muted",
      content: "bg-pane",
      activeLine: "bg-tab-hover/60",
      // `Editor` selects the active match on findNext/findPrevious; keep the selection
      // rect transparent while the primary selection sits on a search match so the blue
      // selection fill never composites into muddy olive over `currentSearchMatch`.
      selection: searchCurrent() !== null ? "bg-transparent" : "bg-selection-row/25",
      searchMatch: dark ? "bg-chart-3/20 rounded-[2px]" : "bg-find-match/30 rounded-[2px]",
      currentSearchMatch: dark
        ? "bg-chart-3/30 border border-chart-3 rounded-[2px]"
        : "bg-find-match/55 border border-status-blocked rounded-[2px]",
      indentGuide: "bg-separator/60",
      whitespace: "text-fg-placeholder",
    };
  });

  const statusLeft = computed<ViewerStatusItem[]>(() => {
    const items: ViewerStatusItem[] = [];
    const src = effectiveSource();
    if (src) {
      items.push({
        id: "host",
        icon: src.remote ? "cloud" : "laptop",
        label: src.host,
        tone: src.remote ? "accent" : "muted",
        testID: `${rootId()}-status-host`,
      });
    }
    if (loaded()?.truncated) {
      items.push({
        id: "truncated",
        icon: "warning",
        label: `Partial (${formatByteSize(activeBytes())} / ${formatByteSize(activeTotalBytes())})`,
        tone: "warning",
        onPress: loadingMore() ? undefined : handleLoadMore,
        testID: `${rootId()}-status-truncated`,
      });
    }
    if (highlightDecision().degraded && !highlightingEnabled()) {
      items.push({
        id: "plain-mode",
        label: "Plain text (large file)",
        tone: "warning",
        onPress: () => highlightOverride.set(true),
        testID: `${rootId()}-status-degraded`,
      });
    }
    return items;
  });

  const statusRight = computed<ViewerStatusItem[]>(() => {
    const items: ViewerStatusItem[] = [];
    if (canRenderEditor()) {
      if (canPreview()) {
        items.push({
          id: "markdown", icon: previewing() ? "file" : "eye",
          label: previewing() ? "Source" : "Preview", tone: "accent",
          onPress: toggleMarkdown, testID: rootId() + "-markdown-toggle",
        });
        if (containerWidth() < 510 || previewing()) return items;
      }
      items.push({
        id: "cursor",
        label: `Ln ${formatCount(cursorLine())}, Col ${formatCount(cursorCol())}`,
        mono: true,
        tone: "default",
        onPress: openGoToLine,
        testID: `${rootId()}-status-cursor`,
      });
      items.push({
        id: "lines",
        label: `${formatCount(activeLineCount())} lines`,
        mono: true,
        tone: "muted",
        testID: `${rootId()}-status-lines`,
      });
      items.push({
        id: "language",
        label: formatLanguageLabel(resolvedLanguage()),
        tone: "muted",
        testID: `${rootId()}-status-language`,
      });
      const encoding = inlineMode() ? "UTF-8" : loaded()?.encoding === "utf-8-lossy" ? "UTF-8 (lossy)" : "UTF-8";
      items.push({
        id: "encoding",
        label: encoding,
        tone: encoding.includes("lossy") ? "warning" : "muted",
      });
      items.push({
        id: "size",
        label: formatByteSize(activeBytes()),
        mono: true,
        tone: "muted",
      });
    }
    return items;
  });

  return (
    <View
      testID={rootId()}
      class="flex-1 min-h-0 bg-pane overflow-hidden"
      onLayout={(e) => {
        const w = e.bounds.size.width;
        if (w > 0) containerWidth.set(w);
      }}
    >
      {/* Compact viewer toolbar */}
      <View
        testID={`${rootId()}-toolbar`}
        class="h-9 px-2.5 flex-row items-center gap-1.5 bg-chrome border-b border-pane-border"
      >
        <Icon name="file" size={14} tone="fg-secondary" />
        <View class="flex-1 flex-row items-center gap-1.5 overflow-hidden">
          <Text
            testID={`${rootId()}-title`}
            class="text-[12px] font-medium text-foreground line-clamp-1"
            style={{ flexShrink: 1 }}
          >
            {headerTitle()}
          </Text>
          {!compactToolbar() && headerDir() ? (
            <Text
              class="text-[11px] font-mono text-fg-muted line-clamp-1"
              style={{ flexShrink: 2 }}
            >
              {middleTruncate(headerDir(), 44)}
            </Text>
          ) : null}
        </View>

        <View class="flex-row items-center gap-0.5 shrink-0">
          <ViewerToolbarToggle
            testID={`${rootId()}-find-btn`}
            icon="search"
            label="Find"
            active={findOpen()}
            disabled={!canRenderEditor()}
            onPress={() => (findOpen() ? closeFind() : openFind())}
          >
            {!compactToolbar() ? (
              <Text class={`text-[11px] ${findOpen() ? "text-link font-medium" : "text-fg-secondary"}`}>
                Find
              </Text>
            ) : null}
          </ViewerToolbarToggle>

          <ViewerToolbarToggle
            testID={`${rootId()}-goto-btn`}
            icon="arrowDown"
            label="Go to Line"
            active={gotoOpen()}
            disabled={!canRenderEditor()}
            onPress={() => (gotoOpen() ? closeGoToLine() : openGoToLine())}
          >
            {!compactToolbar() ? (
              <Text class={`text-[11px] ${gotoOpen() ? "text-link font-medium" : "text-fg-secondary"}`}>
                Line
              </Text>
            ) : null}
          </ViewerToolbarToggle>

          <ViewerDivider />

          <ViewerToolbarToggle
            testID={`${rootId()}-wrap-btn`}
            icon="returnKey"
            label="Toggle Soft Wrap"
            active={softWrap()}
            disabled={!canRenderEditor()}
            onPress={() => softWrap.update((v) => !v)}
          >
            {!compactToolbar() ? (
              <Text class={`text-[11px] ${softWrap() ? "text-link font-medium" : "text-fg-secondary"}`}>
                Wrap
              </Text>
            ) : null}
          </ViewerToolbarToggle>

          <ViewerToolbarToggle
            testID={`${rootId()}-whitespace-btn`}
            icon="dots"
            label="Toggle Whitespace"
            active={showWhitespaces()}
            disabled={!canRenderEditor()}
            onPress={() => showWhitespaces.update((v) => !v)}
          />

          <ViewerToolbarToggle
            testID={`${rootId()}-copy-btn`}
            icon={copied() ? "check" : "copy"}
            label={hasSelection() ? "Copy Selection" : "Copy File"}
            active={copied()}
            disabled={!canRenderEditor()}
            onPress={() => void handleCopy()}
          >
            {!compactToolbar() ? (
              <Text class={`text-[11px] ${copied() ? "text-link font-medium" : "text-fg-secondary"}`}>
                {copied() ? "Copied" : hasSelection() ? "Copy Sel" : "Copy"}
              </Text>
            ) : null}
          </ViewerToolbarToggle>

          {!inlineMode() && effectiveSource() && effectivePath() ? (
            <IconButton
              testID={`${rootId()}-reload-btn`}
              icon="refresh"
              label="Reload File"
              disabled={loading() || loadingMore()}
              onPress={() => reloadNonce.update((n) => n + 1)}
            />
          ) : null}

          {props.onClose ? (
            <IconButton
              testID={`${rootId()}-close-btn`}
              icon="close"
              label="Close Viewer"
              onPress={props.onClose}
            />
          ) : null}
        </View>
      </View>

      {/* Docked Find & Go-to-Line bars */}
      {findOpen() && canRenderEditor() ? (
        <ViewerFindBar
          testID={`${rootId()}-find-bar`}
          query={findQuery()}
          onQueryChange={(q) => findQuery.set(q)}
          caseSensitive={findCase()}
          onCaseSensitiveChange={(v) => findCase.set(v)}
          wholeWord={findWord()}
          onWholeWordChange={(v) => findWord.set(v)}
          regex={findRegex()}
          onRegexChange={(v) => findRegex.set(v)}
          matchCount={searchCount()}
          currentMatch={searchCurrent()}
          truncated={searchCount() >= 10_000}
          error={searchError()}
          onNext={() => editorRef?.run("findNext")}
          onPrevious={() => editorRef?.run("findPrevious")}
          onClose={closeFind}
          placeholder="Find in file…"
        />
      ) : null}

      {gotoOpen() && canRenderEditor() ? (
        <GoToLineBar
          testID={`${rootId()}-goto-bar`}
          maxLine={Math.max(1, activeLineCount())}
          initialValue={String(cursorLine())}
          onSubmit={goToLine}
          onClose={closeGoToLine}
        />
      ) : null}

      {/* Non-blocking banners: truncation & highlighting degradation */}
      {canRenderEditor() && loaded()?.truncated ? (
        <ViewerBanner
          testID={`${rootId()}-truncated-banner`}
          tone="warning"
          text={`Showing ${formatByteSize(activeBytes())} of ${formatByteSize(activeTotalBytes())} (${formatCount(activeLineCount())} lines loaded).`}
          actionLabel={loadingMore() ? "Loading…" : "Load More"}
          onAction={loadingMore() ? undefined : handleLoadMore}
        />
      ) : null}

      {canRenderEditor() && highlightDecision().degraded && !highlightingEnabled() && !bannerDismissed() ? (
        <ViewerBanner
          testID={`${rootId()}-degraded-banner`}
          tone="info"
          text={
            highlightDecision().detail ??
            "Syntax highlighting paused for large file performance."
          }
          actionLabel="Enable Highlighting"
          onAction={() => highlightOverride.set(true)}
          onDismiss={() => bannerDismissed.set(true)}
        />
      ) : null}

      {canRenderEditor() && loaded()?.encoding === "utf-8-lossy" ? (
        <ViewerBanner
          testID={`${rootId()}-encoding-banner`}
          tone="warning"
          text="File contains non-UTF-8 bytes; undecodable sequences are shown with replacement characters."
        />
      ) : null}

      {/* Main viewport */}
      {!inlineMode() && (!effectiveSource() || !effectivePath()) ? (
        <ViewerNotice
          testID={`${rootId()}-unavailable`}
          icon="file"
          title={effectivePath() ? "Target unavailable" : "No file selected"}
          detail={
            props.unavailable ??
            (effectivePath()
              ? "Waiting for a verified host and working directory."
              : "Choose a file to inspect its contents.")
          }
        />
      ) : staleNotice() ? (
        <ViewerNotice
          testID={`${rootId()}-stale`}
          tone="warning"
          icon="warning"
          title="Active pane changed"
          detail={staleNotice()!}
          actionLabel={effectiveSource() ? "Retry" : undefined}
          onAction={effectiveSource() ? () => reloadNonce.update((n) => n + 1) : undefined}
        />
      ) : loadError() ? (
        <ViewerNotice
          testID={`${rootId()}-error`}
          tone={loadError()!.code === "binary" ? "warning" : "error"}
          icon={loadError()!.code === "binary" ? "file" : "errorCircle"}
          title={errorTitle(loadError()!)}
          detail={
            loadError()!.totalBytes != null
              ? `${loadError()!.message} (${formatByteSize(loadError()!.totalBytes!)})`
              : loadError()!.message
          }
          actionLabel={
            loadError()!.code === "binary" || loadError()!.code === "is_directory" || loadError()!.code === "not_regular"
              ? undefined
              : "Retry"
          }
          onAction={
            loadError()!.code === "binary" || loadError()!.code === "is_directory" || loadError()!.code === "not_regular"
              ? undefined
              : () => reloadNonce.update((n) => n + 1)
          }
        />
      ) : loading() && activeText() === null ? (
        <ViewerNotice
          testID={`${rootId()}-loading`}
          icon="spinner"
          title={`Loading ${headerTitle()}…`}
          detail={effectiveSource()?.remote ? `Reading from ${effectiveSource()!.host}` : effectivePath()}
        />
      ) : previewing() ? (
        <MarkdownDocument id={rootId() + "-markdown"} text={activeText()!}
          onRef={ref => { documentRef = ref; }}
          onSelect={selected => { if (previewing()) hasSelection.set(selected); }} />
      ) : (
        <Editor
          ref={(r) => {
            editorRef = r;
            if (savedCursor) {
              const pos = savedCursor;
              savedCursor = null;
              r.setSelections([{ anchor: pos, head: pos }]);
              r.revealPosition(pos, true);
            } else {
              applyInitialLine();
            }
          }}
          testID={`${rootId()}-editor`}
          class="flex-1 min-h-0 bg-pane"
          value={activeText() ?? ""}
          language={resolvedLanguage() ?? undefined}
          readOnly
          lineNumbers
          folding={!highlightDecision().degraded}
          softWrap={softWrap()}
          showWhitespaces={showWhitespaces()}
          tabSize={props.tabSize}
          activeLine
          indentGuides
          scrollBeyondLastLine={false}
          highlighting={highlightingEnabled()}
          fontFamily={props.fontFamily}
          fontSize={fontSize()}
          lineHeight={lineHeight()}
          search={editorSearch()}
          accessibilityLabel={headerTitle()}
          classes={editorClasses()}
          onSelectionChange={(e) => handleSelectionChange(e.selections)}
          onSearchChange={(e) => handleSearchChange(e.result)}
          onFindWithSelection={(e) => {
            if (e.query) {
              findQuery.set(e.query);
              findOpen.set(true);
              gotoOpen.set(false);
            }
          }}
        />
      )}

      {/* Status bar */}
      <ViewerStatusBar
        testID={`${rootId()}-status-bar`}
        left={statusLeft()}
        right={statusRight()}
      />
    </View>
  );
}
