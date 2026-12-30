// Headless NSH UI behavioral & layout tests for OMG 1.x Agent Quota views.
//
// Verifies:
// 1. All 3 views (CompactQuotaView, InspectorQuotaView, DetailQuotaView)
// 2. Narrow (220px–260px) vs Wide (560px) responsive stacking & ZERO overflow
// 3. Dark, Light, and Transparent (Glass) themes with transparent view chrome
// 4. Anti-jitter layout stability during refresh state transitions (app.layout)
// 5. Clear live / cached / mock provenance distinction
// 6. All passive/safety states (manual trigger, Claude absent/foreign/unreadable,
//    remote disconnected, stale+error, reset rollover, unknown, unavailable, error)
// 7. Interactive refresh, select, open-detail, and refresh-all callbacks

import { expect, open, test, type App, type LayoutTreeNode } from "nsh/test";

/** Idle Rex native stub so headless UI tests never start a Rex daemon/server. */
const rexStub = {
  "nex-native": {
    "Nex.model": () => () => null,
    "Nex.status": () => () => null,
    "Nex.onEvent": () => () => {},
    "Nex.connect": async () => {},
    "Nex.version": "test",
  },
};

async function openHarness(colorScheme: "dark" | "light" = "dark"): Promise<App> {
  const app = await open("./agent-quota.harness.tsx", {
    width: 960,
    height: 980,
    platform: "macos",
    colorScheme,
    modules: rexStub,
    storage: {
      "nex.settings.v1": JSON.stringify({
        onboarded: true,
        colorScheme,
        interfaceStyle: "classic",
        revision: 9,
      }),
    },
  });
  await app.waitFor("id:quota-stage", { timeout: 15000 });
  return app;
}

function findTreeNode(
  nodes: readonly LayoutTreeNode[],
  testID: string,
): LayoutTreeNode | null {
  for (const node of nodes) {
    if (node.testID === testID) return node;
    const found = findTreeNode(node.children, testID);
    if (found) return found;
  }
  return null;
}

function assertNoHorizontalOverflow(app: App, stageTestID = "quota-stage") {
  const stage = app.layout(`id:${stageTestID}`);
  expect(stage).not.toBeNull();
  const root = findTreeNode(app.layoutTree(), stageTestID);
  expect(root).not.toBeNull();

  const minX = stage!.x - 1;
  const maxRight = stage!.x + stage!.width + 1;
  const violations: string[] = [];

  const visit = (node: LayoutTreeNode) => {
    if (!node.hidden && node.frame.width > 0) {
      const right = node.frame.x + node.frame.width;
      if (node.frame.x < minX || right > maxRight) {
        violations.push(
          `${node.type}(${node.testID ?? "anon"}): x=${node.frame.x.toFixed(1)}, w=${node.frame.width.toFixed(1)}, right=${right.toFixed(1)} outside [${minX.toFixed(1)}, ${maxRight.toFixed(1)}]`,
        );
      }
    }
    for (const child of node.children) {
      visit(child);
    }
  };

  visit(root!);
  expect(violations).toEqual([]);
}

