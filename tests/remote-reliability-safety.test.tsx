// Empirical headless NSH/TSX safety, isolation, race & protocol 9/10 compatibility tests
// for OMG 1.0 Remote Runtime:
// - Input safety during disconnect & zero stale replay after reconnect
// - Closed target pane safety (pending/in-flight input, exec, and reconnect callbacks never misdeliver)
// - Switching pane/tab and closing window during real Reconnecting state + RetrySsh
// - Identical local & remote paths (real omg-ssh-test + local Git Inspector + splits + Quick Input)
// - Zero fallback from remote failure to local execution
// - generation, serverGeneration, and SSH session ID transitions
// - Late / out-of-order async responses (Git Inspector, directory completion, Quick Input)
// - Protocol 10 (`nex/main`) & Protocol 9/8 legacy compatibility audit
//
// Run (from /home/chengjisheng/omg-dev/worktrees/remote-reliability):
//   omg-dev test-headless tests/remote-reliability-safety.test.tsx
//   omg-dev exec bash -lc 'c=$(mktemp -d); h=$(mktemp -d); OMG_ASSERT_FIXED=1 XDG_CONFIG_HOME="$c" NEX_HOME="$h" NEX_NO_DAEMON=1 nsh test tests/remote-reliability-safety.test.tsx; s=$?; rm -rf "$c" "$h"; exit $s'

import { cloudSshTest } from "./cloud-ssh";
import { describe, expect, open, test } from "nsh/test";
import { executeTarget, resolveTarget, type PaneTarget } from "../src/nex/target";
import { share } from "../src/nex/share";
import {
  localDirectory,
  sshTarget,
  type ConnectionState,
  type Model,
  type PaneInfo,
} from "../src/nex/types";
import { parseChoices } from "../src/nex/directories";
import { paneTitleParts, tabPaneTitleParts } from "../src/workspace/titles";
import { identifyProgram } from "../src/ui/program-icon";
import { gitModel, type GitSource, type GitState } from "../src/extensions/git/model";
import { createQuickInputController } from "../src/extensions/quick-input/controller";
import {
  createMockPane,
  createMockQuickInputHost,
  createNexQuickInputHost,
} from "../src/extensions/quick-input/hostAdapter";
import {
  resolveHistoryLocation,
  sameHistoryLocation,
} from "../src/extensions/quick-input/safety";
import {
  QuotaTransportError,
  createRemoteRuntimeHostAdapter,
  targetFromRemoteRuntime,
} from "../src/extensions/agent-quota/host";
import {
  SSH_TEST_HOST,
  connectRemoteTab,
  createDeferred,
  encodeUtf8,
  exitRemoteTabsCleanly,
  headlessSettings,
  makeLocalPane,
  makeModel,
  makeServerInfo,
  makeSession,
  makeSshPane,
  makeStatus,
  makeTab,
  runPaletteCommand,
  uniqueTag,
  waitForPaneHeaderContaining,
  withContextState,
  type Protocol10PaneInfo,
  type Protocol10SessionInfo,
} from "./remote-reliability-helpers";

