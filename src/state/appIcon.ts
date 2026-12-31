// The packaged app already uses omg.png. Only change its running icon
// when a choice or an unacknowledged activity requires it.
import { cleanup, computed, effect, platform } from "nsh";
import { Nex } from "nex-native";
import { paneView } from "../extensions/pane";
import { focusedPaneId, model, status } from "../nex/client";
import { createActivityIcon, type AppIconId } from "./appIconPolicy";
import { settings, type StatusKind } from "./settings";
import { t } from "./i18n";
import { settingsOpen, windowFocused } from "./ui";
import omg from "../../assets/icon/omg.png";
import success from "../../assets/icon/omg-success.png";
import error from "../../assets/icon/omg-error.png";
import asking from "../../assets/icon/omg-asking.png";

interface AppIconDef {
  id: AppIconId;
  label: string;
  image: typeof omg;
}

export const APP_ICONS: AppIconDef[] = [
  { id: "omg", get label() { return t("settings.general.iconDefault"); }, image: omg },
  { id: "omg-success", get label() { return t("settings.general.iconSuccess"); }, image: success },
  { id: "omg-error", get label() { return t("settings.general.iconError"); }, image: error },
  { id: "omg-asking", get label() { return t("settings.general.iconWaiting"); }, image: asking },
];

export function appIconDef(id = settings().appIcon): AppIconDef {
  return APP_ICONS.find(icon => icon.id === id) ?? APP_ICONS[0];
}

export const supportsActivityIcon = platform.os === "macos" || platform.os === "windows";

export function startAppIcon(): void {
  if (!supportsActivityIcon) return;
  const activityIcon = createActivityIcon();
  const current = computed(() => {
    const s = settings();
    if (!s.activityAppIcon || status().state !== "connected") return s.appIcon;
    return activityIcon(
      model(),
      windowFocused() ? focusedPaneId() : null,
      activity => s.status[activity.toLowerCase() as StatusKind].enabled,
      (paneId) => {
        const v = paneView(paneId);
        if (!v) return null;
        return {
          activity: v.activity(),
          message: v.activityMessage?.() ?? null,
          visible: v.visible(),
        };
      },
    ) ?? s.appIcon;
  });
  let changed = false;
  effect(() => {
    const id = current();
    // Windows creates a new HWND for Settings with the bundled icon.
    if (platform.os === "windows") settingsOpen();
    if (!changed && id === "omg") return;
    changed = true;
    let cancelled = false;
    async function apply() {
      const asset = appIconDef(id).image;
      const bytes = new Uint8Array(await (await fetch(asset.url)).arrayBuffer());
      if (!cancelled) await Nex.setAppIcon(bytes);
    }
    const timer = setTimeout(() => void apply().catch(() => {}), 60);
    cleanup(() => { cancelled = true; clearTimeout(timer); });
  });
}
