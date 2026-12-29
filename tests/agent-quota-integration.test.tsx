import { expect, open, test } from "nsh/test";

const panel = "id:agent-quota-inspector";
const harness = () => open("./agent-quota-integration.harness.tsx", { width: 640, height: 600 });

test("the visible Inspector scopes even identical accounts by host and releases stale targets", async () => {
  const app = await harness();
  try {
    await app.waitFor("text:83% left");
    expect(app.shows("text:Probes 1")).toBe(true);
    await app.press("id:choose-SSH");
    await app.waitFor("text:24% left");
    expect(app.texts(panel).join(" ")).toContain("dev@ci.example");
    expect(app.texts(panel).join(" ")).not.toContain("83% left");
    await app.press("id:choose-Fail");
    await app.waitFor("id:quota-inspector-disconnected-banner");
    expect(app.count("id:quota-inspector-refresh-error")).toBe(0);
    expect(app.texts(panel).join(" ")).toContain("Cached · Stale");
    expect(app.shows("text:24% left")).toBe(true);
    expect(app.texts(panel).join(" ")).not.toContain("fixture-private-detail");
    await app.press("id:choose-Local");
    await app.waitFor("text:83% left");
    expect(app.shows("text:Cached")).toBe(true);
    expect(app.shows("text:Probes 3")).toBe(true);
    await app.press("id:choose-Delay");
    await app.waitFor("text:Probes 4");
    await app.press("id:choose-Offline");
    await app.waitFor("id:agent-quota-unavailable");
    expect(app.shows("text:Paused")).toBe(true);
    await app.press("id:choose-Finish");
    await app.press("id:choose-Refresh");
    await app.wait(100);
    expect(app.shows("text:Probes 4")).toBe(true);
    expect(app.texts(panel).join(" ")).not.toContain("@example.invalid");
    expect(JSON.stringify(app.storage())).not.toContain("slow");
    await app.press("id:choose-SSH");
    await app.waitFor("text:24% left");
    await app.press("id:choose-Toggle");
    await app.waitFor("text:Paused");
    await app.press("id:choose-Refresh");
    expect(app.count(panel)).toBe(0);
    await app.press("id:choose-Toggle");
    await app.waitFor("text:24% left");
    await app.press("id:quota-inspector-refresh-btn");
    await app.waitFor("text:Probes 5");
    expect(JSON.stringify(app.storage())).not.toContain("fixture-private-detail");
  } finally {
    app.dispose();
  }
}, 30000);

test("active provider, window focus and the Antigravity preference govern automatic probes", async () => {
  const app = await harness();
  try {
    await app.waitFor("text:83% left");
    await app.press("id:choose-Claude");
    await app.waitFor("id:quota-inspector-claude-statusline-hint");
    expect(app.texts(panel).join(" ")).not.toContain("fixture-private-detail");
    await app.press("id:choose-Agy");
    await app.waitFor("id:quota-inspector-manual-check-btn");
    expect(app.shows("text:Probes 2")).toBe(true);
    await app.press("id:choose-Focus");
    await app.press("id:choose-Manual");
    await app.wait(100);
    expect(app.shows("text:Probes 2")).toBe(true);
    await app.press("id:choose-Focus");
    await app.waitFor("text:75% left");
    expect(app.shows("text:Probes 3")).toBe(true);
    expect(app.texts(panel).join(" ")).toContain("other@example.invalid");
  } finally {
    app.dispose();
  }
}, 30000);

test("an account switch on window activation replaces the unexpired quota", async () => {
  const app = await harness();
  try {
    await app.waitFor("text:83% left");
    await app.press("id:choose-Focus");
    await app.press("id:choose-Switch");
    expect(app.shows("text:Accounts 0")).toBe(true);
    await app.press("id:choose-Focus");
    await app.waitFor("text:52% left");
    expect(app.shows("text:Accounts 1")).toBe(true);
    expect(app.shows("text:Probes 2")).toBe(true);
    expect(JSON.stringify(app.storage())).not.toContain("same@example.invalid");
    await app.press("id:choose-Focus");
    await app.press("id:choose-Focus");
    await app.waitFor("text:Accounts 2");
    expect(app.shows("text:Probes 2")).toBe(true);
  } finally { app.dispose(); }
}, 30000);