describe("Input Safety During Disconnect, Reconnect & Target Close", () => {
  test("input during every non-Ready SSH state is rejected and never replayed after reconnect", async () => {
    const sshLoc = { Ssh: { host: SSH_TEST_HOST, session: "pty-safety-1" } } as const;
    const host = createMockQuickInputHost({
      initialPanes: [
        createMockPane({
          paneId: 10,
          tabId: 1,
          location: sshLoc,
          cwd: "/home/omgtest",
          contextGeneration: "ssh-gen-1",
          serverGeneration: 1,
          agentSession: { agentId: "codex", agentEpoch: 1, phase: "working", updatedAt: 100 },
        }),
      ],
      focusedPaneId: 10,
    });
    const ctrl = createQuickInputController(host, { autoDeliverySettleMs: 50 });
    await ctrl.enable();
    ctrl.open();

    // Enqueue one item while Ready, then hold a second draft for offline attempts.
    ctrl.setDraftText("queued-before-cut");
    const queued = ctrl.enqueue()!;
    expect(queued.boundContextGeneration).toBe("ssh-gen-1");
    ctrl.open();
    ctrl.setDraftText("typed-while-offline");

    const nonReady: ConnectionState[] = [
      "Connecting",
      "Reconnecting",
      "Attention",
      "SessionGone",
      "Disconnected",
      "Unknown",
    ];
    for (const state of nonReady) {
      host.updatePane(10, { connectionState: state, cwd: "" });
      expect(ctrl.guardState().canSendManual).toBe(false);
      expect(ctrl.guardState().canEnqueue).toBe(false);
      expect(ctrl.guardState().canAutoDeliver).toBe(false);

      const res = await ctrl.sendNow();
      expect(res.ok).toBe(false);
      expect(ctrl.enqueue()).toBeNull();
      const qRes = await ctrl.sendQueuedItemNow(queued.id);
      expect(qRes.ok).toBe(false);
    }

    // Reconnect with a new attachment generation (same SSH session UUID).
    host.updatePane(10, {
      connectionState: "Ready",
      cwd: "/home/omgtest",
      contextGeneration: "ssh-gen-2",
    });

    // Advance timers & emit an agent completion -> ZERO stale offline replay and
    // queued pre-disconnect item remains blocked by generation-mismatch until confirmed.
    host.emitAgentEvent({
      eventId: "after-reconnect-done",
      paneId: 10,
      agentId: "codex",
      agentEpoch: 1,
      turnId: "t-after",
      kind: "completed",
      timestamp: host.now!(),
    });
    host.advanceTime(2000);
    await Promise.resolve();

    expect(host.deliveries.length).toBe(0);
    expect(ctrl.draftText()).toBe("typed-while-offline");
    expect(ctrl.activeQueue()[0]?.blockReason).toBe("generation-mismatch");
    expect(ctrl.activeQueue()[0]?.requiresConfirmation).toBe(true);

    ctrl.dispose();
  });

  test("closing target pane before/during delivery never misdelivers and uses atomic Protocol 10 SubmitPaneInput (regression for RR-P1-02 / TS-BUG-6)", async () => {
    const localPane = makeLocalPane({ id: 1, cwd: "/tmp/local-safe" });
    const remotePane = makeSshPane(SSH_TEST_HOST, "pty-closing-2", { id: 2, cwd: "/home/omgtest" });
    const st = makeStatus({ generation: 1 });

    // 1. In-flight ExecPane on remote pane 2 resolves AFTER pane 2 closes and focus shifts to pane 1.
    const t2 = resolveTarget(null, remotePane, st)!;
    let active: PaneTarget | null = t2;
    const deferredExec = createDeferred<{ Executed: { code: number; stdout: number[]; stderr: number[] } }>();
    const pendingExec = executeTarget(t2, ["pwd"], 5000, () => active, () => deferredExec.promise);

    // Pane 2 closes -> focus shifts to local pane 1.
    active = resolveTarget(active, localPane, st);
    expect(active?.pane).toBe(1);
    deferredExec.resolve({ Executed: { code: 0, stdout: encodeUtf8("/home/omgtest\n"), stderr: [] } });
    expect(await pendingExec).toBeNull();

    // 2. Quick Input deliverText via Protocol 10 createNexQuickInputHost:
    //    No split client-side paste/setTimeout/Return path exists anymore; delivery goes through
    //    a single atomic `submit` (`Request::SubmitPaneInput`) checked against the live target.
    const submitted: Array<{ pane: number; generation: string; text: string }> = [];
    let currentModel: Model = makeModel(
      [makeSession(1, "s1", [makeTab(10, 2, [1, 2])])],
      [localPane, remotePane],
      1,
    );
    let currentStatus = makeStatus({ generation: 1 });
    let focusedId: number | null = 2;
    let currentTarget: PaneTarget | null = resolveTarget(null, remotePane, currentStatus);
    let submitResult: "sent" | "target-mismatch" | "password-input" = "sent";

    const nexHost = createNexQuickInputHost({
      getModel: () => currentModel,
      getStatus: () => currentStatus,
      getFocusedPaneId: () => focusedId,
      getTarget: () => currentTarget,
      subscribeStateChanges: () => () => {},
      subscribePaneEvents: () => () => {},
      restoreTerminalFocus: () => {},
      onFocusChange: () => {},
      acknowledgeAgentState: () => {},
      storage: {
        getItem: async () => null,
        setItem: async () => {},
        removeItem: async () => {},
      },
      submit: async (target, text) => {
        submitted.push({ pane: target.pane, generation: target.generation, text });
        return submitResult;
      },
    });

    const reqForPane2 = {
      paneId: 2,
      targetKey: `ssh:${SSH_TEST_HOST}:pty-closing-2`,
      location: { Ssh: { host: SSH_TEST_HOST, session: "pty-closing-2" } },
      serverGeneration: 1,
      contextGeneration: remotePane.context.generation,
    };

    // (a) Pane 2 closes and focus shifts to pane 1 before delivery -> refused without calling submit;
    //     zero bytes reach pane 1 or pane 2.
    currentModel = makeModel([makeSession(1, "s1", [makeTab(10, 1, [1])])], [localPane], 2);
    focusedId = 1;
    currentTarget = resolveTarget(null, localPane, currentStatus);
    const closedRes = await nexHost.deliverText(reqForPane2, "echo sensitive-remote-cmd", {
      source: "manual",
    });
    expect(closedRes.ok).toBe(false);
    if (!closedRes.ok) expect(closedRes.reason).toBe("no-pane");
    expect(submitted).toEqual([]);

    // (b) Pane 2 still appears focused locally when invoked, but server rejects mid-flight due to
    //     close/disconnect (`target-mismatch`) -> called once, never retried, never falls back to pane 1.
    currentModel = makeModel(
      [makeSession(1, "s1", [makeTab(10, 2, [1, 2])])],
      [localPane, remotePane],
      3,
    );
    focusedId = 2;
    currentTarget = resolveTarget(null, remotePane, currentStatus);
    submitResult = "target-mismatch";
    const raceRes = await nexHost.deliverText(reqForPane2, "echo race-cmd", {
      source: "manual",
    });
    expect(raceRes.ok).toBe(false);
    if (!raceRes.ok) expect(raceRes.reason).toBe("target-mismatch");
    expect(submitted).toEqual([{ pane: 2, generation: remotePane.context.generation, text: "echo race-cmd" }]);

    // (c) Protocol 9 server cannot authorize checked Quick Input submission -> blocked as readonly
    //     before submit is ever invoked.
    currentStatus = makeStatus({ generation: 1, server: makeServerInfo({ protocol: 9 }) });
    const p9Res = await nexHost.deliverText(reqForPane2, "echo p9-blocked", {
      source: "manual",
    });
    expect(p9Res.ok).toBe(false);
    if (!p9Res.ok) expect(p9Res.reason).toBe("pane-readonly");
    expect(submitted).toHaveLength(1);
  });

  cloudSshTest(
    "switching pane/tab, running Retry SSH, SplitLocal, and closing/reopening window during real Reconnecting state stays safe",
    async () => {
      const app = await open("../App.tsx", {
        platform: "macos",
        width: 1320,
        height: 760,
        storage: headlessSettings({ inspectorVisible: true }),
      });
      try {
        await app.waitFor("id:pane-terminal", { timeout: 25_000 });
        await app.waitFor("id:tab-0", { timeout: 10_000 });

        // Open a real SSH tab to an unresolvable host so omgd enters real Reconnecting state.
        await connectRemoteTab(app, "nonexistent-omg-host-audit.invalid");
        await app.waitFor("id:tab-1", { timeout: 10_000 });
        await waitForPaneHeaderContaining(
          app,
          (headers) => headers.some((h) => h.includes("nonexistent-omg-host-audit.invalid") && h.includes("Reconnecting")),
          20_000,
        );

        // Git Inspector refuses execution while Reconnecting (never falls back to local).
        await app.waitFor("text:Waiting for a verified host and working directory.", { timeout: 8_000 });

        // Typing into the reconnecting remote pane must not crash or misdeliver.
        await app.type("id:pane-terminal", "echo offline_discarded");
        await app.keyboard.press("enter");

        // Command Palette enables Retry SSH Connection in Reconnecting state and executes cleanly.
        await runPaletteCommand(app, "retry ssh", "pane.retrySSH");
        await app.wait(250);

        // Switching to local tab-0 during Reconnecting keeps local terminal + Git Inspector responsive.
        await app.press("id:tab-0");
        await app.waitUntil(
          () => !app.texts("id:pane-header").some((h) => h.includes("nonexistent-omg-host-audit.invalid")),
          { timeout: 8_000 },
        );

        // Switching back to Reconnecting tab-1 restores the Reconnecting header and blocks Git Inspector.
        await app.press("id:tab-1");
        await waitForPaneHeaderContaining(
          app,
          (headers) => headers.some((h) => h.includes("nonexistent-omg-host-audit.invalid") && h.includes("Reconnecting")),
          8_000,
        );
        await app.waitFor("text:Waiting for a verified host and working directory.", { timeout: 8_000 });

        // Explicit Split with Local Shell works even while SSH pane is Reconnecting.
        await runPaletteCommand(app, "split with local", "pane.splitLocal");
        await app.waitUntil(() => app.count("id:pane-header") === 2, { timeout: 10_000 });
        const mixedHeaders = app.texts("id:pane-header");
        expect(mixedHeaders.filter((h) => h.includes("nonexistent-omg-host-audit.invalid")).length).toBe(1);

        // Closing and reopening main window during Reconnecting stays clean and recovers the UI.
        const main = app.window("main");
        await main.pressClose();
        expect(main.state()).toBe(null);
        await app.reopen();
        expect(main.state()?.focused).toBe(true);
        await app.waitFor("id:pane-header", { timeout: 10_000 });
        await waitForPaneHeaderContaining(
          app,
          (headers) => headers.some((h) => h.includes("nonexistent-omg-host-audit.invalid")),
          10_000,
        );
      } finally {
        if (app.shows("id:tab-1")) {
          await app.press("id:tab-1");
          await app.keyboard.press("cmd+alt+w");
          await app.waitUntil(() => !app.shows("id:tab-1"), { timeout: 10_000 }).catch(() => {});
        }
        app.dispose();
      }
    },
    75_000,
  );
});

