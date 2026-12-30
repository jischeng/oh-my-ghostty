// Shared iOS Action Button-style sliding-window Logo Capsule (`<LogoCapsule />`).
//
// Used identically by BOTH the Right Sidebar top plugin bar (`InspectorHeader`)
// and the Left Sidebar bottom-right Tab Groups bar (`GroupFooterControl`):
// - Borderless `28pt` `rounded-full` pill track (`p-[2px]`, `gap-0.5`, ZERO outline).
// - Uniform `24×24` `rounded-full` circular icon-only buttons inside.
// - Scales effortlessly to 10–16+ candidates via a bounded adaptive sliding
//   viewport (`computeCapsuleWindow`) that keeps the active icon centered
//   (clamped cleanly at start/end), slides smoothly via `translateX`, tapers
//   overflowing edge slot(s) (`opacity: 0.45`, `scale(0.9)`), and supports
//   click-to-glide, trackpad/mouse wheel (`onWheel`), and Arrow Left/Right keys.

import { cleanup, computed, effect, keymap, LayoutAnimation, reduceMotion, signal, untracked, View, type JSX, type ViewRef, type ViewStyle, type WheelEvent } from "nsh";
import { appearance } from "../state/appearance";
import { translucent } from "./glass";
import { color, duration, motion } from "./tokens";

export const CAPSULE_ITEM_SIZE = 24;
export const CAPSULE_GAP = 2;
export const CAPSULE_SLOT_STEP = CAPSULE_ITEM_SIZE + CAPSULE_GAP; // 26
export const CAPSULE_PAD = 2;
export const CAPSULE_HEIGHT = CAPSULE_ITEM_SIZE + CAPSULE_PAD * 2; // 28

/** Points per line when mouse wheel reports discrete line deltas. */
const WHEEL_LINE_PX = 16;
/** Accumulated scroll pixels required to step one candidate slot. */
const WHEEL_STEP_THRESHOLD = 18;
/** Minimum ms between consecutive wheel steps so one flick doesn't overshoot. */
const WHEEL_STEP_COOLDOWN_MS = 90;
/** Idle timeout before resetting partial accumulated wheel delta. */
const WHEEL_IDLE_RESET_MS = 180;

/** Shared borderless pill capsule track fill (Right Sidebar top logo bar &
 * Left Sidebar bottom-right Tab Group logo capsule). */
export function capsuleTrackFill(): string {
  const dark = appearance() === "dark";
  return translucent(color("foreground"), dark ? 0.045 : 0.04);
}

/** Quiet hover wash for borderless capsule items and Row 1 controls. */
export function capsuleHoverFill(): string {
  const dark = appearance() === "dark";
  return translucent(color("foreground"), dark ? 0.055 : 0.045);
}

/** Quiet pressed wash matching `rowFill`, visible on both Glass and Classic. */
export function capsulePressedFill(): string {
  const dark = appearance() === "dark";
  return translucent(color("foreground"), dark ? 0.095 : 0.075);
}

/** Crisp borderless tonal pill for the active icon inside a logo capsule. */
export function activeCapsuleSurface() {
  const dark = appearance() === "dark";
  return dark
    ? {
        backgroundColor: translucent(color("foreground"), 0.12),
      }
    : {
        backgroundColor: "#ffffff",
        boxShadow: "0 1px 2px rgba(0,0,0,0.06)",
      };
}

export interface CapsuleWindow {
  /** Total number of candidates. */
  readonly total: number;
  /** Active candidate index, clamped to `[0, max(0, total - 1)]`. */
  readonly activeIndex: number;
  /** Number of visible icon slots fitted into `maxWidth` (`1 .. total`). */
  readonly visibleSlots: number;
  /** Index of the leftmost visible slot (`0 .. total - visibleSlots`). */
  readonly startIndex: number;
  /** Index of the rightmost visible slot (`startIndex + visibleSlots - 1`). */
  readonly endIndex: number;
  /** Horizontal translation (`<= 0`) applied to the inner sliding track. */
  readonly translateX: number;
  /** Exact inner viewport width (`visibleSlots * 24 + (visibleSlots - 1) * 2`). */
  readonly viewportWidth: number;
  /** Exact outer capsule width (`viewportWidth + 4`). */
  readonly capsuleWidth: number;
  /** True when hidden items exist to the left of the visible window. */
  readonly hasMoreLeft: boolean;
  /** True when hidden items exist to the right of the visible window. */
  readonly hasMoreRight: boolean;
  /** True when `total > visibleSlots`. */
  readonly overflowing: boolean;
}

/** Pure sliding-window geometry for the iOS Action Button-style Logo Capsule.
 * Computes `visibleSlots` from `maxWidth`, centers `activeIndex` inside the
 * window (clamped cleanly at start/end), and reports exact overflow edges. */
