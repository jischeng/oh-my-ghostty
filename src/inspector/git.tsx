import { cleanup, computed } from "nsh";
import { DiffViewer } from "../extensions/code-viewer/DiffViewer";
import { GitInspector, type GitUnavailable } from "../extensions/git/GitInspector";
import { closeEditor, openEditor } from "../extensions/editor";
import { focusedPaneId, focusedPaneTarget, paneInfo, status } from "../nex/client";
import type { PaneTarget } from "../nex/target";
import { runPaneCommand } from "../nex/actions";
import { openSettings } from "../state/ui";
import { gitOperations } from "./gitActions";
import type { GitSource } from "../extensions/git/model";

// Capture the target once. The runtime rejects requests that outlive the
// current attachment, directory, pane focus or server generation.
const source = computed<(GitSource & { target: PaneTarget }) | null>(() => {
  const target = focusedPaneTarget();
  if (!target) return null;
  const host = target.location === "Local" ? "Local" : target.location.Ssh.host;
  const locKey = target.location === "Local" ? "local" : `ssh:${target.location.Ssh.host}:${target.location.Ssh.session}`;
  const cacheKey = `${target.serverGeneration}:${target.pane}:${target.generation}:${locKey}:${target.cwd}`;
  return {
    target, cwd: target.cwd, host, remote: target.location !== "Local", cacheKey,
    run: (argv: string[]) => runPaneCommand(target, argv),
    operate: gitOperations(target),
  };
});

function unavailableReason(): string | GitUnavailable {
  const s = status();
  if (s.state !== "connected") return "Waiting for the session server…";
  if ((s.server?.protocol ?? 0) < 9) return "Restart with the OMG session server supporting protocol 9.";
  const pane = paneInfo(focusedPaneId());
  if (!pane || pane.exited != null) return "Select a running terminal.";
  if (pane.context.location === "Unknown") {
    return {
      icon: "gitBranch",
      title: "Unmanaged SSH host",
      text: "Add this host in Remote Hosts to view Git status and history.",
      action: {
        label: "Open Remote Hosts",
        testID: "git-open-remote-hosts",
        onPress: () => openSettings("remote-hosts"),
      },
    };
  }
  return "Waiting for a verified host and working directory.";
}

// The host controls activation, layout and focus. Git
// receives a pane-bound command runner and a read-only editor slot.
export function renderGitInspector() {
  cleanup(closeEditor);
  return (
    <GitInspector source={source()} unavailable={unavailableReason()} openDiff={(owner, repo, item) => {
      const current = source();
      if (!current || current !== owner) return;
      const { target } = current;
      openEditor(target, () => (
        <DiffViewer input={{ kind: "git", target, repo, item, fullContext: true }} onClose={closeEditor} />
      ));
    }} />
  );
}
