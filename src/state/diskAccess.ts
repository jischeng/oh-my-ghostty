// Full Disk Access on macOS. Without it, macOS asks "Nex would like to
// access data from other apps" whenever a program in a terminal reads another
// app's files, and asks again and again. At launch, once onboarded and
// connected, Nex checks both itself and its server: the server outlives the
// app, so one started before the access was given (or by an older Nex, whose
// signature differs) still lacks it after the app is reopened. Only an
// installed Nex asks: a development run or a test is another program to macOS.

import { effect, openUrl, platform, signal, untracked } from "nsh";
import { Nex } from "nex-native";
import { listDir, stopServer } from "../nex/actions";
import { status } from "../nex/client";
import { demoMode } from "./demo";
import { setSetting, settings } from "./settings";
import { installedVersion } from "./updates";

/** What the launch check found: the app lacks the access, or only its
 * server does. */
export type DiskAccessPrompt = "grant" | "restartServer";

export const diskAccessPrompt = signal<DiskAccessPrompt | null>(null);

const SETTINGS_URL = "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles";

/** Checks once, after the first connection. */
export function startDiskAccessCheck() {
  if (platform.os !== "macos" || !installedVersion() || demoMode) return;
  let checked = false;
  effect(() => {
    if (checked || status().state !== "connected" || !settings().onboarded) return;
    checked = true;
    // Out of the effect: the check writes the prompt's signal.
    if (untracked(settings).askFullDiskAccess) queueMicrotask(() => void check());
  });
}

async function check() {
  if (Nex.fullDiskAccess() === false) {
    diskAccessPrompt.set("grant");
    return;
  }
  const probe = Nex.fullDiskAccessProbe();
  // A server inside the app has the app's access.
  if (!probe || status().origin === "embedded") return;
  if ((await listDir(0, probe)) === null) diskAccessPrompt.set("restartServer");
}

export function openDiskAccessSettings() {
  diskAccessPrompt.set(null);
  openUrl(SETTINGS_URL);
}

/** Stops the server; the connection starts a new one, which this app
 * starts with its access. */
export function restartServer() {
  diskAccessPrompt.set(null);
  void stopServer();
}

export function dismissDiskAccess(forever: boolean) {
  diskAccessPrompt.set(null);
  if (forever) setSetting("askFullDiskAccess", false);
}