describe("Identical Local & Remote Paths Isolation (Real omg-ssh-test + Unit)", () => {
  cloudSshTest(
    "identical local and remote directory paths never confuse terminal, splits, or Git Inspector",
    async () => {
      const tag = uniqueTag("same");
      const sharedPath = `/tmp/omg-same-${tag}`;

      const app = await open("../App.tsx", {
        platform: "macos",
        width: 1440,
        height: 850,
        storage: headlessSettings(),
      });

      try {
        // 1. Initialize LOCAL repo at sharedPath on branch `local-identical`.
        await app.waitFor("id:pane-terminal", { timeout: 25_000 });
        await app.type(
          "id:pane-terminal",
          `mkdir -p '${sharedPath}' && cd '${sharedPath}' && git init -qb local-identical && printf 'LOCAL_IDENTICAL_LINE\\n' > local-only.txt`,
        );
        await app.keyboard.press("enter");
        await waitForPaneHeaderContaining(
          app,
          (headers) => headers.some((h) => h.includes(`omg-same-${tag}`)),
          15_000,
        );

        // 2. Open REMOTE tab on omg-ssh-test and initialize REMOTE repo at the EXACT SAME path!
        await connectRemoteTab(app, SSH_TEST_HOST);
        await app.waitFor("id:tab-1", { timeout: 15_000 });
        await waitForPaneHeaderContaining(
          app,
          (headers) => headers.some((h) => h.includes(SSH_TEST_HOST) && (h.includes("/home/omgtest") || h.includes("~"))),
          25_000,
        );
        await app.type(
          "id:pane-terminal",
          `mkdir -p '${sharedPath}' && cd '${sharedPath}' && git init -qb remote-identical && printf 'REMOTE_IDENTICAL_LINE\\n' > remote-only.txt`,
        );
        await app.keyboard.press("enter");
        await waitForPaneHeaderContaining(
          app,
          (headers) => headers.some((h) => h.includes(SSH_TEST_HOST) && h.includes(`omg-same-${tag}`)),
          15_000,
        );

        // 3. Open Git Inspector on REMOTE tab -> MUST show ONLY remote repo & diff.
        await app.press("id:git-toggle");
        await app.waitFor("text:remote-identical", { timeout: 12_000 });
        await app.waitFor("id:git-host", { timeout: 5_000 });
        expect(app.texts("id:git-host").join("")).toBe(SSH_TEST_HOST);
        await app.waitFor("text:remote-only.txt", { timeout: 5_000 });
        expect(app.count("text:local-identical")).toBe(0);
        expect(app.count("text:local-only.txt")).toBe(0);
        await app.press("id:git-file-0");
        await app.waitFor("text:+REMOTE_IDENTICAL_LINE", { timeout: 8_000 });
        expect(app.count("text:+LOCAL_IDENTICAL_LINE")).toBe(0);

        // 4. Switch to LOCAL tab at the EXACT SAME absolute path -> MUST clear remote diff and show ONLY local repo!
        await app.press("id:tab-0");
        await app.waitFor("text:local-identical", { timeout: 12_000 });
        expect(app.count("id:git-host")).toBe(0);
        expect(app.texts("id:git-target").join(" ")).not.toContain(SSH_TEST_HOST);
        await app.waitFor("text:local-only.txt", { timeout: 5_000 });
        expect(app.count("text:+REMOTE_IDENTICAL_LINE")).toBe(0);
        expect(app.count("text:remote-identical")).toBe(0);
        expect(app.count("text:remote-only.txt")).toBe(0);
        await app.press("id:git-file-0");
        await app.waitFor("text:+LOCAL_IDENTICAL_LINE", { timeout: 8_000 });

        // 5. Switch back to REMOTE tab, verify plain New Tab and Split with Local Shell NEVER inherit remote sharedPath!
        await app.press("id:tab-1");
        await app.waitFor("text:remote-identical", { timeout: 12_000 });
        await app.press("id:toolbar-new-tab");
        await app.waitFor("id:tab-2", { timeout: 10_000 });
        expect(app.texts("id:pane-header").some((h) => h.includes(`omg-same-${tag}`))).toBe(false);
        expect(app.texts("id:pane-header").some((h) => h.includes(SSH_TEST_HOST))).toBe(false);
        await app.keyboard.press("cmd+alt+w");
        await app.waitUntil(() => !app.shows("id:tab-2"), { timeout: 10_000 });

        await app.press("id:tab-1");
        await app.waitFor("text:remote-identical", { timeout: 10_000 });
        await runPaletteCommand(app, "split with local", "pane.splitLocal");
        await app.waitUntil(() => app.count("id:pane-header") === 2, { timeout: 10_000 });
        const splitHeaders = app.texts("id:pane-header");
        expect(splitHeaders.filter((h) => h.includes(SSH_TEST_HOST)).length).toBe(1);
        expect(splitHeaders.filter((h) => h.includes(`omg-same-${tag}`)).length).toBe(1);
        // Git Inspector switched to the newly focused local pane (not remote-identical).
        await app.waitUntil(() => app.count("text:remote-identical") === 0, { timeout: 8_000 });

        // Clean up temp dirs on both remote and local, and exit remote shell cleanly.
        await app.keyboard.press("cmd+w"); // close local split
        await app.waitUntil(() => app.count("id:pane-header") === 1, { timeout: 10_000 });
        await app.type("id:pane-terminal", `cd /tmp && rm -rf '${sharedPath}' && exit 0`);
        await app.keyboard.press("enter");
        await app.waitUntil(() => !app.shows("id:tab-1"), { timeout: 15_000 });

        await app.press("id:tab-0");
        await app.type("id:pane-terminal", `cd /tmp && rm -rf '${sharedPath}'`);
        await app.keyboard.press("enter");
        await app.wait(300);
      } finally {
        await exitRemoteTabsCleanly(app, ["id:tab-1"], SSH_TEST_HOST, sharedPath);
        app.dispose();
      }
    },
    120_000,
  );

  test("Quick Input directory history and PaneTarget identity strictly isolate identical local and remote paths", () => {
    const sharedCwd = "/tmp/omg-same-path-test";
    const localSnap = createMockPane({ paneId: 1, location: "Local", cwd: sharedCwd });
    const remoteSnap = createMockPane({
      paneId: 2,
      location: { Ssh: { host: SSH_TEST_HOST, session: "pty-same" } },
      cwd: sharedCwd,
    });
    const locHistory = resolveHistoryLocation(localSnap);
    const remHistory = resolveHistoryLocation(remoteSnap);
    expect(locHistory).toEqual({ kind: "local", cwd: sharedCwd });
    expect(remHistory).toEqual({ kind: "ssh", cwd: sharedCwd, remoteHostKey: SSH_TEST_HOST });
    expect(sameHistoryLocation(locHistory, remHistory)).toBe(false);

    // Disconnected SSH pane never produces a shareable history location.
    expect(resolveHistoryLocation({ ...remoteSnap, connectionState: "Reconnecting" })).toBeNull();
  });
});

