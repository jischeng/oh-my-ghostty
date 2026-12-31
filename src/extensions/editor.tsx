// A read-only view occupying the workspace content column. The owner supplies the content
// and closes it on unmount. No dummy tab, split, PTY or persisted focus.
import { cleanup, computed, effect, keymap, signal, untracked, View, type JSX, type ViewRef } from "nsh";
import { focusedPaneTarget } from "../nex/client";
import type { PaneTarget } from "../nex/target";
import { settings } from "../state/settings";
import { dialogsOpen, editorOpen, overlay } from "../state/ui";
import { glassOn, paneGlassEdge } from "../ui";

interface Editor {
  key: number;
  target: PaneTarget;
  render: () => JSX.Element;
}

let serial = 0;
const editor = signal<Editor | null>(null);

export function closeEditor() {
  editor.set(null);
  editorOpen.set(false);
}

// Each native viewer owns its single toolbar and Close button. The host
// owns the overlay, Escape and the lifetime of the exact captured target.
export function openEditor(target: PaneTarget, render: Editor["render"]) {
  if (target !== focusedPaneTarget()) return;
  editor.set({ key: ++serial, target, render });
  editorOpen.set(true);
}

function Content(props: { item: Editor }) {
  let ref: ViewRef | undefined;
  const compact = computed(() => settings().paneStyle === "compact");
  // Bind once, before the viewer mounts. Rebinding when the palette closes
  // would put this Escape ahead of a still-open Find or Go to Line bar.
  cleanup(keymap.bind("escape", () => {
    if (!overlay() && !dialogsOpen()) closeEditor();
  }, { when: "always", overFocused: true }));
  effect(() => {
    if (props.item.target !== focusedPaneTarget()) {
      untracked(closeEditor);
      return;
    }
    const timer = setTimeout(() => {
      if (!overlay() && !dialogsOpen()) ref?.focus();
    }, 0);
    cleanup(() => clearTimeout(timer));
  });
  return (
    <View
      class={`absolute inset-0 bg-pane overflow-hidden ${
        compact() ? "" : `rounded-(--radius-pane) ${glassOn() ? "p-px" : "border border-pane-border"}`
      }`}
      style={{
        boxShadow: !compact() && glassOn() ? paneGlassEdge() : undefined,
      }}
      testID="extension-editor"
      focusable
      ref={r => { ref = r; }}
    >
      {props.item.render()}
    </View>
  );
}

export function EditorHost() {
  // A second file is a new document. Resizing the same document must keep
  // its find box, selection and scroll position.
  return <Each of={editor() ? [editor()!] : []} key={e => e.key}>{item => <Content item={item()} />}</Each>;
}
