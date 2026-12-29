// OMG 1.0 Remote Runtime GUI & UX Empirical Reliability Audit (Real Linux GTK4 + Xvfb).
//
// Default regression mode (passes cleanly on current nex/main):
//   omg-dev test-gui tests/remote-reliability-gui.test.tsx
//
// Bug-repro assertion mode (fails deterministically on unfixed UI/UX bugs on nex/main):
//   omg-dev exec env OMG_ASSERT_FIXED=1 ./scripts/cloud/omg-dev test-gui tests/remote-reliability-gui.test.tsx
//
// Full per-test TCP fault-proxy + curated screenshot capture mode:
//   Set OMG_SSH_CONFIG, OMG_GUI_PROXY_DIR (with proxy_mode, known_hosts.good, known_hosts.bad, known_hosts_dyn),
//   and optional OMG_GUI_SHOT_DIR before running `./scripts/cloud/omg-dev test-gui tests/remote-reliability-gui.test.tsx`.
//
// Also passes cleanly under `omg-dev test-headless tests/remote-reliability-gui.test.tsx` (for `omg-dev verify`).

import { expect, open, test } from "nsh/test";

const WINDOW_W = 1280;
const WINDOW_H = 760;

const BASE_SETTINGS = {
  "nex.settings.v1": JSON.stringify({
    onboarded: true,
    keymap: "default",
    sidebarVisible: false,
    colorScheme: "dark",
    darkTheme: "merino-dark",
    gitInspectorEnabled: true,
    revision: 9,
  }),
};

// Self-contained protocol-9 control helper written to a per-test temp dir for
// deterministic programmatic multi-host / error-alias tab creation (`omg-badkey`, `omg-badhost`).
const CTL_PY = `
import json, os, socket, struct, sys
from pathlib import Path

def varint(n):
    out = bytearray()
    while True:
        b = n & 0x7F
        n >>= 7
        if n: out.append(b | 0x80)
        else: out.append(b); return bytes(out)

def enc_str(s):
    b = s.encode("utf-8")
    return varint(len(b)) + b

def frame(p):
    return struct.pack("<I", len(p)) + p

def read_varint(buf, off):
    v = 0; shift = 0
    while True:
        b = buf[off]; off += 1
        v |= (b & 0x7F) << shift
        if not (b & 0x80): return v, off
        shift += 7

def recv_frame(sock):
    hdr = b""
    while len(hdr) < 4:
        c = sock.recv(4 - len(hdr))
        if not c: raise EOFError()
        hdr += c
    n = struct.unpack("<I", hdr)[0]
    buf = bytearray()
    while len(buf) < n:
        c = sock.recv(n - len(buf))
        if not c: raise EOFError()
        buf.extend(c)
    return bytes(buf)

ep = json.loads((Path(os.environ["NEX_HOME"]) / "server.json").read_text())
host, p = ep["address"].rsplit(":", 1)
cmd = sys.argv[1]
with socket.create_connection((host, int(p)), timeout=5) as s:
    s.settimeout(10)
    s.sendall(frame(varint(0) + varint(9) + enc_str(ep["token"]) + enc_str("gui-audit-ctl")))
    recv_frame(s)  # Welcome
    model_msg = recv_frame(s)  # Model (variant 3)
    tag, off = read_varint(model_msg, 0)
    assert tag == 3, f"expected Model(3), got {tag}"
    _ver, off = read_varint(model_msg, off)
    sess_len, off = read_varint(model_msg, off)
    assert sess_len >= 1, "no session"
    session_id, _ = read_varint(model_msg, off)
    if cmd == "new-ssh":
        ssh_host = sys.argv[2]
        # ClientMsg::Request(1), id=1, Request::NewSshTab(35), session_id, after=None(0), host
        s.sendall(frame(varint(1) + varint(1) + varint(35) + varint(session_id) + b"\\x00" + enc_str(ssh_host)))
        for _ in range(12):
            m = recv_frame(s)
            t, _ = read_varint(m, 0)
            if t == 2:
                print("NEW_SSH_OK")
                break
`;

function b64(s: string): string {
  const bytes = new TextEncoder().encode(s);
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!, b = bytes[i + 1] ?? 0, c = bytes[i + 2] ?? 0;
    const n = (a << 16) | (b << 8) | c;
    out += chars[(n >> 18) & 63]! + chars[(n >> 12) & 63]! + (i + 1 < bytes.length ? chars[(n >> 6) & 63]! : "=") + (i + 2 < bytes.length ? chars[n & 63]! : "=");
  }
  return out;
}

type AppHandle = Awaited<ReturnType<typeof open>>;

