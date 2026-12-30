import { expect, open, test } from "nsh/test";

const panel = "id:agent-quota-inspector";
const harness = () => open("./agent-quota-integration.harness.tsx", { width: 640, height: 680 });

test("unified vertical column auto-refreshes Codex & Antigravity, auto-hides Claude, scopes hosts, and releases stale targets", async () => {
  const app = await harness();
  try {
    // On mount: Codex + Antigravity both auto-probe & stack vertically; unconfigured Claude is hidden.
    await app.waitFor("id:quota-provider-card-codex");
    await app.waitFor("id:quota-provider-card-antigravity");
    expect(app.shows("text:83% left")).toBe(true);
    expect(app.shows("text:75% left")).toBe(true);
    expect(app.count("id:quota-provider-card-claude")).toBe(0);
    expect(app.count("id:quota-provider")).toBe(0);
    expect(app.texts(panel).join(" ")).not.toContain("fixture-private-detail");

    const codexBox = app.layout("id:quota-provider-card-codex")!;
    const agyBox = app.layout("id:quota-provider-card-antigravity")!;
    expect(codexBox.y).toBeLessThan(agyBox.y);

    // Switch to SSH: strict host isolation, zero local values bleed in.
    await app.press("id:choose-SSH");
    await app.waitFor("text:24% left");
    await app.waitFor("text:42% left");
    expect(app.texts(panel).join(" ")).toContain("dev@ci.example");
    expect(app.texts(panel).join(" ")).not.toContain("83% left");

    // Transport failure on SSH preserves cached remote snapshots with disconnected warning.
    await app.press("id:choose-Fail");
    await app.waitFor("id:quota-provider-codex-disconnected-banner");
    expect(app.count("id:quota-provider-codex-refresh-error")).toBe(0);
    expect(app.shows("text:24% left")).toBe(true);
    expect(app.texts(panel).join(" ")).not.toContain("fixture-private-detail");

    // Switch back to Local: restores cached Local snapshots cleanly without bleeding SSH.
    await app.press("id:choose-Local");
    await app.waitFor("text:83% left");
    expect(app.texts(panel).join(" ")).not.toContain("24% left");

    // Delay + Offline cancels stale target probes cleanly and disables refresh.
    await app.press("id:choose-Delay");
    await app.wait(50);
    await app.press("id:choose-Offline");
    await app.waitFor("id:agent-quota-unavailable");
    expect(app.shows("text:Paused")).toBe(true);
    await app.press("id:choose-Finish");
    await app.press("id:choose-Refresh");
    await app.wait(100);
    expect(app.texts(panel).join(" ")).not.toContain("@example.invalid");
    expect(JSON.stringify(app.storage())).not.toContain("slow");

    // Empty host (all providers unavailable): renders serene 2-tier empty InspectorNote.
    await app.press("id:choose-Empty");
    await app.waitFor("id:quota-inspector-empty");
    expect(app.texts(panel).join(" ")).toContain("No active quotas detected");

    // Remounting SSH restores cached data without private error leaks, and refresh-all works.
    await app.press("id:choose-SSH");
    await app.waitFor("text:24% left");
    await app.press("id:choose-Toggle");
    await app.waitFor("text:Paused");
    expect(app.count(panel)).toBe(0);
    await app.press("id:choose-Toggle");
    await app.waitFor("text:24% left");
    await app.press("id:quota-inspector-refresh-btn");
    await app.waitFor("text:Ready");
    expect(JSON.stringify(app.storage())).not.toContain("fixture-private-detail");
  } finally {
    app.dispose();
  }
}, 40000);

test("external plugin provider mounts live in vertical stack, auto-hides when unavailable, and cleans up on dispose", async () => {
  const app = await harness();
  try {
    await app.waitFor("id:quota-provider-card-codex");
    await app.waitFor("id:quota-provider-card-antigravity");
    expect(app.count("id:quota-provider-card-cursor")).toBe(0);

    // Register external plugin -> appears automatically below Antigravity.
    await app.press("id:choose-PluginAdd");
    await app.waitFor("id:quota-provider-card-cursor");
    const agyBox = app.layout("id:quota-provider-card-antigravity")!;
    const cursorBox = app.layout("id:quota-provider-card-cursor")!;
    expect(agyBox.y).toBeLessThan(cursorBox.y);
    expect(app.texts("id:quota-provider-card-cursor").join(" ")).toContain("Cursor Pro");
    expect(app.texts("id:quota-provider-card-cursor").join(" ")).toContain("65% left");

    // Returning null on refresh hides plugin provider cleanly.
    await app.press("id:choose-PluginHide");
    await app.waitUntil(() => app.count("id:quota-provider-card-cursor") === 0, { timeout: 10000 });
    expect(app.shows("id:quota-provider-card-codex")).toBe(true);

    // Disposing plugin keeps panel clean and built-ins untouched.
    await app.press("id:choose-PluginRemove");
    expect(app.count("id:quota-provider-card-cursor")).toBe(0);
    expect(app.shows("id:quota-provider-card-antigravity")).toBe(true);
  } finally {
    app.dispose();
  }
}, 35000);

test("an account switch on window activation replaces the unexpired quota", async () => {
  const app = await harness();
  try {
    await app.waitFor("text:83% left");
    await app.waitFor("text:75% left");
    await app.press("id:choose-Focus");
    await app.press("id:choose-Switch");
    expect(app.shows("text:Accounts 0")).toBe(true);
    await app.press("id:choose-Focus");
    await app.waitFor("text:52% left");
    expect(app.shows("text:Accounts 1")).toBe(true);
    expect(JSON.stringify(app.storage())).not.toContain("same@example.invalid");
    await app.press("id:choose-Focus");
    await app.press("id:choose-Focus");
    await app.waitFor("text:Accounts 2");
  } finally {
    app.dispose();
  }
}, 35000);
