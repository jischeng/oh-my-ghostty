import { batch, computed, signal } from "nsh";
import { focusedPaneId } from "../nex/client";
import { settings, setSetting } from "../state/settings";
import { find, panesCovered, settingsOpen, terminalRef } from "../state/ui";

export const inspectorOpen = computed(() => settings().inspectorVisible);
export function setInspectorVisible(show: boolean) {
  setSetting("inspectorVisible", show);
  if (!show) {
    endInspectorResize(undefined, true);
    const pane = focusedPaneId();
    setTimeout(() => {
      if (pane === focusedPaneId() && !inspectorOpen() && !panesCovered() && !settingsOpen()) terminalRef(pane)?.focus();
    }, 0);
  }
}

export function toggleInspector(id: string) {
  const close = inspectorOpen() && settings().inspectorTab === id;
  batch(() => {
    if (find()) find.set(null);
    if (!close) setSetting("inspectorTab", id);
    setInspectorVisible(!close);
  });
}

export const defaultInspectorWidth = 348;
const live = signal<number | null>(null);
const clamp = (w: number) => Math.max(268, Math.min(720, Math.round(w)));
export const inspectorWidth = computed(() => live() ?? clamp(settings().inspectorWidth));
let drag: { x: number; width: number; max: number } | undefined;

export function beginInspectorResize(x: number, width: number, max: number) {
  drag = { x, width, max };
}

export function moveInspectorResize(x: number) {
  if (drag) live.set(clamp(Math.min(drag.max, drag.width + drag.x - x)));
}

export function endInspectorResize(dx?: number, cancel = false) {
  if (!drag) return;
  if (dx != null) moveInspectorResize(drag.x + dx);
  const width = live();
  drag = undefined;
  if (!cancel && width != null && inspectorOpen()) setSetting("inspectorWidth", width);
  live.set(null);
}
