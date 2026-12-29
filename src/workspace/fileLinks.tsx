import { cleanup, effect, signal, untracked } from "nsh";
import { CodeViewer } from "../extensions/code-viewer/CodeViewer";
import { closeEditor, openEditor } from "../extensions/editor";
import { runPaneCommand } from "../nex/actions";
import { currentTab, focusedPaneId, focusedPaneTarget, paneInfo, status } from "../nex/client";
import { resolveTarget, type PaneTarget } from "../nex/target";
import { tabPanes } from "../nex/types";
import { settings } from "../state/settings";
import { showToast } from "../state/toasts";
import { editorOpen } from "../state/ui";

export interface FileHit {
  pane: number;
  generation: string;
  server: number;
  path: string;
  line: number;
}

export function belongsTo(hit: FileHit, target: PaneTarget | null): target is PaneTarget {
  return !!target && target.pane === hit.pane && target.serverGeneration === hit.server &&
    !!hit.generation && target.generation === hit.generation;
}

/** Preserve symlink/.. semantics. The selected host's kernel resolves the
 * path. Neither a URL authority nor a directory can select a host. */
export function fileLocation(hit: FileHit, target: PaneTarget, home?: string) {
  if (!belongsTo(hit, target) || !target.cwd.startsWith("/")) return null;
  let { path, line } = hit;
  const uri = /^file:/i.test(path);
  if (uri) {
    try {
      const url = new URL(path);
      if (url.protocol !== "file:" || url.username || url.password || url.search || url.port) return null;
      const host = target.location === "Local" ? "" : target.location.Ssh.host.split("@").at(-1)?.toLowerCase();
      if (url.hostname && url.hostname !== "localhost" && url.hostname.toLowerCase() !== host) return null;
      if (url.hash && !/^#L[1-9][0-9]*$/.test(url.hash)) return null;
      if (url.hash) line = Number(url.hash.slice(2));
      path = decodeURIComponent(url.pathname);
      if (!path.startsWith("/")) return null;
    } catch {
      return null;
    }
  }
  if (!Number.isInteger(line) || line < 0 || line > 2147483647 || !path || path.endsWith("/") ||
      path.startsWith("//") || /^[a-z][a-z0-9+.-]*:/i.test(path)) return null;
  if (path.startsWith("~/")) {
    if (!home?.startsWith("/")) return null;
    path = home.replace(/\/$/, "") + path.slice(1);
  } else if (!path.startsWith("/")) {
    path = target.cwd.replace(/\/$/, "") + "/" + path;
  }
  if (path.length > 4096 || /[\x00-\x1f\x7f]/.test(path)) return null;
  return { path, line: line || undefined, uri };
}

async function preview(hit: FileHit, target: PaneTarget) {
  let home: string | undefined;
  if (hit.path.startsWith("~/")) {
    try {
      const result = await runPaneCommand(target, ["/bin/sh", "-c", 'printf %s "$HOME"'], 3000);
      if (result?.code === 0) home = new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(result.stdout));
    } catch {
      // An unavailable target never authorizes looking up the local home.
    }
  }
  if (focusedPaneTarget() !== target || settings().linkHandling === "neverOpen") return;
  const file = fileLocation(hit, target, home);
  if (!file) {
    showToast({ kind: "error", title: "Cannot open this path on the selected host." });
    return;
  }
  const open = () => {
    if (focusedPaneTarget() !== target || editorOpen() || settings().linkHandling === "neverOpen") return;
    openEditor(target, () => <CodeViewer target={target} path={file.path} initialLine={file.line} onClose={closeEditor} />);
  };
  if (file.uri && settings().linkHandling === "askFirst") {
    showToast({ kind: "info", title: "Open file?", body: file.path, action: { label: "Open", run: open } }, 8000);
  } else open();
}

/** Press on an inactive pane asks the server for focus. Wait for that exact
 * pane, never resolve against the previously focused one, even on timeout. */
export function terminalFileLinks(pane: () => number) {
  const pending = signal<{ hit: FileHit; previous: number | null; deadline: number } | null>(null);
  effect(() => {
    const request = pending();
    if (!request) return;
    const { hit, previous } = request;
    const tab = currentTab();
    const focused = focusedPaneId();
    const source = resolveTarget(null, paneInfo(hit.pane), status());
    const valid = pane() === hit.pane && tab && tabPanes(tab).includes(hit.pane) && belongsTo(hit, source);
    if (valid && focused === previous && focused !== hit.pane) {
      const timeout = setTimeout(() => pending.set(null), Math.max(0, request.deadline - Date.now()));
      cleanup(() => clearTimeout(timeout));
      return;
    }
    const target = focusedPaneTarget();
    untracked(() => {
      void Promise.resolve().then(() => {
        if (pending() !== request) return;
        pending.set(null);
        if (valid && belongsTo(hit, target) && focusedPaneTarget() === target) void preview(hit, target);
      });
    });
  });
  return (hit: FileHit) => {
    if (hit.pane !== pane() || settings().linkHandling === "neverOpen") return;
    pending.set({ hit, previous: focusedPaneId(), deadline: Date.now() + 1500 });
  };
}