/** Clicks a terminal pane directly (zero-delta drag works on native terminal view). */
async function clickTerminal(app: AppHandle, selector = "id:pane-terminal") {
  await app.drag(selector, { x: 0, y: 0 });
  await app.wait(150);
}

/** Switches to Tab 0 (local control shell), focuses its terminal, and runs a command. */
async function runInLocalTab0(app: AppHandle, cmd: string) {
  await app.press("id:tab-0");
  await app.wait(200);
  await clickTerminal(app, "id:pane-terminal");
  await app.paste("id:pane-terminal", { text: cmd });
  await app.keyboard.press("enter");
  await app.wait(200);
}

/** Sends raw hardware keystrokes WITHOUT clicking any selector (proves real keyboard focus). */
async function rawType(app: AppHandle, text: string) {
  for (const ch of text) {
    if (ch === " ") await app.keyboard.press("space");
    else if (ch === "\n") await app.keyboard.press("enter");
    else await app.keyboard.press(ch);
  }
}

/** Copies the focused pane's scrollback + screen, then clears the selection highlight. */
async function readFocusedTerminal(app: AppHandle, terminalSelector?: string): Promise<string> {
  await app.keyboard.press("ctrl+shift+a");
  await app.wait(150);
  await app.keyboard.press("ctrl+shift+c");
  await app.wait(200);
  const text = app.clipboard() ?? "";
  if (terminalSelector) {
    await app.drag(terminalSelector, { x: 0, y: 0 });
    await app.wait(120);
  }
  return text;
}

/** Captures a full-window PNG screenshot on real GTK4 targets; skips cleanly in headless CI. */
async function captureShot(app: AppHandle, path: string, label: string): Promise<boolean> {
  try {
    await app.wait(350);
    const bytes = await app.screenshot(path);
    if (bytes.length < 1024 || bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) {
      throw new Error(`${label}: invalid PNG (${bytes.length} bytes)`);
    }
    console.log(`SHOT_OK ${label} -> ${path} (${bytes.length} bytes)`);
    return true;
  } catch (e: any) {
    console.log(`SHOT_SKIP_HEADLESS ${label}: ${String(e)}`);
    return false;
  }
}

