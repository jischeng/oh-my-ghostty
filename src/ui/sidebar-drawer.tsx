// Shared collapsible sidebar drawer motion and clipping shell.
// Both the Left SessionSidebar and the Right InspectorHost use this single
// source of truth for easing curve, duration, reduced-motion instant snap,
// and edge-pinned fixed-width clipping so panel content glides smoothly
// toward the window edge without squishing.

import {
  cleanup,
  computed,
  effect,
  LayoutAnimation,
  signal,
  untracked,
  View,
  type JSX,
  type StyleProp,
  type ViewStyle,
} from "nsh";
import { duration, motion } from "./tokens";

/** Single source of truth for collapsible drawer slide easing and timing. */
export const DRAWER_EASING = "easeInEaseOut" as const;
export const DRAWER_SETTLE_DELAY_MS = 120;
export const DRAWER_FINISH_SLACK_MS = 40;

/** Current drawer slide duration in ms (0 when Animation is Off / reduced motion). */
export function drawerDuration(): number {
  return duration(motion.sheet);
}

/** Tracks initial settings hydration so reactive drawers snap on startup
 * rather than playing an entrance slide for restored state. */
const settingsReady = signal(true);

export function markDrawerSettingsReady(loaded: Promise<void>): void {
  settingsReady.set(false);
  void loaded.finally(() => settingsReady.set(true));
}

export function drawerAnimationsReady(): boolean {
  return settingsReady();
}

/** Count of drawers currently sliding or settling so glass panes can simplify
 * expensive blur glows during either Left or Right drawer slides. */
const activeSettlingCount = signal(0);
export const anyDrawerSettling = computed(() => activeSettlingCount() > 0);

/** Runs `then` once what was just changed is on screen: by the second frame
 * from now, for sure. In one frame with it, an animation takes the views it
 * brought for its own and fades them in. (A hidden window draws no frames:
 * a timer too.) */
function onceDrawn(then: () => void): void {
  let ran = false;
  const run = () => {
    if (ran) return;
    ran = true;
    then();
  };
  requestAnimationFrame(() => requestAnimationFrame(run));
  setTimeout(run, 100);
}

function configureDrawerAnimation(ms: number, onEnd?: () => void): void {
  LayoutAnimation.configureNext(LayoutAnimation.create(ms, DRAWER_EASING, "opacity"), onEnd);
}

export interface DrawerMotionOptions {
  /** Whether the drawer wants to be open. */
  open: () => boolean;
  /** Target width when open (in points). */
  targetWidth: () => number;
  /** While true (pointer drag-resize), width tracks targetWidth directly. */
  resizing?: () => boolean;
  /** Optional gate: when false, transitions snap synchronously without sliding. */
  animate?: () => boolean;
  /** Imperative mode (module-level singletons): transitions are driven via
   * `slideTo()` rather than a component-scoped `effect()`. */
  manual?: boolean;
  /** Called right before mounting on open (e.g. Left Sidebar setting commit). */
  onBeforeOpen?: () => void;
  /** Called right after finishing close (e.g. Left Sidebar setting commit). */
  onAfterClose?: () => void;
}

export interface DrawerMotion {
  /** True while the drawer is open or sliding closed. */
  mounted: () => boolean;
  /** True while the drawer claims its expanded width. */
  expanded: () => boolean;
  /** Current outer clipping shell width (`0` or `targetWidth()`). */
  width: () => number;
  /** True while an open or close slide animation is actively running. */
  sliding: () => boolean;
  /** True while sliding and briefly after finish until native frames settle. */
  settling: () => boolean;
  /** Active slide direction (`true` opening, `false` closing, `null` at rest). */
  target: () => boolean | null;
  /** Drive an open/close transition (slides when enabled, else snaps). */
  slideTo: (visible: boolean) => void;
}

