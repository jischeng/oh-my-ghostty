// Empirical headless NSH/TSX lifecycle tests for OMG 1.0 Remote Runtime:
// - Real OpenSSH + omgd sessions against isolated `omg-ssh-test` container
// - Multiple independent remote tabs, remote split inheriting host & cwd (with spaces),
//   mixed local + remote panes, tab/pane switching, pane/tab close, window reopen reattach,
//   and client disconnect/reconnect to a still-running server
// - Daemon disconnect & restart recovery UI/state behavior
// - Characterization + OMG_ASSERT_FIXED=1 regression tests for reproduced shared-code bugs
//
// Run (from /home/chengjisheng/omg-dev/worktrees/remote-reliability):
//   omg-dev test-headless tests/remote-reliability-lifecycle.test.tsx
//   omg-dev exec bash -lc 'c=$(mktemp -d); h=$(mktemp -d); OMG_ASSERT_FIXED=1 XDG_CONFIG_HOME="$c" NEX_HOME="$h" NEX_NO_DAEMON=1 nsh test tests/remote-reliability-lifecycle.test.tsx; s=$?; rm -rf "$c" "$h"; exit $s'

import { describe, expect, open, test } from "nsh/test";
import { resolveTarget, executeTarget, type PaneTarget } from "../src/nex/target";
import { localDirectory, sshTarget, type PaneInfo } from "../src/nex/types";
import { paneTitleParts, paneTitle } from "../src/workspace/titles";
import { gitModel, type GitSource, type GitState } from "../src/extensions/git/model";
import { requestClosePane } from "../src/state/closing";
import { setSetting } from "../src/state/settings";
import { confirmClose } from "../src/state/ui";
import {
  SSH_TEST_HOST,
  connectRemoteTab,
  encodeUtf8,
  exitRemoteTabsCleanly,
  headlessSettings,
  makeLocalPane,
  makeServerInfo,
  makeSshPane,
  makeStatus,
  readAssertFixed,
  runPaletteCommand,
  uniqueTag,
  waitForPaneHeaderContaining,
} from "./remote-reliability-helpers";

