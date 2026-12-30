# OMG 1.0 Files Inspector (`src/extensions/files`)

The built-in **Files** tab follows the focused terminal pane’s verified working directory on local and managed OMG SSH sessions. Open it with **⌘⌥F** on macOS or **Ctrl+Alt+F** elsewhere. The View menu and command palette also offer **Toggle Files Inspector**. Enable or disable it under **Settings → Plugins → Built-in**.

Use the magnifier in the directory toolbar to filter the tree. The filter takes over the same row. Match counts, previous and next controls and subfolder search appear in the footer. On a remote pane, the host remains visible while filtering. Clear the query to keep typing or press Escape to restore the toolbar.

Drag the top-level panel tabs to change their order, or use the context menu. **Settings → Shortcuts → Right Sidebar** chooses the modifier for the entire row. Number keys follow enabled panels from left to right.

## Architecture

```text
src/extensions/files/
├── index.ts             # Public barrel exports (UI, controller, host adapters, provider, path helpers, types)
├── types.ts             # Domain types, FlattenedFileRow, FilesHostAdapter, FilesState, FilesController
├── paths.ts             # POSIX path normalization, natural sorting, shell quoting, breadcrumbs, filename matching
├── provider.ts          # Batched read-only directory listing, single-shot Git status + rollups, depth ≤ 2 shallow locate
├── controller.ts        # Reactive NSH controller: auto-follow cwd, lazy per-dir cache, epoch stale-result guard, dispose()
├── host.ts              # Default Nex host adapter (focusedPaneTarget + runPaneCommand) & mock adapter for tests
├── icons.ts             # Lucide glyph map (nsh-icon-lucide) & semantic file-type/Git token resolution
├── FilesIcon.tsx        # Token-tinted vector icon wrapper for Files Inspector glyphs
├── FilesToolbar.tsx     # Header, SSH host badge, toolbar actions, navigated-away breadcrumbs, search/filter bar
├── FileRow.tsx          # Virtualized tree row: indent guides, disclosure chevron, file icons, symlink hint, Git badges
├── FileContextMenu.tsx  # Native-styled read-only context menu (PanelFrame + PanelRow), panel-bounds clamped
├── FilesInspector.tsx   # Main Inspector component: virtualized List, keyboard navigation, all UI states & cleanup
└── README.md            # This guide
```

### Core Boundaries & Remote Safety

- **Single execution channel**: Every directory listing, Git status query, and shallow locate runs exclusively through `FilesHostAdapter.runPaneCommand(target, argv, timeoutMs)` bound to a captured `PaneTarget`.
- **Zero local fallback**: When a managed SSH pane is connecting, reconnecting, disconnected, needs attention, or returns a stale `null` result, the panel displays an explicit remote-unavailable state and never queries or renders local files.
- **No per-file RPCs or full-repo scans**: One batched NUL-delimited listing per expanded directory (capped below the 1 MiB `ExecPane` limit), one batched Git status call (`rev-parse --show-toplevel` + `status --porcelain=v1 -z`) with ancestor directory rollups, and an opt-in bounded shallow locate (`depth ≤ 2`, heavy directories skipped).
- **Stale request cancellation**: Target, root, refresh, per-directory, and locate epochs discard out-of-order responses whenever pane focus, host/session, directory, or connection `generation` changes.
- **Clean lifecycle**: Unmounting `<FilesInspector>` (or calling `controller.dispose()`) clears all timers, tears down all focus-scoped keybindings, unsubscribes from host events, and invalidates pending async requests.

## Features

- **Auto-follow focused pane**: Automatically tracks the focused terminal's verified `cwd` and host (Local or SSH alias).
- **Lazy virtualized file tree**: Folders-first natural sorting (`file2` before `file10`), per-directory lazy loading with inline loading indicator, and NSH `<List>` virtualization for smooth scrolling through 1,000+ entries.
- **Toolbar controls**: Parent Directory (`..`), Toggle Hidden Files (dotfiles), Collapse All, Refresh, and optional Close button.
- **Breadcrumb context & return to cwd**: Navigating above or away from the pane's `cwd` displays clickable path breadcrumbs and a one-click **Return to cwd** action.
- **Quick filename filter & shallow locate**: Instant case-insensitive / multi-token filtering across loaded folders with match highlighting, match count (`1/4`), prev/next match navigation, and an optional bounded subfolder search (`depth ≤ 2`).
- **Git indicators**: Right-aligned semantic status badges (`M`, `A`, `D`, `U`, `R`, `C`, `!`) on files and subtle rolled-up dirty dots on ancestor folders across both Dark and Light themes.
- **Read-only right-click context menu**: Open File (files) / Expand or Collapse (folders), Copy Path, Copy Relative Path, Copy Name, and Insert Path into Terminal (shell-quoted, pasted without pressing Enter).
- **Narrow-panel responsive layout**: Clean single-line truncation, fixed-size action slots, and panel-clamped context menu verified down to 220px width in Dark, Light, and Glass themes.

## Component Props (`FilesInspectorProps`)

