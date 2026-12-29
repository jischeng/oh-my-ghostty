import { cleanup } from "nsh";
import { dialogsOpen, editorOpen, find, inspectorFocused, overlay } from "../state/ui";
import { CodeViewer } from "../extensions/code-viewer/CodeViewer";
import { closeEditor, openEditor } from "../extensions/editor";
import { FilesInspector } from "../extensions/files/FilesInspector";

// The path and target form a pair. Never resolve the path again against
// a different pane, even if it happens to have the same working directory.
export function renderFilesInspector() {
  cleanup(() => {
    inspectorFocused.set(false);
    closeEditor();
  });
  return (
    <FilesInspector
      keyboardSuspended={editorOpen() || overlay() !== null || find() !== null || dialogsOpen() > 0}
      onFocusChange={inspectorFocused.set}
      onOpenFile={(target, path) => {
        openEditor(target, () => <CodeViewer target={target} path={path} onClose={closeEditor} />);
      }}
    />
  );
}
