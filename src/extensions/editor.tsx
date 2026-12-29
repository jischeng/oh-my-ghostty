// A read-only view above the live workspace. The owner supplies the content
// and closes it on unmount. No dummy tab, split, PTY or persisted focus.
import { cleanup, effect, keymap, signal, untracked, View, type JSX, type ViewRef } from "nsh";
import { focusedPaneTarget } from "../nex/client";
import type { PaneTarget } from "../nex/target";
import { editorOpen, overlay } from "../state/ui";

interface Editor {
  target: PaneTarget;
  render: () => JSX.Element;
}

const editor = signal<Editor | null>(null);

export function closeEditor() {
  editor.set(null);
  editorOpen.set(false);
}

// Each native viewer owns its single toolbar and Close button. The host
// owns the overlay, Escape and the lifetime of the exact captured target.
export function openEditor(target: PaneTarget, render: Editor["render"]) {
  if (target !== focusedPaneTarget()) return;
  editor.set({ target, render });
  editorOpen.set(true);
}

function Content(props: { item: Editor; top: number }) {
  let ref: ViewRef | undefined;
  effect(() => {
    if (props.item.target !== focusedPaneTarget()) {
      untracked(closeEditor);
      return;
    }
    if (overlay()) return;
    const timer = setTimeout(() => ref?.focus(), 0);
    cleanup(() => clearTimeout(timer));
    cleanup(keymap.bind("escape", closeEditor, { when: "always", overFocused: true }));
  });
  return (
    <View class="absolute left-0 right-0 bottom-0 bg-pane rounded-(--radius-pane) overflow-hidden" style={{ top: props.top }} testID="extension-editor"
      focusable ref={r => { ref = r; }}>
      {props.item.render()}
    </View>
  );
}

export function EditorHost(props: { top: number }) {
  return <If when={editor()}>{item => <Content item={item()} top={props.top} />}</If>;
}