describe("No Local Fallback, Generation/Session Transitions & Out-of-Order Async Isolation", () => {
  test("remote failure never falls back to local execution across ExecPane, Agent Quota, and Unknown panes", async () => {
    const remote = makeSshPane(SSH_TEST_HOST, "pty-no-fallback", { id: 5, cwd: "/home/omgtest" });
    const st = makeStatus({ generation: 1 });
    const target = resolveTarget(null, remote, st)!;

    // 1. executeTarget propagates transport error on active remote target and calls request exactly once.
    const calls: unknown[] = [];
    await expect(
      executeTarget(target, ["git", "status"], 5000, () => target, async (op) => {
        calls.push(op);
        throw new Error("SSH command transport failed");
      }),
    ).rejects.toThrow("SSH command transport failed");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({
      ExecPane: { pane: 5, generation: target.generation, argv: ["git", "status"], timeout_ms: 5000 },
    });

    // 2. Agent Quota RemoteRuntime adapter throws QuotaTransportError on disconnected SSH and never runs local probes.
    let localCommandCalls = 0;
    const quotaAdapter = createRemoteRuntimeHostAdapter({
      getFocusedTarget: () => null,
      getFocusedPane: () => ({
        id: 5,
        cwd: "",
        context: {
          location: { Ssh: { host: SSH_TEST_HOST, session: "pty-no-fallback" } },
          state: "Reconnecting",
          generation: "ssh-reconn",
        },
      }),
      runPaneCommand: async () => {
        localCommandCalls += 1;
        return { code: 0, stdout: [], stderr: [] };
      },
    });
    const activeQuotaPane = quotaAdapter.getActivePane!();
    expect(activeQuotaPane?.target.kind).toBe("remote");
    if (activeQuotaPane?.target.kind === "remote") {
      expect(activeQuotaPane.target.connectionState).toBe("connecting");
    }
    await expect(
      quotaAdapter.runCommand!(activeQuotaPane!.target, ["codex", "--version"]),
    ).rejects.toThrow(QuotaTransportError);
    expect(localCommandCalls).toBe(0);

    // targetFromRemoteRuntime for disconnected SSH NEVER yields { kind: "local" }.
    const fallbackTarget = targetFromRemoteRuntime(null, {
      paneId: 5,
      cwd: "/home/omgtest",
      context: {
        location: { Ssh: { host: SSH_TEST_HOST, session: "pty-no-fallback" } },
        state: "Disconnected",
        generation: "ssh-disc",
      },
    });
    expect(fallbackTarget?.kind).toBe("remote");
    if (fallbackTarget?.kind === "remote") {
      expect(fallbackTarget.connectionState).toBe("disconnected");
    }

    // 3. Unmanaged SSH ("Unknown") produces null target and never authorizes local execution.
    const unknownPane = makeLocalPane({
      id: 9,
      program: "ssh",
      title: "ssh prod",
      cwd: "/tmp/local",
      context: { location: "Unknown", state: "Unknown", generation: "" },
    });
    expect(resolveTarget(null, unknownPane, st)).toBeNull();
    expect(localDirectory(unknownPane)).toBeNull();
    expect(sshTarget(unknownPane)).toBeNull();
  });

  test("generation, serverGeneration, SSH session UUID transitions, and resolveTarget malformed context guards (regression for RR-P1-12 / TS-BUG-7)", async () => {
    const base = makeSshPane(SSH_TEST_HOST, "uuid-1", {
      id: 2,
      cwd: "/srv/app",
      context: {
        location: { Ssh: { host: SSH_TEST_HOST, session: "uuid-1" } },
        state: "Ready",
        generation: "gen-1",
      },
    });
    const st1 = makeStatus({ generation: 1 });
    const t1 = resolveTarget(null, base, st1)!;

    // Output/title noise preserves exact target identity (no unnecessary reloads).
    expect(resolveTarget(t1, { ...base, title: "vim", last_output_ms: 999 }, st1)).toBe(t1);

    // context.generation change -> new object.
    const tGen = resolveTarget(t1, withContextState(base, "Ready", "gen-2", "/srv/app"), st1)!;
    expect(tGen).not.toBe(t1);
    expect(tGen.generation).toBe("gen-2");

    // serverGeneration change -> new object even with identical pane fields.
    const tSrv = resolveTarget(t1, base, makeStatus({ generation: 2 }))!;
    expect(tSrv).not.toBe(t1);
    expect(tSrv.serverGeneration).toBe(2);

    // SSH session UUID change -> new object.
    const tSess = resolveTarget(
      t1,
      withContextState(base, "Ready", "gen-1", "/srv/app", { Ssh: { host: SSH_TEST_HOST, session: "uuid-2" } }),
      st1,
    )!;
    expect(tSess).not.toBe(t1);
    expect(tSess.location).toEqual({ Ssh: { host: SSH_TEST_HOST, session: "uuid-2" } });

    // Reconnect cycle Ready(gen-1) -> Reconnecting(gen-2) -> Ready(gen-3) invalidates t1.
    expect(resolveTarget(t1, withContextState(base, "Reconnecting", "gen-2", ""), st1)).toBeNull();
    const tReconn = resolveTarget(null, withContextState(base, "Ready", "gen-3", "/srv/app"), st1)!;
    expect(tReconn).not.toBe(t1);

    // Fixed on nex/main (src/nex/target.ts:29-32): malformed empty SSH location and missing context
    // both fail closed to null without throwing.
    const emptySshPane: PaneInfo = {
      ...base,
      context: {
        location: { Ssh: { host: "", session: "" } },
        state: "Ready",
        generation: "gen-empty-ssh",
      },
    };
    const emptySshTarget = resolveTarget(null, emptySshPane, st1);

    let missingContextThrew = false;
    let missingContextTarget: PaneTarget | null = null;
    try {
      const missingCtxPane = { ...base, context: undefined } as unknown as PaneInfo;
      missingContextTarget = resolveTarget(null, missingCtxPane, st1);
    } catch {
      missingContextThrew = true;
    }

    expect(emptySshTarget).toBeNull();
    expect(missingContextThrew).toBe(false);
    expect(missingContextTarget).toBeNull();
  });

  test("late and out-of-order async responses in Git Inspector and directory completion never pollute current UI", async () => {
    const oidA = "a".repeat(40);
    const oidB = "b".repeat(40);
    const slowRemoteStatus = createDeferred<{ code: number; stdout: number[]; stderr: number[] } | null>();
    const slowPatch1 = createDeferred<{ code: number; stdout: number[]; stderr: number[] } | null>();
    const fastPatch2 = createDeferred<{ code: number; stdout: number[]; stderr: number[] } | null>();

    // 1. Out-of-order Git repo switch: slow remote status resolves AFTER switching to local repo.
    const published: GitState[] = [];
    const remoteSource: GitSource = {
      host: SSH_TEST_HOST,
      remote: true,
      cwd: "/tmp/shared",
      run: async (argv) => {
        if (argv.includes("rev-parse")) return slowRemoteStatus.promise;
        return {
          code: 0,
          stdout: encodeUtf8(`# branch.oid ${oidA}\0# branch.head remote-stale\0? remote.txt\0`),
          stderr: [],
        };
      },
    };
    const localSource: GitSource = {
      host: "Local",
      remote: false,
      cwd: "/tmp/shared",
      run: async (argv) => {
        if (argv.includes("rev-parse")) return { code: 0, stdout: encodeUtf8("/tmp/shared\n"), stderr: [] };
        if (argv.includes("status")) {
          return {
            code: 0,
            stdout: encodeUtf8(`# branch.oid ${oidB}\0# branch.head local-fresh\0? a.ts\0? b.ts\0`),
            stderr: [],
          };
        }
        if (argv.includes("a.ts")) return slowPatch1.promise;
        if (argv.includes("b.ts")) return fastPatch2.promise;
        return { code: 0, stdout: [], stderr: [] };
      },
    };

    const mRemote = gitModel(remoteSource, (s) => published.push(s));
    const remoteRefreshPromise = mRemote.refresh();

    // User switches to local pane before remote status resolves -> old controller closed.
    mRemote.close();
    const mLocal = gitModel(localSource, (s) => published.push(s));
    await mLocal.refresh();
    expect(published.at(-1)?.repo?.branch).toBe("local-fresh");

    // Now the late remote response finally arrives -> MUST NOT overwrite local state!
    slowRemoteStatus.resolve({ code: 0, stdout: encodeUtf8("/tmp/shared\n"), stderr: [] });
    await remoteRefreshPromise;
    expect(published.at(-1)?.repo?.branch).toBe("local-fresh");

    // 2. Out-of-order file diff selection inside same repo: select a.ts (slow), back, select b.ts (fast),
    //    then resolve a.ts late -> MUST NOT replace b.ts diff!
    const changes = published.at(-1)!.repo!.changes;
    const p1 = mLocal.select(changes[0]!);
    mLocal.back();
    const p2 = mLocal.select(changes[1]!);
    fastPatch2.resolve({ code: 0, stdout: encodeUtf8("@@ -1 +1 @@\n+FROM_B\n"), stderr: [] });
    await p2;
    expect(published.at(-1)?.patch?.some((l) => l.text === "+FROM_B")).toBe(true);

    slowPatch1.resolve({ code: 0, stdout: encodeUtf8("@@ -1 +1 @@\n+STALE_FROM_A\n"), stderr: [] });
    await p1;
    expect(published.at(-1)?.patch?.some((l) => l.text === "+FROM_B")).toBe(true);
    expect(published.at(-1)?.patch?.some((l) => l.text === "+STALE_FROM_A")).toBe(false);
    mLocal.close();

    // 3. Out-of-order directory completion response for stale target is dropped cleanly.
    const paneA = makeSshPane(SSH_TEST_HOST, "pty-dir-a", { id: 11, cwd: "/srv/a" });
    const paneB = makeSshPane(SSH_TEST_HOST, "pty-dir-b", { id: 12, cwd: "/srv/b" });
    const st = makeStatus();
    const targetA = resolveTarget(null, paneA, st)!;
    const targetB = resolveTarget(targetA, paneB, st)!;
    let active: PaneTarget | null = targetA;
    const slowDir = createDeferred<{ Executed: { code: number; stdout: number[]; stderr: number[] } }>();
    const pendingDir = executeTarget(
      targetA,
      ["/bin/sh", "-c", "scan", "omg-list", "/srv/a"],
      5000,
      () => active,
      () => slowDir.promise,
    );
    active = targetB;
    slowDir.resolve({ Executed: { code: 0, stdout: encodeUtf8("/srv/a\0dchild\0"), stderr: [] } });
    expect(await pendingDir).toBeNull();
    // Valid parsed choices still sanitize control bytes.
    expect(parseChoices(encodeUtf8("/srv/b\0dgood\0fbad\nrm\0"))).toEqual({
      path: "/srv/b",
      entries: [{ name: "good", is_dir: true }],
    });
  });
});

