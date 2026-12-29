// The app's icon, as Settings ▸ General ▸ App Icon picks it: one of the
// variants in assets/icons (rendered to assets/icon/variants), applied while
// the app runs (Nex.setAppIcon) and shown wherever Nex shows its mark. The
// packaged app's own icon (nsh.json "icon") is the default, OMG.

import { effect, platform } from "nsh";
import { Nex } from "nex-native";
import { settings } from "./settings";
import { settingsOpen } from "./ui";
import omg from "../../assets/icon/omg.png";
import greenBlack from "../../assets/icon/variants/green-black.png";
import greenBlackMac from "../../assets/icon/variants/green-black-macos.png";
import greenGraphite from "../../assets/icon/variants/green-graphite.png";
import greenGraphiteMac from "../../assets/icon/variants/green-graphite-macos.png";
import greenWhite from "../../assets/icon/variants/green-white.png";
import greenWhiteMac from "../../assets/icon/variants/green-white-macos.png";
import blueBlack from "../../assets/icon/variants/blue-black.png";
import blueBlackMac from "../../assets/icon/variants/blue-black-macos.png";
import blueGraphite from "../../assets/icon/variants/blue-graphite.png";
import blueGraphiteMac from "../../assets/icon/variants/blue-graphite-macos.png";
import blueWhite from "../../assets/icon/variants/blue-white.png";
import blueWhiteMac from "../../assets/icon/variants/blue-white-macos.png";
import purpleBlack from "../../assets/icon/variants/purple-black.png";
import purpleBlackMac from "../../assets/icon/variants/purple-black-macos.png";
import purpleGraphite from "../../assets/icon/variants/purple-graphite.png";
import purpleGraphiteMac from "../../assets/icon/variants/purple-graphite-macos.png";
import purpleWhite from "../../assets/icon/variants/purple-white.png";
import purpleWhiteMac from "../../assets/icon/variants/purple-white-macos.png";
import redBlack from "../../assets/icon/variants/red-black.png";
import redBlackMac from "../../assets/icon/variants/red-black-macos.png";
import redGraphite from "../../assets/icon/variants/red-graphite.png";
import redGraphiteMac from "../../assets/icon/variants/red-graphite-macos.png";
import redWhite from "../../assets/icon/variants/red-white.png";
import redWhiteMac from "../../assets/icon/variants/red-white-macos.png";
import amberBlack from "../../assets/icon/variants/amber-black.png";
import amberBlackMac from "../../assets/icon/variants/amber-black-macos.png";
import amberGraphite from "../../assets/icon/variants/amber-graphite.png";
import amberGraphiteMac from "../../assets/icon/variants/amber-graphite-macos.png";
import amberWhite from "../../assets/icon/variants/amber-white.png";
import amberWhiteMac from "../../assets/icon/variants/amber-white-macos.png";

/** An imported image (nsh's ImageAsset). */
type ImageAsset = typeof greenBlack;

export interface AppIconDef {
  id: string;
  label: string;
  /** The full-bleed tile (the picker, the app's mark, Windows' windows). */
  image: ImageAsset;
  /** The tile inset on its canvas as the Dock's icons are (macOS). */
  dock: ImageAsset;
}

export const APP_ICONS: AppIconDef[] = [
  { id: "omg", label: "OMG", image: omg, dock: omg },
  { id: "green-graphite", label: "Green Graphite", image: greenGraphite, dock: greenGraphiteMac },
  { id: "green-black", label: "Green Black", image: greenBlack, dock: greenBlackMac },
  { id: "green-white", label: "Green White", image: greenWhite, dock: greenWhiteMac },
  { id: "blue-black", label: "Blue Black", image: blueBlack, dock: blueBlackMac },
  { id: "blue-graphite", label: "Blue Graphite", image: blueGraphite, dock: blueGraphiteMac },
  { id: "blue-white", label: "Blue White", image: blueWhite, dock: blueWhiteMac },
  { id: "purple-black", label: "Purple Black", image: purpleBlack, dock: purpleBlackMac },
  { id: "purple-graphite", label: "Purple Graphite", image: purpleGraphite, dock: purpleGraphiteMac },
  { id: "purple-white", label: "Purple White", image: purpleWhite, dock: purpleWhiteMac },
  { id: "red-black", label: "Red Black", image: redBlack, dock: redBlackMac },
  { id: "red-graphite", label: "Red Graphite", image: redGraphite, dock: redGraphiteMac },
  { id: "red-white", label: "Red White", image: redWhite, dock: redWhiteMac },
  { id: "amber-black", label: "Amber Black", image: amberBlack, dock: amberBlackMac },
  { id: "amber-graphite", label: "Amber Graphite", image: amberGraphite, dock: amberGraphiteMac },
  { id: "amber-white", label: "Amber White", image: amberWhite, dock: amberWhiteMac },
];

export const DEFAULT_APP_ICON = "omg";

/** The ids of the earlier icons that are gone, as the closest of these. */
const RENAMED: Record<string, string> = {
  "green-gray": "green-graphite",
  "purple-glass": "purple-graphite",
  "yellow-black": "amber-black",
  "yellow-glass": "amber-graphite",
};

/** The chosen icon (the default for an unknown id). */
export function appIconDef(id: string = settings().appIcon): AppIconDef {
  const wanted = RENAMED[id] ?? id;
  return APP_ICONS.find((i) => i.id === wanted) ?? APP_ICONS[0];
}

async function apply(def: AppIconDef): Promise<void> {
  const asset = platform.os === "macos" ? def.dock : def.image;
  const bytes = new Uint8Array(await (await fetch(asset.url)).arrayBuffer());
  await Nex.setAppIcon(bytes);
}

/** Keeps the running app's icon the chosen one: as it starts (unless it is
 * the default, which the app already has), as the choice changes, and as
 * Settings opens (a new window starts with the default). */
export function startAppIcon(): void {
  let changed = false;
  effect(() => {
    const id = settings().appIcon;
    settingsOpen();
    if (id !== DEFAULT_APP_ICON) changed = true;
    if (!changed) return;
    // Settings' window is made after this turn: give it a moment.
    setTimeout(() => void apply(appIconDef(id)).catch(() => {}), 60);
  });
}