test("all 3 views render quota data and wire interactive callbacks", async () => {
  const app = await openHarness("dark");
  try {
    // 1. Inspector view (default): Codex healthy live snapshot
    await app.waitFor("id:quota-inspector-view");
    const inspectorTexts = app.texts("id:quota-inspector-view").join(" ");
    expect(inspectorTexts).toContain("Codex");
    expect(inspectorTexts).toContain("Pro");
    expect(inspectorTexts).toContain("dev@example.com");
    expect(inspectorTexts).toContain("75% left");
    expect(inspectorTexts).toContain("2h15m");
    expect(inspectorTexts).toContain("48% left");
    expect(inspectorTexts).toContain("4d6h");
    expect(inspectorTexts).toContain("$12.50");
    expect(inspectorTexts).toContain("Reset Cards");
    expect(inspectorTexts).toContain("Updated 3m ago");

    await app.press("id:quota-inspector-refresh-btn");
    await app.waitFor("text:refresh:1");
    expect(app.shows("text:lastRefresh:codex")).toBe(true);

    await app.press("id:quota-inspector-open-detail");
    await app.waitFor("text:openDetail:1");

    // 2. Compact view: tightest window (48% left) + select & refresh callbacks
    await app.press("id:harness-width-340");
    await app.press("id:harness-mode-compact");
    await app.waitFor("id:quota-compact-view");
    const compactTexts = app.texts("id:quota-compact-view").join(" ");
    expect(compactTexts).toContain("Codex");
    expect(compactTexts).toContain("48% left");
    expect(compactTexts).toContain("4d6h");
    expect(compactTexts).toContain("Live");

    await app.press("id:quota-compact-select");
    await app.waitFor("text:select:1");
    await app.press("id:quota-compact-refresh-btn");
    await app.waitFor("text:refresh:2");

    // 3. Detail view: pins active provider (Claude) first ahead of Codex & Antigravity
    await app.press("id:harness-width-560");
    await app.press("id:harness-mode-detail");
    await app.waitFor("id:quota-detail-view");

    const claudeLayout = app.layout("id:quota-detail-section-claude")!;
    const codexLayout = app.layout("id:quota-detail-section-codex")!;
    const agyLayout = app.layout("id:quota-detail-section-antigravity")!;
    expect(claudeLayout.y).toBeLessThan(codexLayout.y);
    expect(codexLayout.y).toBeLessThan(agyLayout.y);
    expect(app.shows("id:quota-detail-active-claude")).toBe(true);

    // Claude danger rounding: 92.5% used -> 8% left
    const claudeTexts = app.texts("id:quota-detail-section-claude").join(" ");
    expect(claudeTexts).toContain("8% left");
    expect(claudeTexts).toContain("42m");

    // Antigravity disabled window renders "Off" and Mock badge
    const agyTexts = app.texts("id:quota-detail-section-antigravity").join(" ");
    expect(agyTexts).toContain("Claude/GPT · weekly");
    expect(agyTexts).toContain("Off");
    expect(agyTexts).toContain("Mock");

    await app.press("id:quota-detail-refresh-claude");
    await app.waitFor("text:refresh:3");
    expect(app.shows("text:lastRefresh:claude")).toBe(true);

    await app.press("id:quota-detail-refresh-all");
    await app.waitFor("text:refreshAll:1");

    await app.press("id:quota-detail-select-codex");
    await app.waitFor("text:selectedProvider:codex");
  } finally {
    app.dispose();
  }
}, 45000);

test("narrow (220px & 260px) vs wide (560px) responsive stacking has zero horizontal overflow", async () => {
  const app = await openHarness("dark");
  try {
    await app.press("id:harness-scenario-narrow-stress");

    // Inspector at 220px: stacks label above usage/countdown with zero horizontal overflow
    await app.press("id:harness-mode-inspector");
    await app.press("id:harness-width-220");
    await app.waitFor("id:quota-window-cg-wk");
    assertNoHorizontalOverflow(app);

    const narrowLabel = app.layout("id:quota-window-cg-wk-label")!;
    const narrowUsage = app.layout("id:quota-window-cg-wk-usage")!;
    expect(narrowUsage.y).toBeGreaterThanOrEqual(narrowLabel.y + narrowLabel.height - 1);

    // Inspector at 260px: still zero overflow
    await app.press("id:harness-width-260");
    await app.waitFor("id:quota-window-cg-wk");
    assertNoHorizontalOverflow(app);

    // Inspector at 560px: label and usage share one header baseline row
    await app.press("id:harness-width-560");
    await app.waitFor("id:quota-window-cg-wk");
    assertNoHorizontalOverflow(app);

    const wideLabel = app.layout("id:quota-window-cg-wk-label")!;
    const wideUsage = app.layout("id:quota-window-cg-wk-usage")!;
    expect(Math.abs(wideUsage.y - wideLabel.y)).toBeLessThan(8);
    expect(wideUsage.x).toBeGreaterThan(wideLabel.x);

    // Compact at 220px and 560px: zero horizontal overflow
    await app.press("id:harness-mode-compact");
    await app.press("id:harness-width-220");
    await app.waitFor("id:quota-compact-view");
    assertNoHorizontalOverflow(app);

    await app.press("id:harness-width-560");
    await app.waitFor("id:quota-compact-view");
    assertNoHorizontalOverflow(app);

    // Detail at 260px (narrow) and 560px (wide): zero horizontal overflow
    await app.press("id:harness-mode-detail");
    await app.press("id:harness-width-260");
    await app.waitFor("id:quota-detail-view");
    assertNoHorizontalOverflow(app);

    await app.press("id:harness-width-560");
    await app.waitFor("id:quota-detail-view");
    assertNoHorizontalOverflow(app);
  } finally {
    app.dispose();
  }
}, 45000);