describe("Protocol 10 (nex/main) & Legacy Protocol 8/9 Compatibility Audit", () => {
  test("Protocol 8 legacy panes degrade safely (unknown provenance never authorizes execution or local cwd inheritance)", () => {
    // Mirrors crates/nex-core/src/proto.rs legacy::new_pane for protocol 4..=8:
    // context is PaneContext::unknown() and remote cwds are cleared on the wire.
    const legacyPane = makeLocalPane({
      id: 1,
      cwd: "/tmp/legacy",
      password_input: null,
      foreground_pid: null,
      context: { location: "Unknown", state: "Unknown", generation: "" },
    });
    const legacyStatus = makeStatus({
      server: makeServerInfo({ protocol: 8 }),
      generation: 1,
    });

    expect(resolveTarget(null, legacyPane, legacyStatus)).toBeNull();
    expect(localDirectory(legacyPane)).toBeNull();
    expect(sshTarget(legacyPane)).toBeNull();
    expect((legacyStatus.server?.protocol ?? 0) < 9).toBe(true);
    expect((legacyStatus.server?.protocol ?? 0) >= 8).toBe(true);
  });

  test("Protocol 10 frontend modules preserve structural sharing and remote identity across extended PaneInfo/SessionInfo fields", () => {
    const p10Remote: Protocol10PaneInfo = {
      ...makeSshPane(SSH_TEST_HOST, "pty-p10-1", { id: 7, cwd: "/home/omgtest/repos/demo-repo" }),
      password_input: false,
      foreground_pid: null,
      program_status: { app: "codex", title: "Implementing tests" },
    };
    const p10Session: Protocol10SessionInfo = {
      ...makeSession(1, "lunar-basin", [makeTab(10, 7, [7])]),
      auto_name: true,
    };
    const p10Model1: Model = makeModel([p10Session], [p10Remote], 1);
    const p10Model2: Model = makeModel(
      [{ ...p10Session }],
      [{ ...p10Remote, context: { ...p10Remote.context, location: { Ssh: { host: SSH_TEST_HOST, session: "pty-p10-1" } } } }],
      1,
    );
    const p10Status = makeStatus({ server: makeServerInfo({ protocol: 10 }), generation: 1 });

    // Structural sharing retains object identity across identical Protocol 10 payloads.
    expect(share(p10Model1, p10Model2)).toBe(p10Model1);
    const target = resolveTarget(null, p10Remote, p10Status);
    expect(target).not.toBeNull();
    expect(target!.location).toEqual({ Ssh: { host: SSH_TEST_HOST, session: "pty-p10-1" } });
    expect(localDirectory(p10Remote)).toBeNull();
    expect(sshTarget(p10Remote)).toEqual({ host: SSH_TEST_HOST, session: "pty-p10-1" });
    expect(paneTitleParts(p10Remote)).toEqual({ main: `Implementing tests · ${SSH_TEST_HOST}`, detail: "~/repos/demo-repo" });
    expect(tabPaneTitleParts(p10Remote)).toEqual({ main: "Implementing tests", detail: "~/repos/demo-repo" });
    expect(identifyProgram(p10Remote)).toBe("codex");
  });

  test("Protocol 10 Quick Input hostAdapter fails CLOSED when context is missing, password_input is unknown, or server is legacy Protocol 9 (regression for RR-P1-01 / TS-BUG-8)", async () => {
    // Fixed on nex/main Protocol 10 (src/extensions/quick-input/hostAdapter.ts:365-384):
    // (a) Missing pane.context degrades to location="Unknown", connectionState="Unknown", privateInput=true.
    // (b) Unknown password_input (null/undefined) sets readonly=true & privateInput=true.
    // (c) Protocol 9 servers set readonly=true so unchecked Quick Input cannot send.
    const paneWithoutContext = {
      ...makeLocalPane({ id: 42, title: "ssh prod", cwd: "/srv/prod", program: "ssh", pid: 999, at_prompt: false }),
      password_input: null,
      foreground_pid: null,
      context: null,
    } as unknown as PaneInfo;
    const sshUnknownPassword = makeSshPane(SSH_TEST_HOST, "pty-pw-unknown", {
      id: 43,
      cwd: "/home/omgtest",
      password_input: null,
    });
    const sshSafe = makeSshPane(SSH_TEST_HOST, "pty-pw-safe", {
      id: 44,
      cwd: "/home/omgtest",
      password_input: false,
    });
    const model: Model = makeModel(
      [makeSession(1, "s1", [makeTab(10, 42, [42, 43, 44])])],
      [paneWithoutContext, sshUnknownPassword, sshSafe],
      1,
    );
    let currentStatus = makeStatus({ state: "connected", generation: 1, server: makeServerInfo({ protocol: 10 }) });
    let focused = 42;

    const host = createNexQuickInputHost({
      getModel: () => model,
      getStatus: () => currentStatus,
      getFocusedPaneId: () => focused,
      getTarget: () => null,
      subscribeStateChanges: () => () => {},
      subscribePaneEvents: () => () => {},
      restoreTerminalFocus: () => {},
      onFocusChange: () => {},
      acknowledgeAgentState: () => {},
      storage: {
        getItem: async () => null,
        setItem: async () => {},
        removeItem: async () => {},
      },
      submit: async () => "target-mismatch",
    });

    const missingCtxSnap = host.getFocusedPane()!;
    expect(missingCtxSnap.location).toBe("Unknown");
    expect(missingCtxSnap.connectionState).toBe("Unknown");
    expect(missingCtxSnap.privateInput).toBe(true);

    focused = 43;
    const unknownPwSnap = host.getFocusedPane()!;
    expect(unknownPwSnap.readonly).toBe(true);
    expect(unknownPwSnap.privateInput).toBe(true);

    focused = 44;
    const safeP10Snap = host.getFocusedPane()!;
    expect(safeP10Snap.readonly).toBe(false);
    expect(safeP10Snap.privateInput).toBe(false);
    expect(safeP10Snap.isPasswordInput).toBe(false);

    // Same Ready SSH pane on a legacy Protocol 9 server must fail closed as readonly.
    currentStatus = makeStatus({ state: "connected", generation: 1, server: makeServerInfo({ protocol: 9 }) });
    const legacyP9Snap = host.getFocusedPane()!;
    expect(legacyP9Snap.readonly).toBe(true);
  });
});
