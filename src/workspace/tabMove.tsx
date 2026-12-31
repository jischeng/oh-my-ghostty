// What the sidebar and the tab bar share for moving tabs: the dragged tab
// itself, selected-tab glass tokens, trigger-anchor refs and the session menu.

import { View, type ViewRef } from "nsh";
import * as A from "../nex/actions";
import { canMoveToSession, sessions } from "../nex/client";
import { appearance } from "../state/appearance";
import { t } from "../state/i18n";
import { gapOpen, lifted, tabGrab } from "../state/tabDrag";
import { duration, glassOn, motion, shadow, TabIcon } from "../ui";
import { sessionTitle, tabTitleParts } from "./titles";
import { TitleLabel } from "./TitleLabel";

/** The selected tab's fill under its glass: slightly lifted off the chrome,
 * matching Rex's ceramic/glass active pill. */
export const selectedFill = () => (appearance() === "dark" ? "rgba(255,255,255,0.1)" : "rgba(255,255,255,0.8)");

/** The selected tab's subtle specular hairline edge under glass. */
export const selectedEdge = () => (appearance() === "dark" ? "rgba(255,255,255,0.14)" : "rgba(0,0,0,0.1)");

/** Quiet hover wash for inactive tabs (half the strength of an active row). */
export const subtleHoverFill = () => (appearance() === "dark" ? "rgba(255,255,255,0.045)" : "rgba(0,0,0,0.04)");

/** Quiet, crisp active tab surface safe inside AppKit `NSScrollView`:
 * avoids `glassEffect` / `backdropFilter` (which paints macOS scroll views
 * solid white) while matching the right sidebar's active tab luminance and rim. */
export const selectedGlassSurface = () => ({
  backgroundColor: selectedFill(),
  borderColor: selectedEdge(),
  boxShadow: appearance() === "dark"
    ? "inset 0 0.5px 0 rgba(255,255,255,0.14)"
    : "0 1px 2px rgba(0,0,0,0.05)",
});

type TriggerGetter = () => ViewRef | undefined;
const activityTriggers = new Set<TriggerGetter>();
const sessionTriggers = new Set<TriggerGetter>();

export function registerActivityTrigger(get: TriggerGetter): () => void {
  activityTriggers.add(get);
  return () => { activityTriggers.delete(get); };
}

export function registerSessionTrigger(get: TriggerGetter): () => void {
  sessionTriggers.add(get);
  return () => { sessionTriggers.delete(get); };
}

async function measureFirst(set: Set<TriggerGetter>) {
  const list = [...set].reverse();
  for (const get of list) {
    const ref = get();
    if (!ref) continue;
    try {
      const m = await ref.measure();
      if (m && m.bounds.size.width > 0 && m.bounds.size.height > 0) return m;
    } catch {}
  }
  return null;
}

export const measureActivityTrigger = () => measureFirst(activityTriggers);
export const measureSessionTrigger = () => measureFirst(sessionTriggers);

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
          {/* Solid backing under glass so what the dragged tab passes over does not bleed through. */}
          <View class="absolute inset-0 rounded-(--radius-row) bg-tab" />
          <View
            class="h-[30px] flex-row items-center pl-1.5 pr-3 rounded-(--radius-row) bg-tab border border-tab-border overflow-hidden"
            style={{
              width: tabGrab().width,
              gap: tabGrab().gap,
              ...(glassOn() ? { backgroundColor: selectedFill(), borderColor: selectedEdge() } : {}),
              boxShadow: shadow.glass,
            }}
          >
            <TabIcon tab={lifted()!.tab} active tabWidth={tabGrab().width} />
            <TitleLabel class="flex-1" parts={tabTitleParts(lifted()!.tab)} strong />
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
  const others = sessions().filter((s) => !s.tabs.some((tabItem) => tabItem.id === tab));
  return {
    label: t("workspace.moveToSession"),
    disabled: others.length === 0 || !canMoveToSession(),
    submenu: others.map((s) => ({ label: sessionTitle(s), onSelect: () => void A.moveTabToSession(tab, s.id) })),
  };
}
