import { expect, open, test } from "nsh/test";

// One isolated real GTK app per process. Markers use wall time only to align
// with /proc. Each duration covers a user action through an observable UI state.
export function benchmark(enabled: boolean, inspectDiff = enabled) {
  test("fixed GTK workload " + (inspectDiff ? "diff" : enabled ? "enabled" : "off"), async () => {
    const mark = (name: string, start = Date.now()) => {
      console.log("OMG_PERF " + JSON.stringify({ name, start, end: Date.now() }));
    };
    const opening = Date.now();
    const app = await open("../../App.tsx", {
      width: 1440, height: 850, platform: "linux",
      storage: { "nex.settings.v1": JSON.stringify({
        revision: 9, onboarded: true, keymap: "default", toolbarLayout: "above", closeConfirm: "never",
        gitInspectorEnabled: enabled, agentQuotaEnabled: enabled, aiRenameEnabled: enabled,
        quickInputEnabled: enabled, inspectorVisible: false, aiRenameExternalEnabled: false,
      }) },
    });
    const term = "id:pane-terminal";
    const title = (value: string) => app.waitUntil(() => app.texts("id:pane-title").some((s) => s.includes(value)), { timeout: 15000 });
    const send = async (command: string, selector = term) => {
      await app.type(selector, command);
      await app.keyboard.press("enter");
    };
    const measure = async (name: string, run: () => Promise<void>) => {
      const start = Date.now();
      await run();
      mark(name, start);
    };
    const palette = async () => {
      await app.keyboard.press("ctrl+shift+p");
      await app.waitFor("id:palette-input");
      await app.keyboard.press("escape");
      await app.waitUntil(() => app.count("id:palette-input") === 0);
    };
    try {
      await app.waitFor(term, { timeout: 30000 });
      mark("open", opening);
      expect(app.count("id:git-toggle") > 0).toBe(enabled);
      await app.wait(500);
      mark("baseline");
      for (let i = 0; i < 6; i++) {
        if (i) await measure("newTab", async () => {
          await app.press("id:toolbar-new-tab");
          await app.waitFor("id:tab-" + i);
        });
        await send('cd "$OMG_BENCH_ROOT/tab-' + i + '"');
        await title("tab-" + i);
      }
      for (let i = 0; i < 12; i++) {
        const tab = [0, 4, 2, 1, 5, 3][i % 6]!;
        await measure("switch", async () => {
          await app.press("id:tab-" + tab);
          await title("tab-" + tab);
        });
      }
      await send('cd "$OMG_BENCH_ROOT/bigdir"');
      await title("bigdir");
      for (let i = 0; i < 5; i++) {
        await measure("directory", async () => {
          await app.keyboard.press("ctrl+shift+g");
          await app.waitFor("id:palette-row-item-00000", { timeout: 15000 });
        });
        // This page was opened directly. A second Escape goes to the PTY.
        await app.keyboard.press("escape");
        await app.waitUntil(() => app.count("id:palette-input") === 0);
      }
      await send('cd "$OMG_BENCH_ROOT/bigdiff"');
      await title("bigdiff");
      await send('python3 "$OMG_BENCH_ROOT/fixture.py" diff && cd "$OMG_BENCH_ROOT/diff-done"');
      await title("diff-done");
      await send('cd "$OMG_BENCH_ROOT/bigdiff"');
      await title("bigdiff");
      if (inspectDiff) {
        await measure("gitStatus", async () => {
          await app.press("id:git-toggle");
          await app.waitFor("id:git-file-0", { timeout: 15000 });
        });
        for (let i = 0; i < 5; i++) {
          await measure("gitDiff", async () => {
            await app.press("id:git-file-0");
            await app.waitFor("id:git-patch", { timeout: 30000 });
          });
          await app.press("id:git-back");
          await app.waitFor("id:git-file-0");
        }
        await app.press("id:git-close");
        await app.waitUntil(() => app.count("id:git-inspector") === 0);
      }
      for (const [i, key] of ["ctrl+shift+d", "ctrl+shift+e", "ctrl+alt+left", "ctrl+shift+e"].entries()) {
        await app.keyboard.press(key);
        await app.waitUntil(() => app.count(term) === [2, 3, 3, 4][i], { timeout: 8000 });
      }
      await app.wait(450);
      for (let i = 0; i < 8; i++) await measure("idlePalette", palette);
      for (let i = 0; i < 4; i++) {
        const pane = term + " >> nth=" + i;
        await app.press("id:pane-title >> nth=" + i);
        await send('python3 "$OMG_BENCH_ROOT/fixture.py" ' + i, pane);
      }
      await app.wait(500);
      const output = Date.now();
      mark("outputStart");
      for (let i = 0; i < 12; i++) {
        await measure("outputPalette", palette);
        await app.wait(170);
      }
      await app.wait(Math.max(500, 22000 - (Date.now() - output)));
      mark("outputEnd");
      await app.press("id:tab-0");
      await title("tab-0");
      await app.wait(700);
      mark("settled");
    } finally {
      app.dispose();
    }
  }, 180000);
}
