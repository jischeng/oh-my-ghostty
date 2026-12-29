// What the sidebar and the tab bar share for moving tabs: the dragged tab
// itself, and the menu of sessions.

import { View } from "nsh";
import * as A from "../nex/actions";
import { canMoveToSession, sessions } from "../nex/client";
import type { TabInfo } from "../nex/types";
import { appearance } from "../state/appearance";
import { gapOpen, lifted, tabGrab } from "../state/tabDrag";
import { duration, glassOn, motion, TabIcon } from "../ui";
import { sessionTitle, tabTitleParts } from "./titles";
import { TitleLabel } from "./TitleLabel";

/** The selected tab's fill under its glass, which alone takes the strip's
 * colour: lighter than the strip, as Rex's is. */
export const selectedFill = () => (appearance() === "dark" ? "rgba(255,255,255,0.1)" : "rgba(255,255,255,0.8)");

/** Its hairline, which sets it off the strip it fills the height of. */
export const selectedEdge = () => (appearance() === "dark" ? "rgba(255,255,255,0.12)" : "rgba(0,0,0,0.1)");

/** The dragged tab, over the window's content: held where it was grabbed,
 * then gliding into its place. It looks as the selected tab does, which it
 * is (Rex selects a tab as it is pressed). */
export function LiftedTab() {
  return (
    <>
      {lifted() ? (
        <View
          testID="tab-lifted"
          class="absolute left-0 top-0"
          style={{
            pointerEvents: "none",
            transform: `translate(${lifted()!.at.x}px, ${lifted()!.at.y}px)`,
            ...(lifted()!.gliding ? { transitionProperty: "transform", transitionDuration: duration(motion.popover), transitionTimingFunction: motion.easeOut } : {}),
          }}
        >
          {/* Solid, not glass, so what it passes over doesn't show through;
              with the fill over it, the shade the tab has at rest. */}
          <View class="absolute left-0 right-0 top-0 bottom-0 rounded-full bg-tab" />
          <View
            class="h-[30px] flex-row items-center pl-1.5 pr-3 rounded-full bg-tab border border-tab-border"
            style={{ width: tabGrab().width, gap: tabGrab().gap, ...(glassOn() ? { backgroundColor: selectedFill(), borderColor: selectedEdge() } : {}), boxShadow: "0 2px 8px rgba(0,0,0,0.25)" }}
          >
            <TabIcon tab={lifted()!.tab} active tabWidth={tabGrab().width} />
            <TitleLabel class="flex-1" parts={tabTitleParts(lifted()!.tab)} mainClass="font-medium text-foreground" />
          </View>
        </View>
      ) : null}
      {/* Unseen: the shifts are transforms, which tests can't read. */}
      {gapOpen() ? <View testID="tab-gap" class="absolute w-px h-px" /> : null}
    </>
  );
}

/** "Move to Session", listing the sessions `tab` is not in. */
export function moveToSessionItem(tab: number) {
  const others = sessions().filter((s) => !s.tabs.some((t) => t.id === tab));
  return {
    label: "Move to Session",
    disabled: others.length === 0 || !canMoveToSession(),
    submenu: others.map((s) => ({ label: sessionTitle(s), onSelect: () => void A.moveTabToSession(tab, s.id) })),
  };
}
