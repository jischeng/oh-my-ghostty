// What programs report becomes notices: activity (OSC 7501) per Settings ▸
// Notifications ▸ status, program notifications (OSC 9 / 777), bells and
// OSC 52 copies (only the focused pane's reach the clipboard), and long
// shell commands finishing (OSC 133 D) out of view. A muted tab stays
// quiet; a pane in view gets no system notification or sound.

import { Clipboard, Notifications } from "nsh";
import { currentTab, focusedPaneId, onPaneEvent, paneInfo, tabOfPane } from "../nex/client";
import { sshTarget, type Activity, type PaneEvent } from "../nex/types";
import { settings, type StatusKind } from "./settings";
import { playSound, willPlay } from "./sounds";
import { showToast, type Toast } from "./toasts";
import { windowFocused } from "./ui";
import { paneTitle } from "../workspace/titles";

export interface NotifyActivityOptions {
  /** Override toast title (defaults to `${paneTitle}: ${kind}`). */
  title?: string;
  /** Optional toast action button (e.g. "Show" to reveal a hidden in-pane view). */
  action?: Toast["action"];
  /** Pass `shown()` for in-pane views: when false (view hidden on current tab),
   * notices still fire because the user cannot see the view. */
  visible?: boolean;
}

function inView(pane: number): boolean {
  const where = tabOfPane(pane);
  return !!where && windowFocused() && currentTab()?.id === where.tab.id;
}

let permissionAsked = false;
let notices = 0;
/** `silent` when Nex plays its own chime for it. */
async function system(title: string, body: string, silent = false) {
  try {
    if (!permissionAsked) {
      permissionAsked = true;
      await Notifications.requestPermission();
    }
    await Notifications.show({ id: `nex-${++notices}`, title, body, silent });
  } catch {
    // No notification service: in-app notices still show.
  }
}

/** Unified activity notification path for both terminal OSC 7501 reports and
 * native in-pane views (such as ACP Agents). Respects `settings().status`,
 * tab muting, focus/visibility, toasts, configured sounds, and OS notices. */
export function notifyPaneActivity(
  paneId: number,
  activity: Activity,
  message?: string | null,
  options?: NotifyActivityOptions,
): number | undefined {
  if (activity === "Idle") return;
  const where = tabOfPane(paneId);
  const muted = !!where?.tab.muted;
  const s = settings();
  const kind = activity.toLowerCase() as StatusKind;
  const conf = s.status[kind];
  if (!conf || !conf.enabled || muted) return;
  const visible = (options?.visible ?? true) && inView(paneId);
  const title = paneTitle(paneInfo(paneId));
  const toastTitle = options?.title ?? `${title}: ${kind}`;
  const cleanMsg = message?.trim() || undefined;
  let toastId: number | undefined;
  if (activity !== "Working" && !visible) {
    toastId = showToast({
      kind,
      title: toastTitle,
      body: cleanMsg ?? where?.session.name,
      pane: paneId,
      action: options?.action,
    }, 6000);
  }
  const chime = conf.playSound && kind !== "working" && !visible && willPlay();
  if (s.systemNotifications && conf.systemNotification && !visible) {
    system(`${title} — ${kind}`, cleanMsg ?? "", chime);
  }
  if (chime) playSound(conf.sound);
  return toastId;
}

export function startNotifications(showPane: (pane: number) => void) {
  onPaneEvent((e: PaneEvent) => {
    const where = tabOfPane(e.pane);
    const muted = !!where?.tab.muted;
    const title = paneTitle(paneInfo(e.pane));
    const s = settings();
    switch (e.type) {
      case "activity":
        notifyPaneActivity(e.pane, e.activity as Activity, e.message);
        return;
      case "notify": {
        if (!s.terminalNotifications || muted) return;
        const visible = inView(e.pane);
        if (!visible) showToast({ kind: "info", title: e.title ?? title, body: e.body, pane: e.pane }, 6000);
        if (s.systemNotifications && !visible) system(e.title ?? title, e.body, willPlay());
        if (!visible) playSound("attention");
        return;
      }
      case "bell":
        return;
      case "clipboard":
        // Only the pane the person is in may write the clipboard.
        if (e.pane === focusedPaneId() && windowFocused()) Clipboard.writeText(e.text);
        return;
      case "commandFinished": {
        if (!s.commandNotifications || muted || inView(e.pane)) return;
        if (e.millis < s.commandMinSeconds * 1000) return;
        const failed = e.code != null && e.code !== 0;
        const what = `${failed ? `Failed (exit ${e.code})` : "Finished"} after ${duration(e.millis)}`;
        showToast({ kind: failed ? "error" : "done", title, body: what, pane: e.pane }, 6000);
        if (s.systemNotifications) system(title, what, willPlay());
        playSound(failed ? "error" : s.commandSound);
        return;
      }
      case "exited": {
        const p = paneInfo(e.pane);
        const ssh = sshTarget(p);
        if (ssh && e.code !== 0 && p?.context.state !== "Ready" && !muted) {
          showToast({ kind: "error", title: "SSH connection ended",
            body: "Check SSH access and the installed omgd revision on " + ssh.host + "." }, 8000);
        }
        return;
      }
    }
  });
  void showPane;
}

/** `5s`, `2m 05s`, `1h 03m`. */
export function duration(ms: number): string {
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m}m ${String(sec % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}