| Prop | Type | Default | Description |
|---|---|---|---|
| `onOpenFile` | `(target: PaneTarget, path: string) => void \| Promise<void>` | `adapter.onOpenFile` | Called on single-click or Enter/Open File on a non-directory entry. `path` is always the raw absolute path on `target`'s host. |
| `onInsertPath` | `(target: PaneTarget, path: string) => void \| Promise<void>` | `adapter.onInsertPath` | Called by **Insert Path into Terminal**. Receives the raw absolute path on `target`'s host; the default Nex adapter shell-quotes it safely via `shellQuotePath` and pastes without Enter. |
| `adapter` | `FilesHostAdapter` | `createNexFilesHostAdapter(...)` | Injectable host adapter providing target tracking, `runPaneCommand`, clipboard write, and pane events. |
| `controller` | `FilesController` | owned internally | Optional pre-created controller (caller retains disposal ownership if supplied). |
| `keyboardSuspended` | `boolean` | `false` | Suspends Files bindings while a preview, terminal search or other overlay owns the keyboard. |
| `onFocusChange` | `(focused: boolean) => void` | — | Notifies the host when the tree or filter takes or releases keyboard focus. |
| `keyboardSuspended` | `boolean` | `false` | Releases the tree, filter and menu shortcuts while the host covers Files. The filter and scroll position stay mounted. |
| `onClose` | `() => void` | `adapter.onClose` | Called when the header Close button is pressed. When both `onClose` and `adapter.onClose` are omitted, the Close button is hidden. |
| `initialShowHidden` | `boolean` | `false` | Initial visibility of dotfiles. |
| `width` | `number` | measured via `onLayout` | Explicit width override for responsive testing or fixed-width containers. |
| `testID` | `string` | `"files-inspector"` | Root view `testID`. |

## Keyboard Shortcuts (When Panel Focused)

All keyboard bindings are strictly scoped to when the Files Inspector panel (or its search input / context menu) has focus. When focus returns to a terminal pane, zero bindings are active.

| Key | Context | Action |
|---|---|---|
| `Up` / `Down` | Tree | Move selection up / down (auto-scrolls into view) |
| `Right` | Tree | Expand collapsed folder, or move to first child of expanded folder |
| `Left` | Tree | Collapse expanded folder, or move selection to parent folder |
| `Enter` | Tree | Open selected file (`onOpenFile`) or toggle selected folder |
| `Home` / `End` | Tree | Jump to first / last visible entry |
| `/` or `Cmd/Ctrl+F` | Tree | Open the filename filter or reselect its query |
| `Enter` | Search input | Jump to next loaded match (or trigger depth ≤ 2 subfolder search if 0 loaded matches) |
| `Up` / `Down` | Search input | Move focus back to tree and move selection |
| `Up` / `Down` / `Enter` | Context menu | Navigate and execute context menu action |
| `Escape` | Any | Close context menu → clear and close the filter → release focus from panel |

## Host integration

The [built-in registry](../builtins.tsx) mounts [the Files adapter](../../inspector/files.tsx) only while Files is visible. The shared Inspector owns its close button. A file opens in [CodeViewer](../code-viewer/README.md) using the exact target from the listing. Losing that target closes the preview. Escape closes Find or Go to Line before closing the preview.

The tree and filter report keyboard ownership to the workspace. When the file preview opens, Cmd/Ctrl+F searches its contents. Escape dismisses search before the preview. Cancelling a command palette returns to the interrupted filter or preview search. Pointer actions such as Refresh and Show Hidden Files preserve typing in Quick Input. A focused search retains its width while the result count changes.

### Custom Host Adapter (Tests & Isolated Harnesses)

```tsx
import { createMockFilesHostAdapter, FilesInspector } from "./extensions/files";

const adapter = createMockFilesHostAdapter({
  initialTarget: {
    pane: 1,
    location: "Local",
    cwd: "/work/project",
    generation: "gen-1",
    serverGeneration: 1,
  },
  runPaneCommand: myCommandRunner,
});

<FilesInspector
  adapter={adapter}
  onOpenFile={(target, path) => console.log("open", target.location, path)}
  onInsertPath={(target, path) => console.log("insert", target.pane, path)}
  onClose={() => console.log("closed")}
/>;
```

## Current v1 Limitations

- **Strictly read-only**: File creation, rename, move, drag-and-drop, and delete are intentionally omitted in v1.
- **No built-in file editor**: Clicking a file emits `onOpenFile(target, absPath)` for the host's viewer/editor (`editor.tsx`) rather than embedding an editor inside the inspector.
- **Bounded search**: Instant filter searches currently loaded directories; subfolder locate is intentionally bounded to `depth ≤ 2` (and up to 40 subdirectories) to keep remote SSH latency low and stay well within `runPaneCommand` limits.
- **Large directory cap**: Individual directories are capped at 5,000 entries / 768 KiB per batched listing (strictly below the 1 MiB `ExecPane` limit), displaying an inline truncation notice when exceeded.
- **POSIX paths**: Remote and local directory scripts target POSIX environments (macOS and Linux).
- **Managed SSH only**: Manually typed `ssh` inside a local shell produces an `Unknown` pane location and is explicitly treated as unmanaged until connected via **Connect via OMG SSH…**.
