// A read-only view above the live workspace. The owner supplies the content
// and closes it on unmount. No dummy tab, split, PTY or persisted focus.
import { cleanup, effect, keymap, signal, Text, untracked, View, type JSX, type ViewRef } from "nsh";
import { focusedPaneTarget } from "../nex/client";
import type { PaneTarget } from "../nex/target";
import { editorOpen, overlay } from "../state/ui";
import { IconButton } from "../ui";

interface Editor {
  target: PaneTarget;
  title: string | null;
  render: () => JSX.Element;
}

const editor = signal<Editor | null>(null);

export function closeEditor() {
  editor.set(null);
  editorOpen.set(false);
}

// Older callers provide a title for the host toolbar. Native viewers
// have their own toolbar and pass the exact target captured by the gesture.
export function openEditor(owner: string | PaneTarget, render: Editor["render"]) {
  const target = focusedPaneTarget();
  if (!target || (typeof owner !== "string" && target !== owner)) return;
  editor.set({ target, title: typeof owner === "string" ? owner : null, render });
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
      {props.item.title !== null ? (
        <View class="h-10 pl-3 pr-2 flex-row items-center gap-2 border-b border-pane-border">
          <Text class="flex-1 text-[13px] font-medium text-foreground line-clamp-1">{props.item.title}</Text>
          <IconButton icon="close" testID="editor-close" label="Close Editor" onPress={closeEditor} />
        </View>
      ) : null}
      {props.item.render()}
    </View>
  );
}

export function EditorHost(props: { top: number }) {
  return <If when={editor()}>{item => <Content item={item()} top={props.top} />}</If>;
}
