import { mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { CodeViewer } from "../src/extensions/code-viewer/CodeViewer";
import type { ViewerSource } from "../src/extensions/code-viewer/types";
import { applyAppearance } from "../src/state/appearance";
import { loadSettings } from "../src/state/settings";
import { Button } from "../src/ui";

const text = [
  "# Release notes", "",
  "Review **staged changes** before a release. Keep the shell and the workspace together.", "",
  "## Verification", "",
  "- [x] Reconnect the original terminal", "- [ ] Review the changes", "",
  "| Target | Status |", "| --- | --- |", "| Linux | Passed |", "| macOS | Pending |", "",
  "> The remote session stays on the host.", "",
  "~~~sh", "git diff --cached", "~~~", "",
  "[Project](https://links.invalid/blocked) ![Diagram](https://images.invalid/test.png)",
  "![Local](file:///missing.png)", "",
  "<img src='https://images.invalid/hidden.png'>",
].join("\n");

function Harness() {
  void loadSettings();
  applyAppearance();
  const selection = signal("README.md");
  const reads = signal(0);
  const source: ViewerSource = {
    id: "test-host:pty-a", host: "omg-ssh-test", remote: true, cwd: "/project",
    async run(argv) {
      reads.update(n => n + 1);
      const path = argv[4];
      if (path === "gone.md") return null;
      const bytes = path === "lossy.md" ? new Uint8Array([254, 97, 98])
        : new TextEncoder().encode(path === "large.md" ? "Markdown\n".repeat(6000) : text);
      const header = new TextEncoder().encode(String(bytes.byteLength));
      return { code: 0, stdout: [...header, 0, ...bytes], stderr: [] };
    },
  };
  return (
    <Window id="main" title="Markdown">
      <View class="flex-1 bg-chrome">
        <View class="flex-row items-center gap-1 h-8 px-1">
          {["README.md", "large.md", "lossy.md", "gone.md", "code.ts"].map((name, index) =>
            <Button testID={"open-" + index} size="sm" label={String(index + 1)}
              onPress={() => selection.set(name)} />)}
          <Text class="text-fg-muted text-[11px]" testID="reads">{String(reads())}</Text>
        </View>
        <CodeViewer testID="doc" path={selection()} source={source} initialLine={4} />
      </View>
    </Window>
  );
}
mount(Harness);
