// Updates of the app itself (Settings ▸ General, "Check for Updates…"):
// checked at launch and every few hours from the GitHub releases named in
// nsh.json's "updater", downloaded in the background, and installed when
// the app quits or on "Install Update and Relaunch". Sessions run in the
// server, so a relaunch keeps them going.

import { computed, openUrl, signal } from "nsh";
import { checkForUpdate, downloadUpdate, installAndRestart, installOnQuit, shellInfo, type AppUpdate } from "nsh/updater";
import manifest from "../../nsh.json";
import { setSetting, settings } from "./settings";
import { t } from "./i18n";
import { showToast } from "./toasts";

export type UpdateState =
  /** A development run, or a build without an updater: nothing to check. */
  | { kind: "unavailable" }
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "upToDate" }
  /** Found; not downloaded (automatic downloads are off, or it cannot install here). */
  | { kind: "available"; update: AppUpdate }
  | { kind: "downloading"; update: AppUpdate; progress: number | null }
  /** Downloaded and checked; installs as the app quits when `onQuit`. */
  | { kind: "ready"; update: AppUpdate; onQuit: boolean }
  | { kind: "error"; message: string };

export const updateState = signal<UpdateState>({ kind: "idle" });

/** Whether the person is to be told: they asked, or an update is ready. */
const telling = signal(false);

export interface UpdateNotice {
  text: string;
  /** Under way: a spinner, nothing to press. */
  busy: boolean;
  /** Downloaded: only the relaunch is left. */
  ready: boolean;
  action?: string;
}

/** What the update notice says now; null: none. */
export const updateNotice = computed((): UpdateNotice | null => {
  const s = updateState();
  if (!telling()) return null;
  switch (s.kind) {
    case "available":
      return { text: t("settings.general.updateAvailable", { version: s.update.version }), busy: false, ready: false, action: s.update.canInstall ? t("notices.updateNow") : t("settings.general.download") };
    case "downloading":
      return { text: s.progress ? t("notices.downloadingPct", { pct: Math.round(s.progress * 100) }) : t("notices.downloadingShort"), busy: true, ready: false };
    case "ready":
      return { text: t("notices.updateReadyBanner"), busy: false, ready: true, action: t("notices.relaunchNow") };
    default:
      return null;
  }
});

export const dismissUpdateNotice = () => telling.set(false);

/** The installed version ("0.1.0 (1)"), or null in a development run. */
export function installedVersion(): string | null {
  try {
    const s = shellInfo();
    return s.version ? `${s.version}${s.build != null ? ` (${s.build})` : ""}` : null;
  } catch {
    return null;
  }
}

/** This build's version: the packaged app's version when installed, else
 * the app manifest version in a development run. */
export function appVersion(): string {
  try {
    const v = shellInfo().version;
    if (v) return v;
  } catch {
    // Development run or test without nsh/updater.
  }
  return manifest.version;
}

/** Whether this run can update itself at all (a packaged build). */
export function updatesAvailableHere(): boolean {
  return "updater" in manifest && installedVersion() != null;
}

const HOURS = 60 * 60 * 1000;
const INTERVAL = 4 * HOURS;
let started = false;
let busy = false;

/** Checks at launch (a few seconds in) and every 4 hours after. */
export function startUpdates() {
  if (started) return;
  started = true;
  if (!updatesAvailableHere()) {
    updateState.set({ kind: "unavailable" });
    return;
  }
  setTimeout(() => void checkForUpdates({ quiet: true }), 8000);
  setInterval(() => void checkForUpdates({ quiet: true }), INTERVAL);
}

/**
 * Asks for a newer version. `quiet` (the background checks) says nothing
 * unless an update is ready; otherwise the result shows in Settings and a
 * notice.
 */
export async function checkForUpdates(opts: { quiet?: boolean } = {}): Promise<void> {
  if (busy) return;
  const st = updateState();
  // A downloaded update stays ready; checking again would only find it again.
  if (st.kind === "ready" || st.kind === "downloading") {
    if (!opts.quiet) telling.set(true);
    return;
  }
  if (!updatesAvailableHere()) {
    updateState.set({ kind: "unavailable" });
    if (!opts.quiet) showToast({ kind: "info", title: t("notices.updatesDisabled") }, 3000);
    return;
  }
  busy = true;
  updateState.set({ kind: "checking" });
  try {
    const found = await checkForUpdate();
    setSetting("lastUpdateCheck", Date.now());
    if (!found) {
      updateState.set({ kind: "upToDate" });
      if (!opts.quiet) showToast({ kind: "success", title: t("settings.general.upToDate") }, 2500);
      return;
    }
    if (found.canInstall && settings().autoDownloadUpdates) {
      busy = false;
      await download(found, opts.quiet ?? false);
      return;
    }
    updateState.set({ kind: "available", update: found });
    if (!opts.quiet) telling.set(true);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    updateState.set({ kind: "error", message });
    if (!opts.quiet) showToast({ kind: "error", title: t("settings.general.checkFailed"), body: message }, 5000);
  } finally {
    busy = false;
  }
}

async function download(update: AppUpdate, quiet: boolean): Promise<boolean> {
  if (busy) return false;
  busy = true;
  if (!quiet) telling.set(true);
  updateState.set({ kind: "downloading", update, progress: 0 });
  try {
    await downloadUpdate(({ received, total }) => {
      updateState.set({ kind: "downloading", update, progress: total ? received / total : null });
    });
    let onQuit = false;
    if (settings().autoInstallUpdates) {
      await installOnQuit();
      onQuit = true;
    }
    updateState.set({ kind: "ready", update, onQuit });
    telling.set(true);
    return true;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    updateState.set({ kind: "error", message });
    if (!quiet) showToast({ kind: "error", title: t("notices.downloadFailed"), body: message }, 5000);
    return false;
  } finally {
    busy = false;
  }
}

/** Downloads the update found (when it has not been) and relaunches into it.
 * Where this run cannot replace the app (`canInstall` false: a read-only or
 * translocated location), it opens the update's download page instead. */
export async function installUpdate(): Promise<void> {
  const st = updateState();
  if (st.kind === "available") {
    if (!st.update.canInstall) {
      void openUrl(st.update.url ?? "https://github.com/jischeng/oh-my-ghostty/releases/latest");
      return;
    }
    if (!(await download(st.update, false))) return;
  } else if (st.kind !== "ready") {
    return;
  }
  try {
    await installAndRestart();
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    updateState.set({ kind: "error", message });
    showToast({ kind: "error", title: t("notices.installFailed"), body: message }, 5000);
  }
}

/** Whether there is an update to install now. */
export function canInstallUpdate(): boolean {
  const st = updateState();
  return st.kind === "ready" || (st.kind === "available" && st.update.canInstall);
}

/** "Last checked 33 minutes ago", as Rex says it. */
export function lastCheckedLabel(now = Date.now()): string {
  const at = settings().lastUpdateCheck;
  if (at == null) return t("notices.notCheckedYet");
  const mins = Math.max(0, Math.round((now - at) / 60000));
  if (mins < 1) return t("notices.lastCheckedJustNow");
  if (mins < 60) return mins === 1 ? t("notices.lastCheckedMinOne") : t("notices.lastCheckedMinMany", { n: mins });
  const hours = Math.round(mins / 60);
  if (hours < 24) return hours === 1 ? t("notices.lastCheckedHourOne") : t("notices.lastCheckedHourMany", { n: hours });
  const days = Math.round(hours / 24);
  return days === 1 ? t("notices.lastCheckedDayOne") : t("notices.lastCheckedDayMany", { n: days });
}
