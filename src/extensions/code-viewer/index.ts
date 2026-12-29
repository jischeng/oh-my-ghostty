// Public barrel exports for OMG 1.0's standalone native Code Viewer & Git Diff Viewer.

export { CodeViewer } from "./CodeViewer";
export { DiffViewer } from "./DiffViewer";

export {
  createPaneViewerSource,
  loadFileBounded,
  loadGitDiff,
  normalizeViewerSource,
  resolveViewerSource,
} from "./source";

export {
  decideHighlight,
  detectLanguage,
  diffSearchDecorations,
  inspectPatch,
  patchLinesToUnified,
  searchDiff,
} from "./diffModel";

export {
  displayBasename,
  formatByteSize,
  formatCount,
  GoToLineBar,
  parseLineSpec,
  sanitizeInlineText,
  ViewerBanner,
  ViewerDivider,
  ViewerFindBar,
  ViewerNotice,
  ViewerStatusBar,
  ViewerToolbarToggle,
} from "./ViewerBars";

export {
  DEFAULT_CHUNK_BYTES,
  DEFAULT_DIFF_FULL_CONTEXT_MAX_BYTES,
  DEFAULT_HIGHLIGHT_MAX_BYTES,
  DEFAULT_HIGHLIGHT_MAX_LINE_LENGTH,
  DEFAULT_MAX_BYTES,
  DEFAULT_SPLIT_BREAKPOINT,
} from "./types";

export type {
  Change,
  CodeViewerProps,
  Commit,
  DiffFileStatus,
  DiffFileSummary,
  DiffInline,
  DiffInlineMode,
  DiffInput,
  DiffLayout,
  DiffLayoutPreference,
  DiffSearchMatch,
  DiffSearchOptions,
  DiffSearchResult,
  DiffSide,
  DiffViewerProps,
  FileLoadError,
  FileLoadErrorCode,
  GitSource,
  GoToLineBarProps,
  HighlightDecision,
  HighlightPolicyOptions,
  LoadedFile,
  LoadedGitDiff,
  LoadFileOptions,
  LoadFileResult,
  LoadGitDiffOptions,
  LoadGitDiffResult,
  PaneTarget,
  PatchLine,
  PatchSummary,
  Repository,
  Run,
  ViewerBannerProps,
  ViewerFindBarProps,
  ViewerNoticeProps,
  ViewerSource,
  ViewerSourceInput,
  ViewerStatusBarProps,
  ViewerStatusItem,
  ViewerToolbarButtonProps,
} from "./types";