describe("Remote Runtime Lifecycle (Real omg-ssh-test + omgd)", () => {
  test(
    "multi-tab remote sessions, inherited split with spaces, mixed local/remote panes, switch, close, window reopen, and client disconnect/reconnect to running server",
    async () => {
      const tag = uniqueTag("life");
      const remoteDirBase = `/tmp/omg-ts-${tag}`;
      const remoteDirWithSpace = `${remoteDirBase}/dir with spaces`;
      const pid1File = `${remoteDirBase}/pid1`;
      const pid2File = `${remoteDirBase}/pid2`;

      const app = await open("../App.tsx", {
        platform: "macos",
        width: 1440,
        height: 850,
        storage: headlessSettings(),
      });

      let activeApp: Awaited<ReturnType<typeof open>> | null = app;
      let tab1: string | null = null;
      let tab2: string | null = null;
      try {
        // 1. Initial local pane comes up; record existing tab count (embedded server is shared per file).
        await app.waitFor("id:pane-terminal", { timeout: 25_000 });
        await app.waitFor("id:tab-0", { timeout: 10_000 });
        let baseTabs = 0;
        while (app.shows(`id:tab-${baseTabs}`)) baseTabs++;
        tab1 = `id:tab-${baseTabs}`;
        tab2 = `id:tab-${baseTabs + 1}`;
        const tab3 = `id:tab-${baseTabs + 2}`;

        // 2. Establish Remote Tab 1 via Command Palette ("Connect via OMG SSH...").
        await connectRemoteTab(app, SSH_TEST_HOST);
        await app.waitFor(tab1, { timeout: 15_000 });
        await waitForPaneHeaderContaining(
          app,
          (headers) => headers.some((h) => h.includes(SSH_TEST_HOST) && h.includes("/home/omgtest")),
          25_000,
        );

        // Move Remote Tab 1 into a directory containing spaces and record its remote shell PID.
        await app.type(
          "id:pane-terminal",
          `mkdir -p '${remoteDirWithSpace}' && echo $$ > '${pid1File}' && cd '${remoteDirWithSpace}'`,
        );
        await app.keyboard.press("enter");
        await waitForPaneHeaderContaining(
          app,
          (headers) => headers.some((h) => h.includes(SSH_TEST_HOST) && h.includes("dir with spaces")),
          15_000,
        );

        // 3. Open an independent Remote Tab 2 to the same host, staying in a different directory.
        await connectRemoteTab(app, SSH_TEST_HOST);
        await app.waitFor(tab2, { timeout: 15_000 });
        await waitForPaneHeaderContaining(
          app,
          (headers) => headers.some((h) => h.includes(SSH_TEST_HOST) && h.includes("/home/omgtest")),
          25_000,
        );
        await app.type("id:pane-terminal", "cd /home/omgtest/repos/demo-repo");
        await app.keyboard.press("enter");
        await waitForPaneHeaderContaining(
          app,
          (headers) => headers.some((h) => h.includes(SSH_TEST_HOST) && h.includes("/repos/demo-repo")),
          15_000,
        );

        // 4. Switch back to Remote Tab 1 and verify independent cwd survived tab switch.
        await app.press(tab1);
        await waitForPaneHeaderContaining(
          app,
          (headers) => headers.some((h) => h.includes(SSH_TEST_HOST) && h.includes("dir with spaces")),
          10_000,
        );

        // 5. Remote split (Cmd+D) inherits BOTH host and confirmed remote cwd (including spaces).
        await app.keyboard.press("cmd+d");
        await waitForPaneHeaderContaining(
          app,
          (headers) =>
            headers.filter((h) => h.includes(SSH_TEST_HOST) && h.includes("dir with spaces")).length === 2,
          25_000,
        );
        // Confirm the split pane is a separate remote shell (distinct PID) and navigate to a marker dir.
        await app.press("id:pane-header >> nth=1");
        await app.wait(300);
        await app.type(
          "id:pane-terminal >> nth=1",
          `echo $$ > '${pid2File}' && [ "$(cat '${pid1File}')" != "$(cat '${pid2File}')" ] && mkdir -p '${remoteDirBase}/vp' && cd '${remoteDirBase}/vp'`,
        );
        await app.keyboard.press("enter");
        await waitForPaneHeaderContaining(
          app,
          (headers) =>
            headers.some((h) => h.includes(SSH_TEST_HOST) && h.includes(`${remoteDirBase}/vp`)) &&
            headers.some((h) => h.includes(SSH_TEST_HOST) && h.includes("dir with spaces")),
          15_000,
        );

        // 6. Mixed local + remote panes in the same tab via "Split with Local Shell".
        await runPaletteCommand(app, "split with local", "pane.splitLocal");
        await app.waitUntil(() => app.count("id:pane-header") === 3, { timeout: 15_000 });
        const mixedHeaders = app.texts("id:pane-header");
        expect(mixedHeaders.filter((h) => h.includes(SSH_TEST_HOST)).length).toBe(2);
        expect(mixedHeaders.filter((h) => h.includes(remoteDirBase)).length).toBe(2);

        // 7. Plain New Tab from a remote/mixed tab creates a LOCAL tab (never inherits remote cwd).
        await app.press("id:toolbar-new-tab");
        await app.waitFor(tab3, { timeout: 10_000 });
        expect(app.texts("id:pane-header").some((h) => h.includes(SSH_TEST_HOST))).toBe(false);
        expect(app.texts("id:pane-header").some((h) => h.includes(remoteDirBase))).toBe(false);

        // Close the extra local tab and verify it disappears.
        await app.keyboard.press("cmd+alt+w");
        await app.waitUntil(() => !app.shows(tab3), { timeout: 10_000 });

        // 8. Return to Remote Tab 1, close the local split pane, verify both remote panes stay intact.
        await app.press(tab1);
        await app.waitUntil(() => app.count("id:pane-header") === 3, { timeout: 10_000 });
        // Focus is on the local split (last created); closing it leaves the 2 remote panes.
        await app.keyboard.press("cmd+w");
        await app.waitUntil(() => app.count("id:pane-header") === 2, { timeout: 10_000 });
        const afterCloseHeaders = app.texts("id:pane-header");
        expect(afterCloseHeaders.filter((h) => h.includes(SSH_TEST_HOST)).length).toBe(2);
        expect(afterCloseHeaders.some((h) => h.includes(`${remoteDirBase}/vp`))).toBe(true);
        expect(afterCloseHeaders.some((h) => h.includes("dir with spaces"))).toBe(true);

        // 9. Window close & reopen reattaches cleanly to live remote tabs without losing them.
        const main = app.window("main");
        await main.pressClose();
        expect(main.state()).toBe(null);
        await app.reopen();
        expect(main.state()?.focused).toBe(true);
        await app.waitFor("id:pane-terminal", { timeout: 10_000 });
        await waitForPaneHeaderContaining(
          app,
          (headers) =>
            headers.some((h) => h.includes(SSH_TEST_HOST) && h.includes(`${remoteDirBase}/vp`)) &&
            headers.some((h) => h.includes(SSH_TEST_HOST) && h.includes("dir with spaces")),
          15_000,
        );

        // 10. Full client disconnect & reconnect to the still-running server:
        //     dispose client #1, open brand-new client #2 against the running server,
        //     and verify both remote tabs + split panes reattach with live remote shells!
        app.dispose();
        activeApp = null;
        const app2 = await open("../App.tsx", {
          platform: "macos",
          width: 1440,
          height: 850,
          storage: headlessSettings(),
        });
        activeApp = app2;
        await app2.waitFor(tab2, { timeout: 20_000 });
        await waitForPaneHeaderContaining(
          app2,
          (headers) =>
            headers.some((h) => h.includes(SSH_TEST_HOST) && h.includes(`${remoteDirBase}/vp`)) &&
            headers.some((h) => h.includes(SSH_TEST_HOST) && h.includes("dir with spaces")),
          15_000,
        );

        // Switch to Remote Tab 2 after client reconnect and verify it also survived intact.
        await app2.press(tab2);
        await waitForPaneHeaderContaining(
          app2,
          (headers) => headers.some((h) => h.includes(SSH_TEST_HOST) && h.includes("/repos/demo-repo")),
          10_000,
        );

        // Clean up temporary directory on remote host and exit ALL remote shells with `exit 0`
        // (never CloseTab/ClosePane) so remote `omgd host` terminates every bash session cleanly
        // and does not hit its 64-session quota under BUG-RR-01.
        await app2.type("id:pane-terminal", `rm -rf '${remoteDirBase}' && exit 0`);
        await app2.keyboard.press("enter");
        await app2.waitUntil(() => !app2.shows(tab2!), { timeout: 15_000 });

        await app2.press(tab1);
        await app2.waitUntil(() => app2.count("id:pane-header") === 2, { timeout: 10_000 });
        await app2.press("id:pane-header >> nth=1");
        await app2.wait(200);
        await app2.type("id:pane-terminal >> nth=1", "exit 0");
        await app2.keyboard.press("enter");
        await app2.waitUntil(() => app2.count("id:pane-header") === 1, { timeout: 15_000 });

        await app2.press("id:pane-header");
        await app2.wait(200);
        await app2.type("id:pane-terminal", "exit 0");
        await app2.keyboard.press("enter");
        await app2.waitUntil(() => !app2.shows(tab1!), { timeout: 15_000 });
      } finally {
        if (activeApp) {
          const created = [tab1, tab2].filter((t): t is string => t !== null);
          if (created.length > 0) {
            await exitRemoteTabsCleanly(activeApp, created, SSH_TEST_HOST, remoteDirBase);
          }
          activeApp.dispose();
        }
      }
    },
    120_000,
  );

  test(
    "Linux Command Palette enables 'Connect via OMG SSH...' (regression for RR-P1-11 / TS-BUG-1)",
    async () => {
      // Fixed on nex/main Protocol 10 (src/state/commands.ts:141):
      // tab.omgSSH is enabled for both macOS and Linux whenever a session exists.
      const app = await open("../App.tsx", {
        platform: "linux",
        width: 1100,
        height: 700,
        storage: headlessSettings(),
      });
      try {
        await app.waitFor("id:pane-terminal", { timeout: 20_000 });
        await app.keyboard.press("ctrl+shift+p");
        await app.waitFor("id:palette-input", { timeout: 8_000 });
        await app.type("id:palette-input", "omg ssh");
        await app.wait(150);
        const visibleCount = app.count("id:palette-row-tab.omgSSH");
        expect(visibleCount).toBe(1);
      } finally {
        app.dispose();
      }
    },
    40_000,
  );

  test(
    "[TS-BUG-4] unreachable SSH host never falls back to local shell, refuses remote split, and loops in Reconnecting without error/Attention escalation",
    async () => {
      // Empirical finding: Connecting to an unresolvable host (`nonexistent-omg-host-audit.invalid`)
      // never falls back to a local shell and properly blocks inherited remote Split + Git Inspector,
      // but omgd loops in `Reconnecting` rather than escalating permanent DNS failure to `Attention`
      // or an error toast. (Also see TS-BUG-5: when omgd does exit non-zero, store.rs drains Event+Model
      // before notify.ts runs, dropping the "SSH connection ended" toast.)
      const ASSERT_FIXED = await readAssertFixed();
      const app = await open("../App.tsx", {
        platform: "macos",
        width: 1200,
        height: 720,
        storage: headlessSettings(),
      });
      let createdTab: string | null = null;
      try {
        await app.waitFor("id:pane-terminal", { timeout: 20_000 });
        await app.waitFor("id:tab-0", { timeout: 10_000 });
        let before = 0;
        while (app.shows(`id:tab-${before}`)) before++;
        createdTab = `id:tab-${before}`;

        await connectRemoteTab(app, "nonexistent-omg-host-audit.invalid");
        await app.waitFor(createdTab, { timeout: 10_000 });
        await waitForPaneHeaderContaining(
          app,
          (headers) =>
            headers.some((h) => h.includes("nonexistent-omg-host-audit.invalid")) &&
            headers.some((h) => h.includes("Reconnecting") || h.includes("Authentication required")),
          20_000,
        );

        // Invariant 1: Never falls back to local shell.
        const headers = app.texts("id:pane-header");
        expect(headers.some((h) => h.includes("nonexistent-omg-host-audit.invalid"))).toBe(true);

        // Invariant 2: Inherited split (Cmd+D) on an unready SSH pane is refused (never falls back to local).
        await app.keyboard.press("cmd+d");
        await app.waitFor("text:OMG couldn't do that", { timeout: 8_000 });
        expect(app.count("id:pane-header")).toBe(1);

        // Wait briefly to check whether permanent DNS failure ever escalates out of Reconnecting.
        await app.wait(2500);
        const settledHeaders = app.texts("id:pane-header").join(" ");
        const escalated =
          !app.shows(createdTab) ||
          settledHeaders.includes("Authentication required") ||
          settledHeaders.includes("Attention") ||
          settledHeaders.includes("Disconnected");

        if (ASSERT_FIXED) {
          expect(escalated).toBe(true);
        } else {
          // Characterization: remains stuck in Reconnecting loop on NXDOMAIN host.
          expect(settledHeaders).toContain("Reconnecting");
        }
      } finally {
        if (createdTab && app.shows(createdTab)) {
          await app.press(createdTab);
          await app.keyboard.press("cmd+alt+w");
          await app.waitUntil(() => !app.shows(createdTab!), { timeout: 10_000 }).catch(() => {});
        }
        app.dispose();
      }
    },
    60_000,
  );

  test(
    "[TS-BUG-9] close confirmation dialog for SSH pane displays local viewer program/untrusted title instead of trusted SSH host identity",
    async () => {
      // Root cause: src/state/closing.ts:34-37 uses `p?.name || p?.title || p?.program` instead of
      // `paneTitle(p)`, so closing a managed SSH pane names `"omgd"` (or untrusted remote OSC title)
      // rather than the trusted SSH host identity (`omg-ssh-test`).
      const ASSERT_FIXED = await readAssertFixed();
      const app = await open("../App.tsx", {
        platform: "macos",
        width: 1200,
        height: 720,
        storage: headlessSettings({ closeConfirm: "always" }),
      });
      let createdTab: string | null = null;
      try {
        await app.waitFor("id:pane-terminal", { timeout: 20_000 });
        await app.waitFor("id:tab-0", { timeout: 10_000 });
        let before = 0;
        while (app.shows(`id:tab-${before}`)) before++;
        createdTab = `id:tab-${before}`;

        await connectRemoteTab(app, SSH_TEST_HOST);
        await app.waitFor(createdTab, { timeout: 15_000 });
        await waitForPaneHeaderContaining(
          app,
          (headers) => headers.some((h) => h.includes(SSH_TEST_HOST) && h.includes("/home/omgtest")),
          25_000,
        );

        await app.keyboard.press("cmd+w");
        await app.waitFor("id:confirm-close", { timeout: 8_000 });
        const dialogText = app.texts("id:confirm-close").join(" ");

        // Cancel the close dialog (avoiding ClosePane / BUG-RR-01 72h remote session retention)
        // and cleanly exit the remote shell with `exit 0` BEFORE asserting (so OMG_ASSERT_FIXED=1
        // failures also leave 0 leaked remote shells on omg-ssh-target).
        await app.press("id:confirm-keep");
        await app.waitFor("id:confirm-close", { state: "gone", timeout: 5_000 });
        await app.press("id:pane-header");
        await app.wait(200);
        await app.type("id:pane-terminal", "exit 0");
        await app.keyboard.press("enter");
        await app.waitUntil(() => !app.shows(createdTab!), { timeout: 15_000 });

        if (ASSERT_FIXED) {
          expect(dialogText).toContain(SSH_TEST_HOST);
        } else {
          // Characterization: dialog names the local viewer (`omgd`) or remote OSC title, not the trusted SSH host.
          expect(dialogText.includes(SSH_TEST_HOST)).toBe(false);
        }
      } finally {
        if (createdTab) {
          await exitRemoteTabsCleanly(app, [createdTab], SSH_TEST_HOST);
        }
        app.dispose();
      }
    },
    60_000,
  );
});