test("anti-jitter layout stability across idle <-> refreshing transitions", async () => {
  const app = await openHarness("dark");
  try {
    // Inspector view at 260px
    await app.press("id:harness-mode-inspector");
    await app.press("id:harness-width-260");
    await app.press("id:harness-scenario-healthy");
    await app.waitFor("id:quota-inspector-refresh-slot");

    const idleSlot = app.layout("id:quota-inspector-refresh-slot")!;
    const idleTitle = app.layout("id:quota-inspector-title")!;
    const idleWindow = app.layout("id:quota-window-primary")!;
    expect(idleSlot.width).toBe(24);
    expect(idleSlot.height).toBe(24);

    // Toggle refreshing ON: fixed refresh slot and sibling layouts must NOT move
    await app.press("id:harness-toggle-refreshing");
    await app.waitFor("id:quota-inspector-refresh-slot-spinner");

    const busySlot = app.layout("id:quota-inspector-refresh-slot")!;
    const busyTitle = app.layout("id:quota-inspector-title")!;
    const busyWindow = app.layout("id:quota-window-primary")!;

    expect(Math.abs(busySlot.x - idleSlot.x)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(busySlot.y - idleSlot.y)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(busySlot.width - idleSlot.width)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(busySlot.height - idleSlot.height)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(busyTitle.x - idleTitle.x)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(busyTitle.y - idleTitle.y)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(busyWindow.y - idleWindow.y)).toBeLessThanOrEqual(0.5);
    // Cached quota values stay rendered while refreshing (no unmount-to-loading flash)
    expect(app.shows("text:75% left")).toBe(true);

    // Detail view anti-jitter on Refresh All and per-provider refresh slot
    await app.press("id:harness-toggle-refreshing");
    await app.press("id:harness-mode-detail");
    await app.press("id:harness-width-560");
    await app.waitFor("id:quota-detail-refresh-slot-codex");

    const detailIdleSlot = app.layout("id:quota-detail-refresh-slot-codex")!;
    const detailIdleName = app.layout("id:quota-detail-name-codex")!;

    await app.press("id:harness-toggle-refreshing");
    await app.waitFor("id:quota-detail-refresh-slot-codex-spinner");

    const detailBusySlot = app.layout("id:quota-detail-refresh-slot-codex")!;
    const detailBusyName = app.layout("id:quota-detail-name-codex")!;

    expect(Math.abs(detailBusySlot.x - detailIdleSlot.x)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(detailBusySlot.width - detailIdleSlot.width)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(detailBusyName.x - detailIdleName.x)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(detailBusyName.y - detailIdleName.y)).toBeLessThanOrEqual(0.5);
  } finally {
    app.dispose();
  }
}, 45000);

test("clearly distinguishes live, cached, and mock provenance across views", async () => {
  const app = await openHarness("dark");
  try {
    await app.press("id:harness-mode-inspector");
    await app.press("id:harness-scenario-healthy");

    // Live
    await app.press("id:harness-prov-live");
    await app.waitFor("id:quota-inspector-provenance >> text:Live");
    const liveStyle = app.viewStyle("id:quota-inspector-provenance")!;
    const liveTextStyle = app.spanStyle("id:quota-inspector-provenance >> text:Live");

    // Cached
    await app.press("id:harness-prov-cached");
    await app.waitFor("id:quota-inspector-provenance >> text:Cached");
    const cachedStyle = app.viewStyle("id:quota-inspector-provenance")!;
    const cachedTextStyle = app.spanStyle("id:quota-inspector-provenance >> text:Cached");

    // Mock
    await app.press("id:harness-prov-mock");
    await app.waitFor("id:quota-inspector-provenance >> text:Mock");
    const mockStyle = app.viewStyle("id:quota-inspector-provenance")!;
    const mockTextStyle = app.spanStyle("id:quota-inspector-provenance >> text:Mock");

    expect(liveTextStyle.color).not.toBe(cachedTextStyle.color);
    expect(mockTextStyle.color).not.toBe(liveTextStyle.color);
    expect(mockTextStyle.color).not.toBe(cachedTextStyle.color);
    expect(mockStyle.backgroundColor).not.toBe(liveStyle.backgroundColor);
    expect(cachedStyle.backgroundColor).not.toBe(liveStyle.backgroundColor);
  } finally {
    app.dispose();
  }
}, 45000);