export function createDrawerMotion(options: DrawerMotionOptions): DrawerMotion {
  const initial = untracked(options.open);
  const keepMounted = signal(initial);
  const animExpanded = signal(initial);
  const sliding = signal(false);
  const settling = signal(false);

  let slidingTo: boolean | null = null;
  let gen = 0;
  let finishTimer: ReturnType<typeof setTimeout> | null = null;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  let countedSettling = false;
  let disposed = false;

  const setSettling = (active: boolean) => {
    if (active === countedSettling) return;
    countedSettling = active;
    settling.set(active);
    activeSettlingCount.update((n) => Math.max(0, n + (active ? 1 : -1)));
  };

  const clearTimers = () => {
    if (finishTimer !== null) {
      clearTimeout(finishTimer);
      finishTimer = null;
    }
    if (settleTimer !== null) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
  };

  const snap = (visible: boolean) => {
    clearTimers();
    ++gen;
    slidingTo = null;
    sliding.set(false);
    setSettling(false);
    if (visible) {
      options.onBeforeOpen?.();
      keepMounted.set(true);
      animExpanded.set(true);
    } else {
      options.onAfterClose?.();
      keepMounted.set(false);
      animExpanded.set(false);
    }
  };

  const slideTo = (visible: boolean) => {
    if (disposed) return;
    if (options.manual) {
      if (visible === (slidingTo ?? untracked(options.open))) return;
    } else if (visible === (slidingTo ?? untracked(keepMounted))) {
      return;
    }

    const ms = drawerDuration();
    const shouldAnimate =
      ms > 0 &&
      !(options.resizing?.() ?? false) &&
      (options.animate ? untracked(options.animate) : true);

    if (!shouldAnimate) {
      snap(visible);
      return;
    }

    // Asked again while already sliding: turn back from where it is.
    const midway = slidingTo !== null;
    clearTimers();
    const mine = ++gen;
    slidingTo = visible;

    const finish = () => {
      if (disposed || mine !== gen || slidingTo === null) return;
      const finalVisible = slidingTo;
      slidingTo = null;
      if (finishTimer !== null) {
        clearTimeout(finishTimer);
        finishTimer = null;
      }
      if (!finalVisible) {
        options.onAfterClose?.();
        keepMounted.set(false);
        animExpanded.set(false);
      } else {
        keepMounted.set(true);
        animExpanded.set(true);
      }
      sliding.set(false);
      settleTimer = setTimeout(() => {
        settleTimer = null;
        if (!disposed && mine === gen) setSettling(false);
      }, DRAWER_SETTLE_DELAY_MS);
    };

    const start = () => {
      if (disposed || mine !== gen) return;
      configureDrawerAnimation(ms, finish);
      animExpanded.set(visible);
      // The native callback is not promised in headless or hidden windows: a timer too.
      finishTimer = setTimeout(finish, ms + DRAWER_FINISH_SLACK_MS);
    };

    if (midway) {
      // Reversed before the initial frame even started moving: finish immediately.
      if (untracked(animExpanded) === visible) {
        finish();
        return;
      }
      start();
      return;
    }

    // Mount incoming state first at its starting width; then animate on frame 2.
    sliding.set(true);
    setSettling(true);
    if (visible) {
      animExpanded.set(false);
      keepMounted.set(true);
      options.onBeforeOpen?.();
    } else {
      animExpanded.set(true);
      keepMounted.set(true);
    }
    onceDrawn(start);
  };

  if (!options.manual) {
    let lastOpen = initial;
    effect(() => {
      const want = options.open();
      const ms = drawerDuration();
      untracked(() => {
        if (ms === 0 && slidingTo !== null) {
          lastOpen = want;
          snap(want);
          return;
        }
        if (want === lastOpen) return;
        lastOpen = want;
        slideTo(want);
      });
    });

    cleanup(() => {
      disposed = true;
      clearTimers();
      ++gen;
      slidingTo = null;
      setSettling(false);
    });
  }

  const instant = () => drawerDuration() === 0;

  const mounted = computed(() => {
    if (instant()) return options.open();
    if (options.manual) return sliding() ? keepMounted() : options.open();
    return keepMounted();
  });

  const expanded = computed(() => {
    if (instant()) return options.open();
    if (options.manual) return sliding() ? animExpanded() : options.open();
    return animExpanded();
  });

  const width = computed(() => (expanded() ? options.targetWidth() : 0));

  return {
    mounted,
    expanded,
    width,
    sliding,
    settling,
    target: () => slidingTo,
    slideTo,
  };
}

/** Shared clipping shell for collapsible sidebars on either window edge.
 * Pins its fixed-width inner content against the inner edge (`right-0` for a
 * left drawer, `left-0` for a right drawer) so contents glide smoothly out
 * toward the window edge as `width` collapses instead of squishing. */
export function SidebarDrawer(props: {
  edge: "left" | "right";
  width: number;
  contentWidth: number;
  testID?: string;
  class?: string;
  style?: StyleProp<ViewStyle>;
  contentClass?: string;
  contentStyle?: StyleProp<ViewStyle>;
  children?: JSX.Element;
}) {
  return (
    <View
      testID={props.testID}
      class={`overflow-hidden ${props.class ?? "h-full"}`}
      style={[{ width: props.width }, props.style]}
    >
      <View
        class={`absolute top-0 bottom-0 ${props.edge === "left" ? "right-0" : "left-0"} ${props.contentClass ?? ""}`}
        style={[{ width: props.contentWidth }, props.contentStyle]}
      >
        {props.children}
      </View>
    </View>
  );
}