export function computeCapsuleWindow(
  total: number,
  activeIndex: number,
  maxWidth: number,
  maxVisibleSlots?: number,
): CapsuleWindow {
  if (total <= 0) {
    return {
      total: 0,
      activeIndex: 0,
      visibleSlots: 0,
      startIndex: 0,
      endIndex: -1,
      translateX: 0,
      viewportWidth: 0,
      capsuleWidth: CAPSULE_PAD * 2,
      hasMoreLeft: false,
      hasMoreRight: false,
      overflowing: false,
    };
  }

  const usable = Math.max(CAPSULE_HEIGHT, Math.floor(maxWidth));
  const fit = Math.max(1, Math.floor((usable - CAPSULE_PAD * 2 + CAPSULE_GAP) / CAPSULE_SLOT_STEP));
  const capped =
    maxVisibleSlots != null && maxVisibleSlots > 0
      ? Math.max(1, Math.min(fit, Math.floor(maxVisibleSlots)))
      : fit;
  const visibleSlots = Math.max(1, Math.min(total, capped));

  const clampedActive = Math.max(0, Math.min(total - 1, activeIndex));
  const maxStart = Math.max(0, total - visibleSlots);
  const idealStart = clampedActive - Math.floor((visibleSlots - 1) / 2);
  const startIndex = Math.max(0, Math.min(maxStart, idealStart));
  const endIndex = startIndex + visibleSlots - 1;

  const viewportWidth = visibleSlots * CAPSULE_ITEM_SIZE + Math.max(0, visibleSlots - 1) * CAPSULE_GAP;
  const capsuleWidth = viewportWidth + CAPSULE_PAD * 2;

  return {
    total,
    activeIndex: clampedActive,
    visibleSlots,
    startIndex,
    endIndex,
    translateX: startIndex === 0 ? 0 : -startIndex * CAPSULE_SLOT_STEP,
    viewportWidth,
    capsuleWidth,
    hasMoreLeft: startIndex > 0,
    hasMoreRight: endIndex < total - 1,
    overflowing: total > visibleSlots,
  };
}

export interface CapsuleSlotVisual {
  readonly opacity: number;
  readonly scale: number;
  readonly peeking: boolean;
  readonly inWindow: boolean;
}

/** Progressive edge falloff for a slot inside a sliding `LogoCapsule`.
 * Gently tapers opacity/scale (`0.45` / `0.9`) on the outermost visible slot(s)
 * at edge(s) that still have hidden candidates beyond the viewport. */
export function capsuleSlotVisual(index: number, win: CapsuleWindow): CapsuleSlotVisual {
  const inWindow = index >= win.startIndex && index <= win.endIndex;
  if (!inWindow) {
    return { opacity: 0.3, scale: 0.85, peeking: false, inWindow: false };
  }
  if (index === win.activeIndex || !win.overflowing) {
    return { opacity: 1, scale: 1, peeking: false, inWindow: true };
  }
  if (win.visibleSlots >= 3) {
    const isLeftEdge = win.hasMoreLeft && index === win.startIndex;
    const isRightEdge = win.hasMoreRight && index === win.endIndex;
    if (isLeftEdge || isRightEdge) {
      return { opacity: 0.45, scale: 0.9, peeking: true, inWindow: true };
    }
  } else if (win.visibleSlots === 2) {
    const isLeftEdge = win.hasMoreLeft && index === win.startIndex;
    const isRightEdge = win.hasMoreRight && index === win.endIndex;
    if (isLeftEdge || isRightEdge) {
      return { opacity: 0.65, scale: 0.94, peeking: true, inWindow: true };
    }
  }
  return { opacity: 1, scale: 1, peeking: false, inWindow: true };
}

/** Creates a debounced horizontal/vertical wheel handler that steps cleanly
 * through capsule candidates one slot at a time without overshooting. */
export function createCapsuleWheelStepper(onStep: (delta: -1 | 1) => void): (e: WheelEvent) => void {
  let acc = 0;
  let lastStepAt = 0;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;

  cleanup(() => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  });

  return (e: WheelEvent) => {
    const raw = Math.abs(e.delta.x) >= Math.abs(e.delta.y) ? e.delta.x : e.delta.y;
    const delta = raw * (e.deltaMode === "lines" ? WHEEL_LINE_PX : 1);
    if (delta === 0) return;

    if (idleTimer !== null) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleTimer = null;
      acc = 0;
    }, WHEEL_IDLE_RESET_MS);

    acc += delta;
    if (Math.abs(acc) < WHEEL_STEP_THRESHOLD) return;

    const now = Date.now();
    if (now - lastStepAt < WHEEL_STEP_COOLDOWN_MS) {
      acc = 0;
      return;
    }

    const dir: -1 | 1 = acc > 0 ? 1 : -1;
    acc = 0;
    lastStepAt = now;
    onStep(dir);
  };
}

