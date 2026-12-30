// Real NSH views, isolated from the user's filesystem and provider accounts.
import { mount, platform, signal, View } from "nsh";
import { Window } from "nsh/desktop";
import { InspectorHeader } from "../src/ui";
import { applyAppearance } from "../src/state/appearance";
import { loadSettings } from "../src/state/settings";
import { GitInspector } from "../src/extensions/git/GitInspector";
import type { GitSource } from "../src/extensions/git/model";
import { InspectorQuotaView } from "../src/extensions/agent-quota/ui/InspectorView";
import { CODEX_LIVE_HEALTHY, FIXTURE_NOW_MS } from "./fixtures/agent-quota/snapshots";
import { createMockFilesHostAdapter, FilesInspector } from "../src/extensions/files";

const options = [
  { label: "Git", value: "git", icon: "gitBranch" },
  { label: "Files", value: "files", icon: "folder" },
  { label: "Quota", value: "agent-quota", icon: "activity" },
] as const;
const cwd = "/workspace/console";
const response = (data: string) => ({ code: 0, stdout: Array.from(new TextEncoder().encode(data)), stderr: [] });
const source: GitSource = {
  cwd, host: "Local", remote: false,
  async run(args) {
    if (args.includes("rev-parse")) return response(cwd + "\n");
    if (args.includes("status")) return response("# branch.oid " + "a".repeat(40) +
      "\0# branch.head nex/workspace\0? src/extensions/quick-input/QuickInputComposer.tsx\0");
    return response("");
  },
};

function Harness() {
  void loadSettings();
  applyAppearance();
  const panel = signal<typeof options[number]["value"]>("git");
  const closed = signal(false);
  const ordered = signal([...options]);
  const files = createMockFilesHostAdapter({
    initialTarget: { cwd, pane: 1, location: "Local", generation: "one", serverGeneration: 1 },
    async runPaneCommand(_, args) {
      return args[2]?.includes("OMG_FILES_V1")
        ? response(["OMG_FILES_V1", "OK", "3:0", "d", "src", "", "f", "README.md", "", "f", "界面测试.tsx", "", "END", ""].join("\0"))
        : null;
    },
  });
  // The host draws the only close button.
  const adapter = { ...files, onClose: undefined };
  return (
    <Window id="main" title="Inspector">
      <View class="flex-1 bg-sidebar" testID={`inspector-stage-${platform.os}`}>
        <If when={!closed()}>
          <InspectorHeader options={ordered()} value={panel()} onChange={panel.set} onClose={() => closed.set(true)}
            onMove={(from, to) => {
              const next = ordered().slice();
              const index = (value: string) => next.findIndex(o => o.value === value);
              next.splice(index(to), 0, next.splice(index(from), 1)[0]);
              ordered.set(next);
            }}
            onReset={() => ordered.set([...options])} />
          <If when={panel() === "git"}><GitInspector source={source} unavailable="Offline" /></If>
          <If when={panel() === "files"}><FilesInspector adapter={adapter} /></If>
          <If when={panel() === "agent-quota"}>
            <InspectorQuotaView snapshot={CODEX_LIVE_HEALTHY} nowMs={FIXTURE_NOW_MS} onSelectProvider={() => {}} />
          </If>
        </If>
      </View>
    </Window>
  );
}
mount(Harness);