describe("Client Disconnect/Reconnect & Daemon Restart Recovery (State & Contracts)", () => {
  test("client disconnect and reconnect to same running daemon invalidates pre-disconnect PaneTarget and bumps serverGeneration", async () => {
    const remote = makeSshPane(SSH_TEST_HOST, "sess-uuid-1", {
      id: 4,
      cwd: "/home/omgtest/repos/demo-repo",
      context: {
        location: { Ssh: { host: SSH_TEST_HOST, session: "sess-uuid-1" } },
        state: "Ready",
        generation: "ssh-gen-1",
      },
    });
    const connected1 = makeStatus({ state: "connected", generation: 1 });
    const disconnected = makeStatus({
      state: "disconnected",
      generation: 1,
      message: "The server closed the connection.",
    });
    const reconnected2 = makeStatus({ state: "connected", generation: 2 });

    // Before disconnect: valid target at serverGeneration 1.
    const t1 = resolveTarget(null, remote, connected1);
    expect(t1).not.toBeNull();
    expect(t1!.serverGeneration).toBe(1);

    // Client disconnects from running daemon: target immediately becomes null.
    let activeTarget: PaneTarget | null = t1;
    let resolveInFlight!: (v: unknown) => void;
    const inFlight = executeTarget(
      t1!,
      ["git", "status"],
      5000,
      () => activeTarget,
      () => new Promise((r) => { resolveInFlight = r; }),
    );
    activeTarget = resolveTarget(activeTarget, remote, disconnected);
    expect(activeTarget).toBeNull();

    // Client reconnects to the SAME daemon (same pane/session/cwd/context.generation,
    // but serverGeneration bumped 1 -> 2).
    const t2 = resolveTarget(t1, remote, reconnected2);
    expect(t2).not.toBeNull();
    expect(t2).not.toBe(t1);
    expect(t2!.serverGeneration).toBe(2);
    activeTarget = t2;

    // Late response from pre-disconnect request must be dropped even after reconnecting!
    resolveInFlight({ Executed: { code: 0, stdout: encodeUtf8("stale"), stderr: [] } });
    expect(await inFlight).toBeNull();
  });

  test("[TS-BUG-2] paneTitleParts/paneTitle ignore server disconnected status while store.rs retains stale Ready model", async () => {
    // Root cause:
    // 1. ext/nex-native/src/store.rs:416-430 sets status.state="disconnected" on ClientEvent::Closed
    //    without clearing or marking stale `self.model`.
    // 2. src/workspace/titles.ts:52-68 (`sshTitle`, `paneTitleParts`, `paneTitle`) only reads
    //    `p.context.state` and never checks `status().state`, and neither Panes.tsx nor Toolbar.tsx
    //    renders any server-disconnected state, leaving a false-connected "host · /remote/cwd" header.
    const ASSERT_FIXED = await readAssertFixed();
    const remotePane: PaneInfo = makeSshPane(SSH_TEST_HOST, "sess-uuid-disconnect", {
      id: 2,
      cwd: "/home/omgtest/repos/demo-repo",
    });
    const disconnectedStatus = makeStatus({
      state: "disconnected",
      message: "The server closed the connection.",
      generation: 1,
    });

    // Target resolution DOES fail closed when server is disconnected.
    expect(resolveTarget(null, remotePane, disconnectedStatus)).toBeNull();

    // Title formatting (used directly by PaneCard & Toolbar) has no server-status parameter
    // and continues presenting the stale Ready cwd as if connected.
    const parts = paneTitleParts(remotePane);
    const full = paneTitle(remotePane);
    if (ASSERT_FIXED) {
      expect(parts.detail).not.toBe("/home/omgtest/repos/demo-repo");
    } else {
      expect(parts).toEqual({
        main: SSH_TEST_HOST,
        detail: "/home/omgtest/repos/demo-repo",
      });
      expect(full).toBe(`${SSH_TEST_HOST} · /home/omgtest/repos/demo-repo`);
    }
  });

  test("daemon restart recovery clears stale remote Git state and transitions cleanly to fresh server generation", async () => {
    // Models actual nexd restart: Daemon #1 (pid 4001, gen 1) held remote pane 4 + local pane 1;
    // Daemon #2 (pid 4002, gen 2) starts fresh with only local pane 1 (remote omgd survives on host
    // but is not auto-reattached by nexd across daemon restart).
    const remotePane = makeSshPane(SSH_TEST_HOST, "sess-uuid-before-restart", {
      id: 4,
      cwd: "/home/omgtest/repos/demo-repo",
    });
    const freshLocalPane = makeLocalPane({ id: 1, cwd: "/home/chengjisheng" });

    const st1 = makeStatus({ generation: 1, server: makeServerInfo({ pid: 4001 }) });
    const stDown = makeStatus({ state: "disconnected", generation: 1, server: makeServerInfo({ pid: 4001 }) });
    const st2 = makeStatus({ generation: 2, server: makeServerInfo({ pid: 4002 }) });

    const targetBefore = resolveTarget(null, remotePane, st1)!;
    expect(targetBefore.location).not.toBe("Local");
    expect(targetBefore.serverGeneration).toBe(1);
    expect(localDirectory(remotePane)).toBeNull();
    expect(sshTarget(remotePane)?.session).toBe("sess-uuid-before-restart");

    // Daemon #1 dies -> target is null and gitModel closes cleanly.
    const states: GitState[] = [];
    const oid = "a".repeat(40);
    const remoteSource: GitSource = {
      host: SSH_TEST_HOST,
      remote: true,
      cwd: remotePane.cwd,
      run: async (argv) => ({
        code: 0,
        stdout: encodeUtf8(
          argv.includes("rev-parse")
            ? `${remotePane.cwd}\n`
            : `# branch.oid ${oid}\0# branch.head remote-main\0? note.txt\0`,
        ),
        stderr: [],
      }),
    };
    const gm1 = gitModel(remoteSource, (s) => states.push(s));
    await gm1.refresh();
    expect(states.at(-1)?.repo?.branch).toBe("remote-main");

    expect(resolveTarget(targetBefore, remotePane, stDown)).toBeNull();
    gm1.close();

    // Daemon #2 starts fresh: only local pane 1 exists, serverGeneration is 2.
    const targetAfter = resolveTarget(targetBefore, freshLocalPane, st2)!;
    expect(targetAfter.location).toBe("Local");
    expect(targetAfter.pane).toBe(1);
    expect(targetAfter.serverGeneration).toBe(2);
    expect(targetAfter).not.toBe(targetBefore);
  });

  test("[TS-BUG-3] requestClosePane binds raw numeric pane ID with no serverGeneration/contextGeneration guard", async () => {
    // Root cause: src/state/closing.ts:39-43 (`requestClosePane`) binds `() => A.closePane(pane)`
    // with no serverGeneration or pane contextGeneration check, and confirmClose is never
    // invalidated on server disconnect/restart. If Daemon #1 restarts as Daemon #2 (reusing pane ID 1),
    // confirming the still-open dialog closes Daemon #2's brand-new pane 1.
    const ASSERT_FIXED = await readAssertFixed();
    setSetting("closeConfirm", "always");
    confirmClose.set(null);

    try {
      requestClosePane(1);
      const pending = confirmClose();
      expect(pending).not.toBeNull();
      const hasGenerationGuard =
        pending !== null &&
        ("serverGeneration" in pending || "generation" in pending || "paneGeneration" in pending);

      if (ASSERT_FIXED) {
        expect(hasGenerationGuard).toBe(true);
      } else {
        // Characterization: confirmClose holds only { title, body, confirm, run } with raw numeric pane ID.
        expect(hasGenerationGuard).toBe(false);
        expect(pending?.confirm).toBe("Close Pane");
      }
    } finally {
      confirmClose.set(null);
    }
  });
});