test("renders passive safety, disconnect, stale, rollover, unknown, unavailable, and error states", async () => {
  const app = await openHarness("dark");
  try {
    await app.press("id:harness-mode-inspector");
    await app.press("id:harness-width-260");

    // 1. Stale + non-destructive refresh warning preserves cached windows
    await app.press("id:harness-scenario-stale-error");
    await app.waitFor("id:quota-inspector-refresh-error");
    const staleText = app.texts("id:quota-inspector-view").join(" ");
    expect(staleText).toContain("Cached · Stale");
    expect(staleText).toContain("28% left");
    expect(staleText).toContain("codex app-server timed out");
    assertNoHorizontalOverflow(app);

    // 2. Manual trigger (Antigravity): shows Check Quota button & fires refresh on click
    await app.press("id:harness-scenario-manual-trigger");
    await app.waitFor("id:quota-inspector-manual-check-btn");
    expect(app.shows("id:quota-inspector-refresh-btn")).toBe(false);
    await app.press("id:quota-inspector-manual-check-btn");
    await app.waitFor("text:refresh:1");
    expect(app.shows("text:lastRefresh:antigravity")).toBe(true);
    assertNoHorizontalOverflow(app);

    // 3. Claude passive read-only statusLine states: absent / foreign / unreadable (NO install button)
    for (const [scenario, expectedSubstrings] of [
      ["claude-absent", ["Claude statusLine not enabled"]],
      ["claude-foreign", ["another command"]],
      ["claude-unreadable", ["settings.json is unreadable"]],
    ] as const) {
      await app.press(`id:harness-scenario-${scenario}`);
      await app.waitFor("id:quota-inspector-claude-statusline-hint");
      const text = app.texts("id:quota-inspector-view").join(" ");
      for (const expectedSubstr of expectedSubstrings) {
        expect(text).toContain(expectedSubstr);
      }
      expect(text.toLowerCase()).not.toContain("install now");
      expect(app.shows("id:quota-inspector-manual-check-btn")).toBe(false);
      assertNoHorizontalOverflow(app);
    }

    // 4. Remote disconnected (no cache) & remote disconnected (with remote cache)
    await app.press("id:harness-scenario-remote-disconnected");
    await app.waitFor("id:quota-inspector-disconnected-hint");
    const discText = app.texts("id:quota-inspector-view").join(" ");
    expect(discText).toContain("gpu-node-01");
    expect(discText).toContain("Disconnected");
    expect(discText).toContain("SSH transport disconnected");
    assertNoHorizontalOverflow(app);

    await app.press("id:harness-scenario-remote-cached-disconnected");
    await app.waitFor("id:quota-inspector-disconnected-banner");
    const discCachedText = app.texts("id:quota-inspector-view").join(" ");
    expect(discCachedText).toContain("alice@example.org");
    expect(discCachedText).toContain("40% left");
    assertNoHorizontalOverflow(app);

    // 5. Reset rollover: hides negative countdown completely
    await app.press("id:harness-scenario-rollover");
    await app.waitFor("id:quota-window-primary");
    expect(app.shows("id:quota-window-primary-countdown")).toBe(false);
    const rolloverText = app.texts("id:quota-window-primary").join(" ");
    expect(rolloverText).not.toMatch(/-\d+[mhd]/);

    // 6. Unknown quota: shows "—" cleanly
    await app.press("id:harness-scenario-unknown");
    await app.waitFor("id:quota-window-primary >> text:—");
    expect(app.texts("id:quota-window-primary-usage")).toEqual(["—"]);

    // 7. Unavailable & Error
    await app.press("id:harness-scenario-unavailable");
    await app.waitFor("id:quota-inspector-unavailable-hint");
    expect(app.texts("id:quota-inspector-view").join(" ")).toContain("codex binary not found");

    await app.press("id:harness-scenario-error");
    await app.waitFor("id:quota-inspector-error-hint");
    expect(app.texts("id:quota-inspector-view").join(" ")).toContain("agy usage exited with status 1");
    assertNoHorizontalOverflow(app);
  } finally {
    app.dispose();
  }
}, 45000);

