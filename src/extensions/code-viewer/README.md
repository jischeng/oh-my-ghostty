# OMG 1.0 Code Viewer & Git Diff Viewer (`src/extensions/code-viewer`)

Files opens the native read-only **Code Viewer**. Expanding a Git change or commit opens the **Diff Viewer**. Both share a single toolbar and use the focused local or managed SSH pane. Changing the target or closing its Inspector dismisses the viewer without replacing the PTY.

The Diff layout tabs select **Auto**, **Split** or **Unified**. Auto follows the actual editor width, switching to Unified below 840 pt. Layout controls move below the document title below 680 pt. The status bar shows the current layout and keeps the host visible while metadata scrolls.

---

## Markdown preview

Open a complete Markdown file and select **Preview** in the status bar. Press **⌘⇧M** on macOS or **Ctrl+Shift+M** on Linux to switch between the rendered document and source. **Source** returns to the saved line and column. Find, Go to Line, Wrap and Whitespace operate on source.

The native NSH `TextView` renders the text already loaded for the current pane, including tables, code fences, alerts and task lists. It never requests external images or follows links. HTML is displayed literally. The preview is available for nonempty UTF-8 documents up to 256 KiB, 5000 lines and 8192 code units per line. Larger, incomplete or lossy documents keep the virtualized source viewer.

Run `omg-dev test-headless tests/markdown-preview.test.tsx tests/code-viewer-code.test.tsx` and `omg-dev test-gui scripts/cloud/markdown-gtk.test.tsx tests/markdown-preview.test.tsx`. Screenshots are written beneath `.nsh/` in the current worktree.

## Architecture

```text
src/extensions/code-viewer/
├── types.ts        # Frozen contracts, defaults, CodeViewerProps, DiffInput, DiffViewerProps
├── source.ts       # Target-bound chunked file loader & Git diff loader (<= 512 KiB/chunk, never remote->local fallback)
├── diffModel.ts    # Language detection, highlight degradation policy, patch inspection, PatchLine[] adapter, Diff search
├── ViewerBars.tsx  # Shared Dark/Light native chrome: FindBar, GoToLineBar, StatusBar, Banner, Notice, Toolbar toggles
├── CodeViewer.tsx  # Native read-only code viewer built on `nsh/base` Rust `Editor`
├── DiffViewer.tsx  # Native Git diff viewer built on `nsh/base` Rust `DiffView` (Split / Unified, inline word diff)
├── index.ts        # Public barrel exports
└── README.md       # This integration & design guide
```

### Why `nsh/base` `Editor` & `DiffView`?

Both components are compiled natively into NSH 0.12.0 in Rust (`nsh-base` default features `editor` + `highlight`):

- **`Editor` (`CodeViewer`)**: Backed by `ropey::Rope`, native viewport virtualization (`visible_rows`), non-blocking off-thread `syntect` (`two-face`, 50+ languages) in 25 ms slices with viewport-first highlighting and instant `Guess` on deep line jumps, native `regex-cursor` find, `readOnly` text selection & clipboard copy, folding, soft wrap, horizontal scroll, and adaptive Dark/Light token colors.
- **`DiffView` (`DiffViewer`)**: Backed by `imara-diff` (Histogram + git indent heuristic) and a native unified-patch parser (`git diff` / `git show` / `diff -u`), with side-by-side (`split`) and `unified` layouts, synchronized horizontal scrolling across split panes, inline word/char diffs (`wordAlt` / `word` / `char` / `none`), per-side native cross-row text selection (never bleeding into gutter numbers or the opposite column), gutter line-range selection, collapsible context & multi-file commit headers, and `DiffDecoration` support for Find-in-Diff highlighting.

---

## Remote Safety & 1 MiB `ExecPane` Budgeting

Protocol 9's `ExecPane` (`runPaneCommand`) enforces a strict **1 MiB combined stdout+stderr limit** per call and cancels commands whenever the pane's focus, directory, attachment, or server generation changes.

