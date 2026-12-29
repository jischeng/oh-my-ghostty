// Nex's own mark, as Settings ▸ General shows it beside the update status
// and the first launch while a shell starts: the app's icon (the one chosen
// in Settings ▸ General ▸ App Icon), and a badge on its
// corner saying where the update stands (Rex's icon with a green check).

import { Image, View } from "nsh";
import { appIconDef } from "../state/appIcon";
import { Icon } from "./icon";
import type { IconName } from "./icons";

export type AppMarkBadge = "upToDate" | "available" | "error" | "busy" | null;

const BADGE: Record<Exclude<AppMarkBadge, null>, { fill: string; icon: IconName }> = {
  upToDate: { fill: "bg-chart-2", icon: "check" },
  available: { fill: "bg-chart-1", icon: "arrowDown" },
  error: { fill: "bg-status-error", icon: "warning" },
  busy: { fill: "bg-fg-tertiary", icon: "refresh" },
};

export function AppMark(props: { size?: number; badge?: AppMarkBadge }) {
  const s = () => props.size ?? 38;
  return (
    <View style={{ width: s(), height: s() }}>
      <Image src={appIconDef().image} accessibilityLabel="OMG" style={{ width: s(), height: s() }} />
      {props.badge ? (
        <View
          class={`absolute -right-[3px] -bottom-[3px] w-[17px] h-[17px] rounded-full items-center justify-center border-2 border-card ${BADGE[props.badge].fill}`}
        >
          <Icon name={BADGE[props.badge].icon} size={9} tone="icon-glyph" strokeWidth={3} />
        </View>
      ) : null}
    </View>
  );
}