test("adapts across dark, light, and transparent (glass) themes with transparent surfaces", async () => {
  const app = await openHarness("dark");
  try {
    await app.press("id:harness-mode-inspector");
    await app.press("id:harness-scenario-healthy");
    await app.waitFor("id:quota-inspector-view");

    // Dark theme: root quota view stays transparent so parent chrome/glass shows through
    const darkViewStyle = app.viewStyle("id:quota-inspector-view")!;
    expect(darkViewStyle.backgroundColor ?? null).toBeNull();
    const darkTitleColor = app.spanStyle("id:quota-inspector-view >> text:Codex").color;
    assertNoHorizontalOverflow(app);

    // Light theme: foreground token adapts, view still transparent
    await app.press("id:harness-theme-light");
    await app.waitUntil(
      () => app.spanStyle("id:quota-inspector-view >> text:Codex").color !== darkTitleColor,
      { timeout: 5000 },
    );
    const lightViewStyle = app.viewStyle("id:quota-inspector-view")!;
    expect(lightViewStyle.backgroundColor ?? null).toBeNull();
    const lightTitleColor = app.spanStyle("id:quota-inspector-view >> text:Codex").color;
    expect(lightTitleColor).not.toBe(darkTitleColor);
    assertNoHorizontalOverflow(app);

    // Transparent / Glass mode: view stays transparent over translucent glass stage
    await app.press("id:harness-theme-transparent");
    await app.waitUntil(
      () => app.spanStyle("id:quota-inspector-view >> text:Codex").color === darkTitleColor,
      { timeout: 5000 },
    );
    const glassViewStyle = app.viewStyle("id:quota-inspector-view")!;
    expect(glassViewStyle.backgroundColor ?? null).toBeNull();
    const glassStageBg = app.viewStyle("id:quota-stage")?.backgroundColor ?? "";
    expect(glassStageBg.endsWith("ff")).toBe(false);
    assertNoHorizontalOverflow(app);
  } finally {
    app.dispose();
  }
}, 45000);

test("unified vertical stack auto-hides unavailable providers, renders empty InspectorNote, and supports external plugin lifecycle", async () => {
  const app = await openHarness("dark");
  try {
    await app.press("id:harness-width-340");
    await app.press("id:harness-mode-inspector-stack");
    await app.press("id:harness-stack-mixed");
    await app.waitFor("id:quota-provider-card-codex");
    await app.waitFor("id:quota-provider-card-antigravity");

    // Horizontal provider switcher is gone; Codex stacks cleanly above Antigravity.
    expect(app.count("id:quota-provider")).toBe(0);
    expect(app.count("id:quota-provider-card-claude")).toBe(0);
    const codexBox = app.layout("id:quota-provider-card-codex")!;
    const agyBox = app.layout("id:quota-provider-card-antigravity")!;
    expect(codexBox.y).toBeLessThan(agyBox.y);
    assertNoHorizontalOverflow(app);

    // External plugin registers and appears below Antigravity with custom title.
    await app.press("id:harness-plugin-avail");
    await app.waitFor("id:quota-provider-card-cursor");
    const cursorBox = app.layout("id:quota-provider-card-cursor")!;
    expect(agyBox.y).toBeLessThan(cursorBox.y);
    const cursorTexts = app.texts("id:quota-provider-card-cursor").join(" ");
    expect(cursorTexts).toContain("Cursor Pro");
    expect(cursorTexts).toContain("64% left");
    assertNoHorizontalOverflow(app);

    // Unavailable external plugin auto-hides cleanly.
    await app.press("id:harness-plugin-unavail");
    await app.waitUntil(() => app.count("id:quota-provider-card-cursor") === 0);

    // Disposing external plugin keeps built-ins intact.
    await app.press("id:harness-plugin-off");
    expect(app.count("id:quota-provider-card-cursor")).toBe(0);
    expect(app.shows("id:quota-provider-card-codex")).toBe(true);

    // All unavailable renders serene 2-tier InspectorNote with Refresh action.
    await app.press("id:harness-stack-empty");
    await app.waitFor("id:quota-inspector-empty");
    const emptyText = app.texts("id:quota-inspector-empty").join(" ");
    expect(emptyText).toContain("No active quotas detected");
    await app.press("id:quota-inspector-empty-refresh");
    await app.waitFor("text:refreshAll:1");
  } finally {
    app.dispose();
  }
}, 45000);
