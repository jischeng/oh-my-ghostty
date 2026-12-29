import { mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { GitInspector } from "../src/extensions/git/GitInspector";
import type { GitSource } from "../src/extensions/git/model";

const oid = "a".repeat(40);
const encode = (s: string) => Array.from(new TextEncoder().encode(s));
function source(host: string): GitSource {
  return { host, remote: host !== "Local", cwd: "/work/project", async run(argv) {
    const raw = argv.includes("rev-parse") ? "/work/project\n"
      : argv.includes("status") ? "# branch.oid " + oid + "\0# branch.head " + host + "-main\0? src/hello.ts\0"
      : argv.includes("log") ? oid + "\0Alice\0" + "2026-12-29\0Fix focus\0"
      : "@@ -1 +1 @@\n-old\n+" + host + "-line\n";
    return { code: 0, stdout: encode(raw), stderr: [] };
  } };
}
function Demo() {
  const target = signal<GitSource | null>(source("Local"));
  return (
    <Window id="main" title="Git test">
      <View class="flex-1">
        <View class="flex-row h-10">
          <Text onPress={() => target.set(source("cloud"))} testID="remote">Remote</Text>
          <Text onPress={() => target.set(null)} testID="lost">Offline</Text>
        </View>
        <GitInspector source={target()} unavailable="No target" close={() => target.set(null)} />
      </View>
    </Window>
  );
}
mount(Demo);