1. **Bounded Chunked File Reads (`loadFileBounded`)**:
   - Single-RTT fast path probes regular-file status (`-e`, `-d`, `-f`, `-r`), exact byte size (`wc -c`), and reads the first `512 KiB` (`dd bs=65536 count=8`). Files `<= 512 KiB` complete in **one SSH round-trip**.
   - Files `> 512 KiB` paint the first chunk immediately and stream subsequent `512 KiB` chunks with UTF-8 multibyte tail carry up to `maxBytes` (default `8 MiB`), showing a non-blocking **Load More** banner when truncated.
   - Binary detection inspects raw leading bytes (`0x00` NUL check + UTF-8 validity) in JS—never relying on `file` (absent on minimal Linux containers).
2. **Strict Target Isolation**:
   - Requests are keyed to a single captured `ViewerSource` / `PaneTarget` + monotonic revision token.
   - Late results after pane switch, directory change, or unmount are silently dropped; remote transport errors **never** fall back to local filesystem reads.
3. **Large-File & Ultra-Long-Line Degradation**:
   - Above `highlightMaxBytes` (default `4 MiB`) or `highlightMaxLineLength` (default `16,384` chars, e.g. minified bundles), syntax highlighting and folding automatically pause to keep open/scroll latency smooth, with a one-click **Enable Highlighting** override in the banner/status bar.
4. **Large Git Diff Protection (`loadGitDiff`)**:
   - When a multi-file commit diff exceeds the 1 MiB `ExecPane` output limit, `loadGitDiff` falls back to `git show/diff --numstat -z` so the user can inspect individual changed files instead of failing dead.

---

## Keyboard Shortcuts

| Shortcut | `CodeViewer` | `DiffViewer` |
| --- | --- | --- |
| `Cmd/Ctrl + F` | Open Find or reselect the current query | Open Find in Diff or reselect the current query |
| `Enter` / `Shift + Enter` (in Find) | Next / Previous match | Next / Previous match |
| `F3` / `Shift + F3` | Next / Previous match | Next / Previous match |
| `Cmd/Ctrl + G` / `Ctrl + G` | Open Go to Line (`line` or `line:col`) | — |
| `Alt + Z` | Toggle Soft Wrap | Toggle Soft Wrap |
| `Alt + Down` / `Alt + Up` (or `F7` / `Shift + F7`) | — | Next / Previous hunk |
| `Cmd/Ctrl + C` | Copy selection (native `Editor`) | Copy selected code / gutter lines |
| `Escape` | Closes Find / Go-to-Line first; next Escape passes to `EditorHost` | Closes Find / file picker first; next Escape passes to `EditorHost` |

The editor host binds Escape once before the viewer mounts. This lets the command palette, Find and Go to Line close in the reverse order they opened. Cancelling the palette returns to the active field. Below 380 pt, the code viewer moves the view controls below the filename and keeps Copy, Reload and Close on the title row.

---

## Host integration

[Files](../../inspector/files.tsx) passes the exact target captured for the listing. [Git](../../inspector/git.tsx) also checks the owner of the selected change before expanding it. [EditorHost](../editor.tsx) rejects a stale target and handles Escape. Pass `closeEditor` to the viewer for its toolbar Close button.

```tsx
import { closeEditor, openEditor } from "./editor";
import { CodeViewer, DiffViewer } from "./code-viewer";

// In the file-open callback with the captured target and path
openEditor(target, () => <CodeViewer target={target} path={path} onClose={closeEditor} />);

// In the Git expand callback with its original repository and selection
openEditor(target, () => (
  <DiffViewer input={{ kind: "git", target, repo, item, fullContext: true }} onClose={closeEditor} />
));
```

### Direct inline content or patch

```tsx
<CodeViewer content={sourceText} path="src/main.rs" initialLine={42} />

<DiffViewer
  input={{ kind: "texts", oldText, newText, path: "src/app.tsx" }}
  layout="auto"
  splitBreakpoint={840}
/>

<DiffViewer
  input={{ kind: "patch", patch: rawGitDiff }}
  layout="auto"
/>
```