test("remote GUI/UX audit: connected multi-tab/split, disconnect/reconnect, ConfirmClose focus, auth/host-key errors & RetrySsh", async () => {
  const app = await open("../App.tsx", {
    platform: "linux",
    width: WINDOW_W,
    height: WINDOW_H,
    storage: BASE_SETTINGS,
  });

  const scratchDir = `/tmp/omg-gui-ctl-${Date.now()}`;
  const findings: Record<string, unknown> = {};
  const failedFixedChecks: string[] = [];
  const remotePids: string[] = [];

  try {
    await app.waitFor("id:pane-terminal", { timeout: 25000 });
    await app.wait(700);

    // -------------------------------------------------------------------------
    // 0. Probe runtime environment via Tab 0
    // -------------------------------------------------------------------------
    await clickTerminal(app, "id:pane-terminal");
    await app.paste("id:pane-terminal", {
      text:
        `mkdir -p ${scratchDir} && echo '${b64(CTL_PY)}' | base64 -d > ${scratchDir}/ctl.py && ` +
        `printf '%s|%s|%s|%s\\n' "ENV_OUT" "\${OMG_ASSERT_FIXED:-0}" "\${OMG_GUI_PROXY_DIR:-}" "\${OMG_GUI_SHOT_DIR:-}"`,
    });
    await app.keyboard.press("enter");
    await app.wait(700);
    const envOut = await readFocusedTerminal(app, "id:pane-terminal");
    const envMatch = envOut.match(/ENV_OUT\|([01])\|([^|\r\n]*)\|([^|\r\n]*)/);
    const assertFixed = (envMatch?.[1] ?? "0").trim() === "1";
    const proxyDir = (envMatch?.[2] ?? "").trim();
    const shotDir = (envMatch?.[3] ?? "").trim();
    const sshAlias = proxyDir ? "omg-proxy" : "omg-ssh-test";
    console.log("AUDIT_CONFIG:", JSON.stringify({ assertFixed, proxyDir, shotDir, sshAlias }));

    // -------------------------------------------------------------------------
    // 1. Regression for BUG-UX-1 / RR-P1-11 (FIXED on nex/main):
    //    Command Palette must expose "Connect via OMG SSH..." on Linux (`src/state/commands.ts:141`).
    // -------------------------------------------------------------------------
    await app.press("id:toolbar-palette");
    await app.waitFor("id:palette-input", { timeout: 5000 });
    await app.type("id:palette-input", "omg ssh");
    await app.wait(300);
    const hasOmgSshCmd = app.count("id:palette-row-tab.omgSSH") > 0;
    findings.bugUx1_linuxPaletteHasOmgSsh = hasOmgSshCmd;
    console.log("CHECK_1 tab.omgSSH in Linux Command Palette:", hasOmgSshCmd);
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("id:palette-input"), { timeout: 5000 });
    expect(hasOmgSshCmd).toBe(true);

    // -------------------------------------------------------------------------
    // 2. Live connected SSH/omgd session, multi-tab, inherited split, mixed local+remote, Git Inspector
    // -------------------------------------------------------------------------
    await runInLocalTab0(app, `python3 ${scratchDir}/ctl.py new-ssh ${sshAlias}`);
    await app.waitFor("id:tab-1", { timeout: 15000 });
    await app.waitUntil(
      () => app.texts("id:pane-header").some((t) => t.includes(sshAlias) && t.includes("/home/omgtest")),
      { timeout: 25000 },
    );
    await app.wait(400);

    await app.type(
      "id:pane-terminal",
      `cd ~/repos/demo-repo && clear && echo "REMOTE_CONNECTED pid=$$ host=$(hostname) user=$(whoami)"`,
    );
    await app.keyboard.press("enter");
    await app.waitUntil(
      () => app.texts("id:pane-header").some((t) => t.includes(sshAlias) && t.includes("/home/omgtest/repos/demo-repo")),
      { timeout: 12000 },
    );
    await app.wait(400);
    const connectedText = await readFocusedTerminal(app, "id:pane-terminal");
    const remotePid1 = connectedText.match(/REMOTE_CONNECTED pid=(\d+) host=omg-ssh-target user=omgtest/)?.[1] ?? "";
    expect(remotePid1.length).toBeGreaterThan(0);
    remotePids.push(remotePid1);
    console.log("CHECK_2A remote Tab 1 connected, remotePid1 =", remotePid1);

    // Split Right -> must inherit SSH host + remote cwd with an independent remote shell PID
    await app.press("label:Split Right (Ctrl+Shift+D)");
    await app.waitUntil(
      () => app.texts("id:pane-header").filter((t) => t.includes(sshAlias) && t.includes("/home/omgtest/repos/demo-repo")).length === 2,
      { timeout: 20000 },
    );
    await app.wait(400);

    // Second independent remote tab (Tab 2)
    await runInLocalTab0(app, `python3 ${scratchDir}/ctl.py new-ssh ${sshAlias}`);
    await app.waitFor("id:tab-2", { timeout: 15000 });
    await app.waitUntil(
      () => app.texts("id:pane-header").some((t) => t.includes(sshAlias) && t.includes("/home/omgtest")),
      { timeout: 20000 },
    );
    await app.type("id:pane-terminal", `echo "SECOND_REMOTE_TAB_OK pid=$$"`);
    await app.keyboard.press("enter");
    await app.wait(450);
    const tab2Text = await readFocusedTerminal(app, "id:pane-terminal");
    const remotePid2 = tab2Text.match(/SECOND_REMOTE_TAB_OK pid=(\d+)/)?.[1] ?? "";
    if (remotePid2) remotePids.push(remotePid2);
    console.log("CHECK_2C second remote tab (tab-2) connected independently, pid =", remotePid2);

    // Return to Tab 1 and add a mixed local pane via Command Palette -> Split with Local Shell
    await app.press("id:tab-1");
    await app.waitUntil(() => app.count("id:pane-header") === 2, { timeout: 10000 });
    await app.press("id:toolbar-palette");
    await app.waitFor("id:palette-input", { timeout: 5000 });
    await app.type("id:palette-input", "split with local");
    await app.waitFor("id:palette-row-pane.splitLocal", { timeout: 5000 });
    await app.press("id:palette-row-pane.splitLocal");
    await app.waitUntil(() => app.count("id:pane-header") === 3, { timeout: 12000 });
    await app.wait(600);
    const headersMixed = app.texts("id:pane-header");
    expect(headersMixed.filter((t) => t.includes(sshAlias)).length).toBe(2);
    expect(headersMixed.filter((t) => t.includes("/home/omgtest/repos/demo-repo")).length).toBe(2);

    // Print crisp identifying output in split remote pane 1 (AFTER vertical split so it stays visible in shot 01)
    await clickTerminal(app, "id:pane-terminal >> nth=1");
    await app.type("id:pane-terminal >> nth=1", `clear && echo "REMOTE_SPLIT_INHERIT pid=$$ cwd=$PWD"`);
    await app.keyboard.press("enter");
    await app.wait(500);
    const splitText = await readFocusedTerminal(app, "id:pane-terminal >> nth=1");
    const pidSplit = splitText.match(/REMOTE_SPLIT_INHERIT pid=(\d+) cwd=\/home\/omgtest\/repos\/demo-repo/)?.[1];
    expect(pidSplit).toBeDefined();
    expect(pidSplit).not.toBe(remotePid1);
    if (pidSplit) remotePids.push(pidSplit);
    console.log("CHECK_2B remote split inherited host+cwd, independent pid =", pidSplit);

    // Print crisp identifying output in mixed local pane 2
    await clickTerminal(app, "id:pane-terminal >> nth=2");
    await app.type("id:pane-terminal >> nth=2", `clear && echo "MIXED_LOCAL_PANE host=$(hostname) cwd=$PWD"`);
    await app.keyboard.press("enter");
    await app.wait(500);
    const localMixedText = await readFocusedTerminal(app, "id:pane-terminal >> nth=2");
    expect(localMixedText).toContain("MIXED_LOCAL_PANE");
    expect(localMixedText).not.toContain("host=omg-ssh-target");
    console.log("CHECK_2D mixed local+remote panes verified:", JSON.stringify(headersMixed));

    // Focus remote pane 0 and open Git Inspector to verify remote demo-repo tracking
    await clickTerminal(app, "id:pane-terminal >> nth=0");
    await app.press("id:git-toggle");
    await app.waitFor("id:git-inspector", { timeout: 8000 });
    await app.waitUntil(() => app.texts("id:git-inspector").join(" ").includes("note.txt"), { timeout: 12000 });
    expect(app.texts("id:git-inspector").join(" ")).toContain(sshAlias);
    console.log("CHECK_2E Git Inspector showing remote demo-repo:", JSON.stringify(app.texts("id:git-target")));

    // Focus remote pane 0 terminal so cursor is solid & clean for Screenshot 01
    await clickTerminal(app, "id:pane-terminal >> nth=0");
    if (shotDir) {
      await captureShot(app, `${shotDir}/01-remote-connected-split.png`, "01-remote-connected-split");
    }

    // Switch focus to local pane 2 -> verify Git Inspector clears remote repo immediately, then close Git Inspector
    await clickTerminal(app, "id:pane-terminal >> nth=2");
    await app.wait(600);
    expect(app.texts("id:git-inspector").join(" ")).not.toContain(sshAlias);
    expect(app.texts("id:git-inspector").join(" ")).not.toContain("note.txt");
    await app.press("id:git-close");
    await app.waitUntil(() => app.count("id:git-inspector") === 0, { timeout: 5000 });

    // -------------------------------------------------------------------------
    // 3. Disconnect / Reconnecting UX, ConfirmClose focus loss, and Recovery
    // -------------------------------------------------------------------------
    if (proxyDir) {
      // Cut ONLY our per-test local TCP proxy (never touches omg-ssh-target container!)
      await runInLocalTab0(app, `echo cut > ${proxyDir}/proxy_mode`);
      await app.press("id:tab-1");
      await app.waitUntil(
        () => app.texts("id:pane-header").filter((t) => t.includes(sshAlias) && t.includes("Reconnecting")).length === 2,
        { timeout: 15000 },
      );
      await app.wait(400);
      console.log("CHECK_3A Reconnecting headers:", JSON.stringify(app.texts("id:pane-header")));

      // BUG-UX-5 (P2): Check right-click context menu on a Reconnecting pane
      await app.rightClick("id:pane-header >> nth=0");
      await app.wait(250);
      const reconMenu = (app.menu() ?? []).map((m) => m.label);
      const hasRetryInMenu = reconMenu.some((l) => /retry ssh/i.test(l));
      findings.bugUx5_contextMenuMissingRetrySsh = !hasRetryInMenu;
      console.log("CHECK_3B Reconnecting pane context menu has Retry SSH:", hasRetryInMenu);
      await app.closeMenu();
      await app.wait(200);
      if (assertFixed && !hasRetryInMenu) {
        failedFixedChecks.push("BUG-UX-5: Reconnecting pane context menu omits Retry SSH Connection (src/workspace/Panes.tsx:52-84)");
      }

      // Offline typing into Reconnecting remote pane 0 — must NOT replay after reconnect
      await clickTerminal(app, "id:pane-terminal >> nth=0");
      await app.type("id:pane-terminal >> nth=0", "echo OFFLINE_REPLAY_BUG > /tmp/omg-gui-offline-leak");
      await app.keyboard.press("enter");
      await app.wait(300);

      // Offline Split Right on Reconnecting pane — must fail closed (never fall back to local!)
      await app.press("id:pane-header >> nth=0 >> label:Split Right (Ctrl+Shift+D)");
      await app.wait(700);
      expect(app.count("id:pane-header")).toBe(3);
      const offlineSplitToast = app.texts("id:toast");
      expect(offlineSplitToast.join(" ")).toContain("Pane is not connected");
      console.log("CHECK_3C Offline split failed closed, toast:", JSON.stringify(offlineSplitToast));

      // Screenshot 02: Disconnected/Reconnecting state alongside live local pane + offline split refusal toast
      if (shotDir) {
        await captureShot(app, `${shotDir}/02-remote-disconnected.png`, "02-remote-disconnected");
      }

      // Tab switch & mixed local pane stay 100% responsive during reconnect (no UI hang/freeze)
      await runInLocalTab0(app, `echo LOCAL_RESPONSIVE_WHILE_RECONNECTING`);
      await app.wait(300);
      expect(await readFocusedTerminal(app, "id:pane-terminal")).toContain("LOCAL_RESPONSIVE_WHILE_RECONNECTING");

      await app.press("id:tab-1");
      await app.wait(300);
      await clickTerminal(app, "id:pane-terminal >> nth=2");
      await rawType(app, "echo mixedlocalliveduringcut\n");
      await app.wait(400);
      expect(await readFocusedTerminal(app, "id:pane-terminal >> nth=2")).toContain("mixedlocalliveduringcut");
      console.log("CHECK_3D Tab switch & mixed local pane stayed responsive during reconnect");

      // BUG-UX-2 (P1) & BUG-UX-3 (P2): Close Reconnecting pane 1 -> ConfirmClose Cancel focus loss audit
      await app.hover("id:pane-terminal >> nth=1");
      await app.wait(250);
      await app.press("id:pane-header >> nth=1 >> id:pane-close");
      await app.waitFor("id:confirm-close", { timeout: 5000 });
      const confirmTexts = app.texts("id:confirm-close");
      findings.bugUx3_confirmCloseWhileReconnectingText = confirmTexts;
      console.log("CHECK_3E ConfirmClose while Reconnecting:", JSON.stringify(confirmTexts));

      // Cancel ConfirmClose -> check if keyboard focus returns to the active terminal!
      await app.press("id:confirm-keep");
      await app.waitFor("id:confirm-close", { state: "gone", timeout: 5000 });
      await app.wait(300);
      await rawType(app, "echo aftermodalcancelfocus\n");
      await app.wait(450);
      const afterCancelText = await readFocusedTerminal(app, "id:pane-terminal >> nth=2");
      const lostFocusAfterCancel = !afterCancelText.includes("aftermodalcancelfocus");
      findings.bugUx2_lostFocusAfterConfirmCloseCancel = lostFocusAfterCancel;
      console.log("CHECK_3F Lost keyboard focus after ConfirmClose Cancel:", lostFocusAfterCancel);
      if (assertFixed && lostFocusAfterCancel) {
        failedFixedChecks.push("BUG-UX-2: Cancelling ConfirmClose drops terminal keyboard focus (src/state/ui.ts:52 panesCovered omits dialogsOpen/confirmClose)");
      }

      // Now confirm closing the Reconnecting remote pane 1 — must close cleanly without hanging
      await app.hover("id:pane-terminal >> nth=1");
      await app.wait(200);
      await app.press("id:pane-header >> nth=1 >> id:pane-close");
      await app.waitFor("id:confirm-close", { timeout: 5000 });
      await app.press("id:confirm-close-action");
      await app.waitUntil(() => app.count("id:pane-header") === 2, { timeout: 10000 });
      console.log("CHECK_3G Closed Reconnecting pane cleanly without hang");

      // Focus remaining remote pane 0 BEFORE restoring network, then restore TCP proxy
      await clickTerminal(app, "id:pane-terminal >> nth=0");
      await runInLocalTab0(app, `echo open > ${proxyDir}/proxy_mode`);
      await app.press("id:tab-1");

      // Wait for automatic reconnect back to Ready!
      await app.waitUntil(
        () => app.texts("id:pane-header").some((t) => t.includes(sshAlias) && t.includes("/home/omgtest/repos/demo-repo")),
        { timeout: 25000 },
      );
      await app.wait(600);
      console.log("CHECK_4A Automatic reconnect reached Ready:", JSON.stringify(app.texts("id:pane-header")));

      // CRITICAL CHECK: Immediate raw keyboard typing after automatic reconnect (NO click!)
      await rawType(app, "echo recoveredrawnoclick\n");
      await app.wait(600);
      const postReconRaw = await readFocusedTerminal(app, "id:pane-terminal >> nth=0");
      const rawNoClickOk = postReconRaw.includes("recoveredrawnoclick");
      findings.postReconnectRawNoClickWorked = rawNoClickOk;
      expect(rawNoClickOk).toBe(true);
      console.log("CHECK_4B Post-reconnect raw no-click typing worked:", rawNoClickOk);

      // Verify same remote shell PID survived + offline input did NOT replay
      await app.type(
        "id:pane-terminal >> nth=0",
        `echo "RECOVERED_LIVE_TYPING pid=$$" && (test ! -e /tmp/omg-gui-offline-leak && echo OFFLINE_INPUT_CLEAN || echo OFFLINE_INPUT_LEAKED)`,
      );
      await app.keyboard.press("enter");
      await app.wait(700);
      const postReconClick = await readFocusedTerminal(app, "id:pane-terminal >> nth=0");
      expect(postReconClick).toContain(`RECOVERED_LIVE_TYPING pid=${remotePid1}`);
      expect(postReconClick).toContain("OFFLINE_INPUT_CLEAN");
      console.log("CHECK_4C Original PID preserved & offline input clean");

      // CRITICAL CHECK: Tab switch away & back after reconnect -> raw keyboard input without clicking
      await app.press("id:tab-0");
      await app.wait(300);
      await app.press("id:tab-1");
      await app.wait(500);
      await rawType(app, "echo tabswitchafterreconnectok\n");
      await app.wait(600);
      const afterTabSwitch = await readFocusedTerminal(app, "id:pane-terminal >> nth=0");
      expect(afterTabSwitch).toContain("tabswitchafterreconnectok");
      findings.tabSwitchAfterReconnectFocusOk = true;
      console.log("CHECK_4D Tab switch focus after reconnect: true");

      // Screenshot 04: Post-reconnect recovered state proving live keyboard input + original PID!
      if (shotDir) {
        await captureShot(app, `${shotDir}/04-remote-reconnected-typing.png`, "04-remote-reconnected-typing");
      }

      // -----------------------------------------------------------------------
      // 4. Error States: Initial Auth Failure (omg-badkey), Initial Host-Key Failure (omg-badhost),
      //    and Mid-Session Host-Key Mismatch (BUG-UX-4 / BUG-RR-03) + Retry SSH Connection Recovery!
      // -----------------------------------------------------------------------
      const tabsBeforeErrors = app.count("role:tab");
      await runInLocalTab0(app, `python3 ${scratchDir}/ctl.py new-ssh omg-badkey`);
      await app.wait(2200);
      const tabsAfterBadKey = app.count("role:tab");
      const toastBadKey = app.texts("id:toast");
      // Tab is destroyed immediately on exit(255) (hiding real "Permission denied (publickey)" stderr),
      // leaving only the generic "SSH connection ended" toast.
      const authTabDestroyed = tabsAfterBadKey === tabsBeforeErrors;
      findings.bugUx4_initialAuthFailure = { tabsBeforeErrors, tabsAfterBadKey, toastBadKey, authTabDestroyed };
      console.log("CHECK_5A Initial omg-badkey:", JSON.stringify(findings.bugUx4_initialAuthFailure));

      // Also trigger initial host-key verification failure (omg-badhost) without dismissing toast 1 so both stack
      await runInLocalTab0(app, `python3 ${scratchDir}/ctl.py new-ssh omg-badhost`);
      await app.wait(2200);
      const tabsAfterBadHost = app.count("role:tab");
      const toastsBothErrors = app.texts("id:toast");
      const hostKeyTabDestroyed = tabsAfterBadHost === tabsBeforeErrors;
      const hostKeyDistinguishedInToast = toastsBothErrors.some((t) => /host key|verification|fingerprint|changed/i.test(t));
      findings.bugUx4_initialHostKeyFailure = {
        tabsBeforeErrors,
        tabsAfterBadHost,
        toastsBothErrors,
        hostKeyTabDestroyed,
        hostKeyDistinguishedInToast,
      };
      console.log("CHECK_5B Initial omg-badhost:", JSON.stringify(findings.bugUx4_initialHostKeyFailure));
      if (assertFixed && (authTabDestroyed || hostKeyTabDestroyed || !hostKeyDistinguishedInToast)) {
        failedFixedChecks.push(
          "BUG-UX-4: Initial SSH auth/host-key failure destroys pane before error is readable and collapses both into identical generic toast (crates/nex-core/src/server.rs:1636-1652, src/state/notify.ts:82-89)",
        );
      }

      // Mid-session host-key mismatch: swap known_hosts to bad key, cut & restore proxy!
      // On Cloud staged omgd (f5befa0053a96cb10078), pane remains stuck in Reconnecting instead of
      // escalating to Attention ("Authentication required") (cross-verifying BUG-RR-03 at GUI layer).
      await runInLocalTab0(app, `cp ${proxyDir}/known_hosts.bad ${proxyDir}/known_hosts_dyn && echo cut > ${proxyDir}/proxy_mode`);
      await app.press("id:tab-1");
      await app.waitUntil(
        () => app.texts("id:pane-header").some((t) => t.includes(sshAlias) && t.includes("Reconnecting")),
        { timeout: 15000 },
      );
      await runInLocalTab0(app, `echo open > ${proxyDir}/proxy_mode`);
      await app.press("id:tab-1");
      // Wait 5s to see whether omgd escalates to Attention or stays looping in Reconnecting
      let reachedAttention = false;
      try {
        await app.waitUntil(
          () => app.texts("id:pane-header").some((t) => t.includes(sshAlias) && t.includes("Authentication required")),
          { timeout: 5000 },
        );
        reachedAttention = true;
      } catch {
        reachedAttention = false;
      }
      const headersAfterHostKeyMismatch = app.texts("id:pane-header");
      findings.bugUx6_midSessionHostKeyReachedAttention = reachedAttention;
      findings.headersAfterHostKeyMismatch = headersAfterHostKeyMismatch;
      console.log("CHECK_5C Mid-session host-key mismatch reached Attention:", reachedAttention, "headers:", JSON.stringify(headersAfterHostKeyMismatch));
      if (assertFixed && !reachedAttention) {
        failedFixedChecks.push(
          "BUG-UX-6/BUG-RR-03: Mid-session host-key verification failure stays stuck in Reconnecting instead of escalating to Attention",
        );
      }

      // Re-trigger omg-badkey right before Screenshot 03 so the error toast is fresh and visible alongside
      // the host-key-failed Reconnecting pane AND Command Palette showing Retry SSH Connection!
      await runInLocalTab0(app, `python3 ${scratchDir}/ctl.py new-ssh omg-badkey`);
      await app.wait(1800);
      await app.press("id:tab-1");
      await app.wait(250);
      await clickTerminal(app, "id:pane-terminal >> nth=0");
      await app.press("id:toolbar-palette");
      await app.waitFor("id:palette-input", { timeout: 5000 });
      await app.type("id:palette-input", "retry ssh");
      await app.waitFor("id:palette-row-pane.retrySSH", { timeout: 5000 });
      await app.wait(300);

      // Screenshot 03: Auth/host-key error state (generic SSH error toast + host-key-failed Reconnecting pane + Retry SSH Connection in palette)
      if (shotDir) {
        await captureShot(app, `${shotDir}/03-remote-auth-error.png`, "03-remote-auth-error");
      }

      // Restore valid known_hosts and execute Retry SSH Connection via Command Palette!
      await app.keyboard.press("escape");
      await app.waitUntil(() => !app.shows("id:palette-input"), { timeout: 5000 });
      await runInLocalTab0(app, `cp ${proxyDir}/known_hosts.good ${proxyDir}/known_hosts_dyn`);
      await app.press("id:tab-1");
      await app.wait(250);
      await clickTerminal(app, "id:pane-terminal >> nth=0");

      await app.press("id:toolbar-palette");
      await app.waitFor("id:palette-input", { timeout: 5000 });
      await app.type("id:palette-input", "retry ssh");
      if (app.shows("id:palette-row-pane.retrySSH")) {
        await app.press("id:palette-row-pane.retrySSH");
      } else {
        // Auto-reconnect already completed before palette opened
        await app.keyboard.press("escape");
      }
      await app.waitUntil(() => !app.shows("id:palette-input"), { timeout: 5000 });

      // Wait for Ready recovery!
      await app.waitUntil(
        () => app.texts("id:pane-header").some((t) => t.includes(sshAlias) && t.includes("/home/omgtest/repos/demo-repo")),
        { timeout: 25000 },
      );
      await app.wait(600);

      // CRITICAL CHECK AFTER Retry SSH Connection: immediate RAW no-click typing + original remote PID!
      await rawType(app, "echo afterretrysshrawok\n");
      await app.wait(700);
      const afterRetryRaw = await readFocusedTerminal(app, "id:pane-terminal >> nth=0");
      const retryRawOk = afterRetryRaw.includes("afterretrysshrawok");
      findings.afterRetrySshRawNoClickWorked = retryRawOk;
      expect(retryRawOk).toBe(true);
      console.log("CHECK_5E After Retry SSH Connection raw no-click typing worked:", retryRawOk);

      await app.type("id:pane-terminal >> nth=0", `echo "RETRY_PID_CHECK pid=$$"`);
      await app.keyboard.press("enter");
      await app.wait(600);
      const afterRetryClick = await readFocusedTerminal(app, "id:pane-terminal >> nth=0");
      expect(afterRetryClick).toContain(`RETRY_PID_CHECK pid=${remotePid1}`);
      console.log("CHECK_5F After Retry SSH Connection original remote PID preserved:", remotePid1);

      // Verify closing the window cleanly while a pane is Reconnecting (cut proxy right before dispose)
      await runInLocalTab0(app, `echo cut > ${proxyDir}/proxy_mode`);
      await app.press("id:tab-1");
      await app.waitUntil(
        () => app.texts("id:pane-header").some((t) => t.includes(sshAlias) && t.includes("Reconnecting")),
        { timeout: 15000 },
      );
      // Clean up local scratch & remote leak marker before disposing window during Reconnecting
      await runInLocalTab0(app, `rm -rf ${scratchDir}`);
      await app.wait(200);
      console.log("CHECK_6 Window dispose during active Reconnecting state -> disposing cleanly");
    } else {
      // Bare `omg-dev test-gui` / `omg-dev test-headless` mode (no external TCP proxy wrapper):
      // Verify BUG-UX-2 (ConfirmClose Cancel focus loss) + real initial auth failure (`baduser@omg-ssh-target`).
      await clickTerminal(app, "id:pane-terminal >> nth=2");
      await app.hover("id:pane-terminal >> nth=1");
      await app.wait(250);
      await app.press("id:pane-header >> nth=1 >> id:pane-close");
      await app.waitFor("id:confirm-close", { timeout: 5000 });
      await app.press("id:confirm-keep");
      await app.waitFor("id:confirm-close", { state: "gone", timeout: 5000 });
      await app.wait(300);
      await rawType(app, "echo baremodalcancelfocus\n");
      await app.wait(400);
      const afterCancelText = await readFocusedTerminal(app, "id:pane-terminal >> nth=2");
      const lostFocusAfterCancel = !afterCancelText.includes("baremodalcancelfocus");
      findings.bugUx2_lostFocusAfterConfirmCloseCancel = lostFocusAfterCancel;
      console.log("CHECK_BARE_CANCEL_FOCUS lost:", lostFocusAfterCancel);
      if (assertFixed && lostFocusAfterCancel) {
        failedFixedChecks.push("BUG-UX-2: Cancelling ConfirmClose drops terminal keyboard focus (src/state/ui.ts:52)");
      }

      // Real initial SSH auth failure via baduser@omg-ssh-target (isolated container target only)
      const tabsBefore = app.count("role:tab");
      await runInLocalTab0(app, `python3 ${scratchDir}/ctl.py new-ssh baduser@omg-ssh-target`);
      await app.wait(2500);
      const tabsAfter = app.count("role:tab");
      const toasts = app.texts("id:toast");
      findings.bareAuthFailure = { tabsBefore, tabsAfter, toasts };
      console.log("CHECK_BARE_AUTH_FAILURE:", JSON.stringify(findings.bareAuthFailure));
      if (assertFixed && tabsAfter === tabsBefore) {
        failedFixedChecks.push("BUG-UX-4: Initial SSH auth failure destroys tab before stderr is readable");
      }

      // Clean exit of remote shells & local scratch
      await app.press("id:tab-1");
      await app.wait(250);
      await clickTerminal(app, "id:pane-terminal >> nth=1");
      await app.type("id:pane-terminal >> nth=1", "exit 0");
      await app.keyboard.press("enter");
      await app.wait(400);
      await clickTerminal(app, "id:pane-terminal >> nth=0");
      await app.type("id:pane-terminal >> nth=0", "exit 0");
      await app.keyboard.press("enter");
      await app.wait(400);
      await app.press("id:tab-1");
      await app.wait(250);
      await clickTerminal(app, "id:pane-terminal");
      await app.type("id:pane-terminal", "exit 0");
      await app.keyboard.press("enter");
      await app.wait(400);
      await runInLocalTab0(app, `rm -rf ${scratchDir}`);
      await app.wait(200);
    }

    console.log("AUDIT_FINDINGS_JSON:", JSON.stringify(findings));
    if (assertFixed && failedFixedChecks.length > 0) {
      throw new Error(`OMG_ASSERT_FIXED=1 failed ${failedFixedChecks.length} unfixed UX/GUI bugs:\n- ${failedFixedChecks.join("\n- ")}`);
    }
  } finally {
    try {
      const pidList = remotePids.filter((p) => /^\d+$/.test(p)).join(" ");
      const remoteTeardown = pidList
        ? `ssh -o BatchMode=yes omg-ssh-test "kill -HUP ${pidList} 2>/dev/null || true"; `
        : "";
      await runInLocalTab0(app, `${remoteTeardown}rm -rf ${scratchDir}`);
      await app.wait(450);
    } catch {
      // Ignore cleanup errors if window already closed
    }
    app.dispose();
  }
}, 240000);
