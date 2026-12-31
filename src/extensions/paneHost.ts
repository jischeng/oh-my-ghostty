import { batch, cleanup, effect, signal, untracked } from "nsh";
import { newTab } from "../nex/actions";
import { focusedPaneId, model, paneInfo, status } from "../nex/client";
import { resolveTarget, type PaneTarget } from "../nex/target";
import { mountPaneView, paneView, type PaneContent, type PaneView } from "./pane";

interface Pending {
  generation: number;
  ready: (target: PaneTarget) => void;
  failed: () => void;
  timer: number;
}

/** One owner per extension. Content supplies its protocol and presentation
 * data, the host binds it to a specific pane / server generation and owns
 * teardown, including background views and deferred new-tab requests. */
export function createPaneHost<T extends object>() {
  type Entry = T & { view: PaneView };
  const entries = signal(new Map<number, Entry>());
  const get = (id: number) => entries().get(id);
  const focused = () => get(focusedPaneId() ?? -1);
  const pending = new Map<number, Pending>();
  let lifetime = 0;
  let active = false;

  const mount = (target: PaneTarget, data: T, content: Omit<PaneContent, "valid">) => {
    const id = target.pane;
    const valid = () => active && resolveTarget(target, paneInfo(id), status()) === target;
    // Never overwrite a different owner's draft or live process. Replacing
    // content is explicit and requires the current owner to detach it first.
    if (!valid() || paneView(id)) return;
    return batch(() => {
      const view: PaneView = mountPaneView(id, {
        ...content,
        valid: () => get(id)?.view === view && valid(),
        onDetach() {
          if (get(id)?.view === view) {
            const next = new Map(entries());
            next.delete(id);
            entries.set(next);
          }
          content.onDetach?.();
        },
      });
      entries.set(new Map(entries()).set(id, { ...data, view }));
      return view;
    });
  };

  const finish = (id: number, target?: PaneTarget) => {
    const entry = pending.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    pending.delete(id);
    if (target?.location === "Local" && !paneView(id)) entry.ready(target);
    else entry.failed();
  };
  const check = (id: number, entry: Pending) => {
    const pane = paneInfo(id);
    const connection = status();
    if (connection.state !== "connected" || connection.generation !== entry.generation || pane?.exited != null) {
      return finish(id);
    }
    // The pane can arrive in a later model than the NewTab reply.
    const target = resolveTarget(null, pane, connection);
    if (target) finish(id, target);
  };

  /** Never infer a destination from focus after the asynchronous reply. */
  const newLocalTab = async (ready: Pending["ready"], failed: Pending["failed"]) => {
    if (!active || status().state !== "connected") return false;
    const token = lifetime;
    const generation = status().generation;
    const id = await newTab();
    if (!active || token !== lifetime || id == null) return false;
    const entry = { generation, ready, failed, timer: setTimeout(() => finish(id), 8000) };
    pending.set(id, entry);
    check(id, entry);
    return true;
  };

  const activate = (onTargetChanged?: () => void) => {
    active = true;
    lifetime++;
    effect(() => {
      model().panes;
      status();
      const current = entries();
      untracked(() => {
        for (const [id, { view }] of current) {
          if (view.valid()) continue;
          view.detach();
          const p = paneInfo(id);
          if (p && p.exited == null) onTargetChanged?.();
        }
        for (const [id, entry] of pending) check(id, entry);
      });
    });
    cleanup(() => {
      active = false;
      for (const entry of pending.values()) clearTimeout(entry.timer);
      pending.clear();
      for (const { view } of entries().values()) view.detach();
    });
  };
  return { activate, focused, mount, newLocalTab };
}