export interface LogoCapsuleSlotContext<T> {
  readonly item: () => T;
  readonly index: () => number;
  readonly active: () => boolean;
  readonly visual: () => CapsuleSlotVisual;
  readonly window: () => CapsuleWindow;
}

export type CapsuleTrackStyle = ViewStyle;

export interface LogoCapsuleProps<T> {
  readonly items: readonly T[];
  readonly itemKey: (item: T) => string | number;
  readonly activeIndex: number;
  /** Maximum outer capsule width in points (adaptively bounds `visibleSlots`). */
  readonly maxWidth: number;
  /** Optional upper cap on visible slots (defaults to all slots fitting `maxWidth`). */
  readonly maxVisibleSlots?: number;
  /** Called when wheel or Arrow Left/Right steps to a neighboring index. */
  readonly onStep?: (nextIndex: number) => void;
  /** Enable Left/Right arrow keyboard stepping while focused (disable when
   * wrapping `<Tabs>` which already provides native Tablist arrow navigation). */
  readonly arrowNavigation?: boolean;
  /** Optional wrapper around the sliding track (e.g. `<Tabs>` for ARIA tablist).
   * Receives `trackStyle` as an accessor so `translateX` animates smoothly without
   * remounting the track or losing keyboard focus. */
  readonly renderTrack?: (children: JSX.Element, trackStyle: () => CapsuleTrackStyle) => JSX.Element;
  /** Renders one `24×24` slot inside the sliding track. */
  readonly renderItem: (ctx: LogoCapsuleSlotContext<T>) => JSX.Element;
  /** Optional overlay rendered inside the clipped viewport (e.g. drag drop line). */
  readonly viewportOverlay?: (win: CapsuleWindow) => JSX.Element | null;
  readonly testID?: string;
  readonly viewportTestID?: string;
  readonly capsuleRef?: (ref: ViewRef) => void;
}

/** Shared iOS Action Button-style sliding-window Logo Capsule. */
export function LogoCapsule<T>(props: LogoCapsuleProps<T>) {
  const focused = signal(false);
  const win = computed(() =>
    computeCapsuleWindow(props.items.length, props.activeIndex, props.maxWidth, props.maxVisibleSlots),
  );
  const animate = () => !reduceMotion() && duration(motion.sheet) > 0;

  // Trigger smooth native layout slide whenever the sliding window shifts.
  let lastTranslateX = untracked(() => win().translateX);
  effect(() => {
    const nextX = win().translateX;
    if (nextX === lastTranslateX) return;
    lastTranslateX = nextX;
    const ms = reduceMotion() ? 0 : duration(motion.sheet);
    if (ms > 0) {
      LayoutAnimation.configureNext(LayoutAnimation.create(ms, "easeInEaseOut"));
    }
  });

  const stepBy = (delta: -1 | 1) => {
    const total = props.items.length;
    if (total <= 1 || !props.onStep) return;
    const next = Math.max(0, Math.min(total - 1, props.activeIndex + delta));
    if (next !== props.activeIndex) props.onStep(next);
  };

  const onWheel = createCapsuleWheelStepper(stepBy);

  effect(() => {
    if (!props.arrowNavigation || !focused() || !props.onStep) return;
    cleanup(
      keymap.bind(
        {
          left: () => stepBy(-1),
          right: () => stepBy(1),
        },
        { when: "notEditing", repeat: true, overFocused: true },
      ),
    );
  });

  const trackStyle = (): CapsuleTrackStyle => ({
    gap: CAPSULE_GAP,
    left: win().translateX,
    ...(animate()
      ? {
          transitionProperty: "transform" as const,
          transitionDuration: duration(motion.sheet),
          transitionTimingFunction: motion.spring,
        }
      : {}),
  });

  const content = (
    <Each of={props.items} key={props.itemKey}>
      {(item, index) => {
        const active = () => index() === win().activeIndex;
        const visual = () => capsuleSlotVisual(index(), win());
        return props.renderItem({
          item,
          index,
          active,
          visual,
          window: win,
        });
      }}
    </Each>
  );

  return (
    <View
      testID={props.testID}
      ref={props.capsuleRef}
      class="h-7 p-[2px] rounded-full shrink-0 overflow-hidden flex-row items-center"
      style={{
        width: win().capsuleWidth,
        backgroundColor: capsuleTrackFill(),
      }}
      onWheel={props.onStep && props.items.length > 1 ? onWheel : undefined}
      onFocusIn={() => focused.set(true)}
      onFocusOut={() => focused.set(false)}
    >
      <View
        testID={props.viewportTestID}
        class="h-6 overflow-hidden relative"
        style={{ width: win().viewportWidth }}
      >
        {props.renderTrack ? (
          props.renderTrack(content, trackStyle)
        ) : (
          <View class="absolute top-0 bottom-0 flex-row items-center" style={trackStyle()}>
            {content}
          </View>
        )}
        {props.viewportOverlay ? props.viewportOverlay(win()) : null}
      </View>
    </View>
  );
}
