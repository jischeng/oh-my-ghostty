// What programs report becomes notices: activity (OSC 7501) per Settings ▸
// Notifications ▸ status, program notifications (OSC 9 / 777), bells and
// OSC 52 copies (only the focused pane's reach the clipboard), and long
// shell commands finishing (OSC 133 D) out of view. A muted tab stays
// quiet; a pane in view gets no system notification or sound.

import { cleanup, Clipboard, effect, Notifications } from "nsh";
import { currentTab, focusedPaneId, onPaneEvent, paneInfo, tabOfPane } from "../nex/client";
import { sshTarget, type Activity, type PaneEvent } from "../nex/types";
import { settings, type StatusKind } from "./settings";
import { playSound, willPlay } from "./sounds";
import { dismissToast, showToast, type Toast } from "./toasts";
import { editorOpen, windowFocused } from "./ui";
import { paneIsShown, type PaneSource } from "../nex/paneState";
import { foreground, mountedPaneViews, paneView } from "../extensions/pane";
import { t } from "./i18n";
import { paneTitle } from "../workspace/titles";

export interface NotifyActivityOptions {
  source?: PaneSource;
  /** A plugin can supply more specific wording for its own notices. */
  title?: string;
  /** Optional toast action button (e.g. "Show" to reveal a hidden in-pane view). */
  action?: Toast["action"];
}

function inView(pane: number, source: PaneSource = "terminal"): boolean {
  const where = tabOfPane(pane);
  return !!where && windowFocused() && !editorOpen() && currentTab()?.id === where.tab.id &&
    paneIsShown(where.tab, pane) && foreground(pane) === source;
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
  const source = options?.source ?? "terminal";
  const visible = inView(paneId, source);
  const title = paneTitle(paneInfo(paneId), undefined, source);
  const label = t(`activity.${kind}` as const);
  const toastTitle = options?.title ?? `${title} · ${label}`;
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
    system(`${title} — ${label}`, cleanMsg ?? "", chime);
  }
  if (chime) playSound(conf.sound);
  return toastId;
}

/** A mounted view can outlive the tab's UI. Observe its reports at app scope,
 * so focus changes, streaming text, language changes and remounts don't replay
 * notifications. Only a transition or a new request can produce another one. */
function watchViewReports(reveal: (pane: number, source: PaneSource) => void) {
  type Notice = { activity: Activity; request?: number | string; toast?: number };
  const current = new Map<number, Notice>();
  const retire = (key: number) => {
    const toast = current.get(key)?.toast;
    current.delete(key);
    if (toast != null) void Promise.resolve().then(() => dismissToast(toast));
  };
  cleanup(() => { for (const key of current.keys()) retire(key); });
  effect(() => {
    const removed = new Set(current.keys());
    for (const [pane, view] of mountedPaneViews()) {
      const activity = view.activity();
      if (activity === "Idle") continue;
      const request = view.activityId?.();
      const key = view.key;
      removed.delete(key);
      const prev = current.get(key);
      if (prev?.activity === activity && prev.request === request) continue;
      retire(key);
      const notice: Notice = { activity, request };
      current.set(key, notice);
      const live = () => current.get(key) === notice && paneView(pane) === view && view.valid() &&
        view.activity() === activity && view.activityId?.() === request;
      // Resolve visibility and preferences after the current batch settles.
      setTimeout(() => {
        if (!live()) return;
        notice.toast = notifyPaneActivity(pane, activity, view.activityMessage?.(), {
          source: "view", title: view.notificationTitle?.(activity),
          action: { label: t("common.show"), run: () => { if (live()) reveal(pane, "view"); } },
        });
      }, 0);
    }
    for (const key of removed) retire(key);
  });
}

export function startNotifications(reveal: (pane: number, source: PaneSource) => void) {
  watchViewReports(reveal);
  cleanup(onPaneEvent((e: PaneEvent) => {
    const where = tabOfPane(e.pane);
    const muted = !!where?.tab.muted;
    const title = paneTitle(paneInfo(e.pane), undefined, "terminal");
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
        if (e.pane === focusedPaneId() && inView(e.pane)) Clipboard.writeText(e.text);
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
  }));
}

/** `5s`, `2m 05s`, `1h 03m`. */
export function duration(ms: number): string {
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m}m ${String(sec % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}
