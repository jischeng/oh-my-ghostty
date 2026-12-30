// Reactive ExtensionRegistry unit tests (Phase 0 groundwork for `.nshpkg`
// hot-updates): runtime registration, same-id runtime overriding built-in,
// disposer rollback to built-in, and reactive command / preference updates.

import { computed, signal } from "nsh";
import { expect, test } from "nsh/test";
import { builtins, builtinCommands, enabled } from "../src/extensions/builtins";
import {
  activeExtensions,
  enabledExtensions,
  extensionById,
  extensionCommands,
  extensionPreferencePages,
  extensionSource,
  isExtensionEnabled,
  registerBuiltinExtension,
  registerRuntimeExtension,
  setExtensionEnabled,
  type ExtensionDescriptor,
} from "../src/extensions/registry";
import {
  allCommands,
  commandById,
  commands,
  commandsById,
  paletteCommands,
  runCommand,
} from "../src/state/commands";
import { setSetting, settings } from "../src/state/settings";

function makeExt(overrides: Partial<ExtensionDescriptor> & { id: string; title: string }): ExtensionDescriptor {
  return {
    description: `${overrides.title} description`,
    commands: [],
    ...overrides,
  };
}

test("runtime registration updates active extensions, preferences, and commands reactively", () => {
  let runs = 0;
  const render = () => null as any;
  const runtimeExt = makeExt({
    id: "test-runtime-only",
    title: "Runtime Telemetry",
    icon: "activity",
    keywords: "telemetry metrics",
    preferences: render,
    commands: [
      {
        id: "testRuntime.ping",
        title: "Ping Runtime Telemetry",
        group: "View",
        palette: true,
        run: () => {
          runs += 1;
        },
      },
    ],
  });

  const cmdCount = computed(() => commands.filter((c) => c.id === "testRuntime.ping").length);
  const hasPref = computed(() => extensionPreferencePages().some((p) => p.id === "test-runtime-only"));

  expect(extensionById("test-runtime-only")).toBeUndefined();
  expect(extensionSource("test-runtime-only")).toBeUndefined();
  expect(cmdCount()).toBe(0);
  expect(hasPref()).toBe(false);

  const dispose = registerRuntimeExtension(runtimeExt);
  try {
    expect(extensionSource("test-runtime-only")).toBe("runtime");
    expect(extensionById("test-runtime-only")).toBe(runtimeExt);
    expect(activeExtensions().some((e) => e.id === "test-runtime-only")).toBe(true);
    expect(enabledExtensions().some((e) => e.id === "test-runtime-only")).toBe(true);
    expect(hasPref()).toBe(true);

    const pref = extensionPreferencePages().find((p) => p.id === "test-runtime-only")!;
    expect(pref.title).toBe("Runtime Telemetry");
    expect(pref.icon).toBe("activity");
    expect(pref.keywords).toBe("telemetry metrics");
    expect(pref.source).toBe("runtime");
    expect(pref.render).toBe(render);

    expect(extensionCommands().some((c) => c.id === "testRuntime.ping")).toBe(true);
    expect(allCommands().some((c) => c.id === "testRuntime.ping")).toBe(true);
    expect(cmdCount()).toBe(1);
    expect(commandById("testRuntime.ping")?.title).toBe("Ping Runtime Telemetry");
    expect(commandsById.get("testRuntime.ping")?.title).toBe("Ping Runtime Telemetry");
    expect(paletteCommands().some((c) => c.id === "testRuntime.ping")).toBe(true);

    runCommand("testRuntime.ping");
    expect(runs).toBe(1);

    // Disabling a runtime-only extension removes its preference page and disables its command.
    setExtensionEnabled(runtimeExt, false);
    expect(isExtensionEnabled(runtimeExt)).toBe(false);
    expect(enabledExtensions().some((e) => e.id === "test-runtime-only")).toBe(false);
    expect(hasPref()).toBe(false);
    expect(paletteCommands().some((c) => c.id === "testRuntime.ping")).toBe(false);
    runCommand("testRuntime.ping");
    expect(runs).toBe(1);

    // Re-enabling restores preference page and command execution.
    setExtensionEnabled(runtimeExt, true);
    expect(hasPref()).toBe(true);
    expect(paletteCommands().some((c) => c.id === "testRuntime.ping")).toBe(true);
    runCommand("testRuntime.ping");
    expect(runs).toBe(2);
  } finally {
    dispose();
  }

  // Disposing removes everything cleanly.
  expect(extensionById("test-runtime-only")).toBeUndefined();
  expect(extensionSource("test-runtime-only")).toBeUndefined();
  expect(cmdCount()).toBe(0);
  expect(hasPref()).toBe(false);
  expect(commandsById.get("testRuntime.ping")).toBeUndefined();
});

test("same-id runtime extension overrides built-in in place and disposer rolls back cleanly", () => {
  const builtinEnabled = signal(true);
  let winner = "";
  const builtinRender = () => null as any;
  const runtimeRender = () => null as any;

  const builtinExt = makeExt({
    id: "test-hybrid-ext",
    title: "Hybrid Builtin",
    icon: "folder",
    enabled: () => builtinEnabled(),
    preferences: builtinRender,
    commands: [
      {
        id: "testHybrid.run",
        title: "Run Hybrid Builtin",
        group: "View",
        palette: true,
        run: () => {
          winner = "builtin";
        },
      },
    ],
  });

  const runtimeExt = makeExt({
    id: "test-hybrid-ext",
    title: "Hybrid Runtime v2",
    icon: "sparkles",
    version: "2.0.0",
    build: 20,
    enabled: () => builtinEnabled(),
    preferences: runtimeRender,
    commands: [
      {
        id: "testHybrid.run",
        title: "Run Hybrid Runtime v2",
        group: "View",
        palette: true,
        run: () => {
          winner = "runtime";
        },
      },
    ],
  });

  const disposeBuiltin = registerBuiltinExtension(builtinExt);
  try {
    const builtinIndex = activeExtensions().findIndex((e) => e.id === "test-hybrid-ext");
    expect(builtinIndex).toBeGreaterThanOrEqual(0);
    expect(extensionSource("test-hybrid-ext")).toBe("builtin");
    expect(extensionById("test-hybrid-ext")).toBe(builtinExt);
    expect(commandsById.get("testHybrid.run")?.title).toBe("Run Hybrid Builtin");

    runCommand("testHybrid.run");
    expect(winner).toBe("builtin");

    // Register runtime override with the same id.
    const disposeRuntime = registerRuntimeExtension(runtimeExt);
    try {
      // Substituted in place with zero duplicate IDs.
      const matching = activeExtensions().filter((e) => e.id === "test-hybrid-ext");
      expect(matching.length).toBe(1);
      expect(activeExtensions().findIndex((e) => e.id === "test-hybrid-ext")).toBe(builtinIndex);
      expect(extensionSource("test-hybrid-ext")).toBe("runtime");
      expect(extensionById("test-hybrid-ext")).toBe(runtimeExt);

      const pref = extensionPreferencePages().find((p) => p.id === "test-hybrid-ext")!;
      expect(pref.title).toBe("Hybrid Runtime v2");
      expect(pref.icon).toBe("sparkles");
      expect(pref.source).toBe("runtime");
      expect(pref.render).toBe(runtimeRender);

      expect(commandsById.get("testHybrid.run")?.title).toBe("Run Hybrid Runtime v2");
      runCommand("testHybrid.run");
      expect(winner).toBe("runtime");
    } finally {
      disposeRuntime();
      // Disposer is idempotent.
      disposeRuntime();
    }

    // Built-in automatically reactivates in its exact original slot.
    expect(activeExtensions().findIndex((e) => e.id === "test-hybrid-ext")).toBe(builtinIndex);
    expect(extensionSource("test-hybrid-ext")).toBe("builtin");
    expect(extensionById("test-hybrid-ext")).toBe(builtinExt);

    const restoredPref = extensionPreferencePages().find((p) => p.id === "test-hybrid-ext")!;
    expect(restoredPref.title).toBe("Hybrid Builtin");
    expect(restoredPref.icon).toBe("folder");
    expect(restoredPref.source).toBe("builtin");
    expect(restoredPref.render).toBe(builtinRender);

    expect(commandsById.get("testHybrid.run")?.title).toBe("Run Hybrid Builtin");
    runCommand("testHybrid.run");
    expect(winner).toBe("builtin");
  } finally {
    disposeBuiltin();
  }
});

test("runtime override of real bundled agent-quota inherits its Settings switch and rolls back on dispose", () => {
  const prevEnabled = settings().agentQuotaEnabled;
  setSetting("agentQuotaEnabled", true);

  const original = extensionById("agent-quota");
  expect(original).toBeDefined();
  expect(extensionSource("agent-quota")).toBe("builtin");

  const originalIndex = activeExtensions().findIndex((e) => e.id === "agent-quota");
  let ranOverride = false;
  const overrideRender = () => null as any;

  // Notice `setting` is omitted: runtime override inherits bundled agent-quota's switch.
  const disposeV1 = registerRuntimeExtension({
    id: "agent-quota",
    title: "Agent Quota (Hotfix)",
    description: "Hot-updated quota provider.",
    icon: "activity",
    preferences: overrideRender,
    commands: [
      {
        id: "quota.hotfixAction",
        title: "Quota Hotfix Action",
        group: "View",
        palette: true,
        run: () => {
          ranOverride = true;
        },
      },
    ],
  });

  try {
    expect(extensionSource("agent-quota")).toBe("runtime");
    expect(activeExtensions().findIndex((e) => e.id === "agent-quota")).toBe(originalIndex);
    expect(builtins.find((e) => e.id === "agent-quota")?.title).toBe("Agent Quota (Hotfix)");
    expect(enabled(builtins[originalIndex])).toBe(true);
    expect(builtinCommands.some((c) => c.id === "quota.hotfixAction")).toBe(true);
    expect(extensionPreferencePages().find((p) => p.id === "agent-quota")?.title).toBe("Agent Quota (Hotfix)");
    expect(commandsById.get("quota.hotfixAction")?.title).toBe("Quota Hotfix Action");
    runCommand("quota.hotfixAction");
    expect(ranOverride).toBe(true);

    // Turning off agentQuotaEnabled disables the runtime override as well.
    setSetting("agentQuotaEnabled", false);
    expect(extensionPreferencePages().some((p) => p.id === "agent-quota")).toBe(false);
    expect(paletteCommands().some((c) => c.id === "quota.hotfixAction")).toBe(false);

    setSetting("agentQuotaEnabled", true);
    expect(extensionPreferencePages().some((p) => p.id === "agent-quota")).toBe(true);

    // Upgrading v1 -> v2 protects against a stale v1 disposer wiping v2.
    const disposeV2 = registerRuntimeExtension({
      id: "agent-quota",
      title: "Agent Quota (Hotfix v2)",
      description: "Second hot-updated quota provider.",
      icon: "activity",
      preferences: overrideRender,
      commands: [],
    });
    try {
      disposeV1();
      expect(extensionSource("agent-quota")).toBe("runtime");
      expect(extensionById("agent-quota")?.title).toBe("Agent Quota (Hotfix v2)");
    } finally {
      disposeV2();
    }
  } finally {
    disposeV1();
    setSetting("agentQuotaEnabled", prevEnabled);
  }

  // After rollback, original bundled agent-quota and its commands are restored.
  expect(extensionSource("agent-quota")).toBe("builtin");
  expect(extensionById("agent-quota")).toBe(original);
  expect(builtins[originalIndex]).toBe(original);
  expect(activeExtensions().findIndex((e) => e.id === "agent-quota")).toBe(originalIndex);
  expect(builtinCommands.some((c) => c.id === "quota.hotfixAction")).toBe(false);
  expect(builtinCommands.some((c) => c.id === "view.toggleQuota")).toBe(true);
  expect(commandsById.get("quota.hotfixAction")).toBeUndefined();
  expect(commandsById.get("view.toggleQuota")).toBeDefined();
});

test("runtime extensions declaratively contribute programMarkProviders and tabIconRenderers with reactive teardown", async () => {
  const { currentTabIconRenderer, resolveProgramMark, tabIconRendererOptions } = await import("../src/extensions/registry");
  const { resetSettings } = await import("../src/state/settings");
  const customSvg = "data:image/svg+xml,<svg id='ext-mark'/>";
  const customExt = makeExt({
    id: "test-tab-icon-ext",
    title: "Custom Tab Icons",
    programMarkProviders: [
      {
        id: "ext-git-mark",
        priority: 5,
        resolve: (kind) => (kind === "git" ? customSvg : undefined),
      },
    ],
    tabIconRenderers: [
      {
        id: "panes",
        label: "Custom Panes",
        render: (ctx) => ctx.renderDefaultStack(),
      },
    ],
  });

  const prevLayout = settings().tabIconLayout;
  setSetting("tabIconLayout", "panes");
  expect(currentTabIconRenderer().id).toBe("stacked");

  const dispose = registerRuntimeExtension(customExt);
  try {
    expect(resolveProgramMark("git")?.url).toBe(customSvg);
    expect(tabIconRendererOptions().some((o) => o.value === "panes")).toBe(true);
    expect(currentTabIconRenderer().id).toBe("panes");

    // Disabling the extension immediately suspends its mark provider and renderer.
    setExtensionEnabled(customExt, false);
    expect(resolveProgramMark("git")).toBeUndefined();
    expect(currentTabIconRenderer().id).toBe("stacked");

    // Re-enabling restores both cleanly.
    setExtensionEnabled(customExt, true);
    expect(resolveProgramMark("git")?.url).toBe(customSvg);
    expect(currentTabIconRenderer().id).toBe("panes");
  } finally {
    dispose();
    setSetting("tabIconLayout", prevLayout);
    resetSettings(["tabIconLayout"]);
  }

  expect(resolveProgramMark("git")).toBeUndefined();
  expect(tabIconRendererOptions().some((o) => o.value === "panes")).toBe(false);
  expect(currentTabIconRenderer().id).toBe("stacked");
});

test("runtime extensions declaratively contribute quotaProviders with reactive teardown and auto-hide semantics", async () => {
  const {
    registerQuotaProvider,
    registeredQuotaProviders,
  } = await import("../src/extensions/registry");
  const { buildQuotaWindow } = await import("../src/extensions/agent-quota/format");
  const { createFakeQuotaHost, LOCAL_TARGET } = await import("../src/extensions/agent-quota/host");

  const initialIds = registeredQuotaProviders().map((p) => p.id);
  expect(initialIds).toEqual(["codex", "claude", "antigravity"]);

  let mode: "available" | "null" | "unavailable" = "available";
  const customExt = makeExt({
    id: "test-cursor-quota",
    title: "Cursor Quota",
    quotaProviders: [
      {
        id: "cursor",
        title: "Cursor Pro",
        icon: "sparkles",
        order: 40,
        async fetch(ctx) {
          if (mode === "null") return null;
          if (mode === "unavailable") return { status: "unavailable", reason: "Not signed in" };
          return {
            provider: "cursor",
            hostKey: "local",
            availability: "available",
            provenance: "live",
            source: "cli",
            identityConfidence: "verified",
            accountEmail: "dev@cursor.example",
            accountId: "dev@cursor.example",
            accountDisplayLabel: "dev@cursor.example",
            planLabel: "Pro",
            windows: [
              buildQuotaWindow({
                id: "fast",
                label: "Fast Requests",
                shortLabel: "fast",
                kind: "other",
                usedPercent: 32,
                resetsAt: ctx.nowMs + 3_600_000,
              }),
            ],
            fetchedAt: ctx.nowMs,
            lastSuccessAt: ctx.nowMs,
            isStale: false,
          };
        },
      },
    ],
  });

  const disposeExt = registerRuntimeExtension(customExt);
  try {
    expect(registeredQuotaProviders().map((p) => p.id)).toEqual([
      "codex",
      "claude",
      "antigravity",
      "cursor",
    ]);
    const entry = registeredQuotaProviders().find((p) => p.id === "cursor")!;
    expect(entry.title).toBe("Cursor Pro");
    expect(entry.icon).toBe("sparkles");
    expect(entry.order).toBe(40);
    expect(entry.source).toBe("external");

    const fakeHost = createFakeQuotaHost({ nowMs: 1_800_000_000_000 });
    const baseCtx = {
      target: LOCAL_TARGET,
      host: fakeHost,
      manual: false,
      nowMs: 1_800_000_000_000,
      signal: new AbortController().signal,
      settings: {
        antigravityManualQuota: false,
        cacheTtlMs: 900_000,
        remoteClaudeTtlMs: 60_000,
        foregroundTickMs: 60_000,
        failureBaseBackoffMs: 60_000,
        failureMaxBackoffMs: 900_000,
      },
    };

    const avail = await entry.provider.probe(baseCtx);
    expect(avail.availability).toBe("available");
    expect(avail.windows?.[0]?.remainingPercent).toBe(68);

    mode = "null";
    expect((await entry.provider.probe(baseCtx)).availability).toBe("unavailable");

    mode = "unavailable";
    const unavail = await entry.provider.probe(baseCtx);
    expect(unavail.availability).toBe("unavailable");
    expect(unavail.reason).toBe("Not signed in");

    // Disabling the extension immediately removes its quota provider.
    setExtensionEnabled(customExt, false);
    expect(registeredQuotaProviders().some((p) => p.id === "cursor")).toBe(false);

    // Re-enabling restores it cleanly.
    setExtensionEnabled(customExt, true);
    expect(registeredQuotaProviders().some((p) => p.id === "cursor")).toBe(true);
  } finally {
    disposeExt();
  }

  // Disposing the runtime extension removes its quota provider automatically.
  expect(registeredQuotaProviders().map((p) => p.id)).toEqual(["codex", "claude", "antigravity"]);

  // Direct imperative registerQuotaProvider respects order and idempotent disposer.
  const disposeDirect = registerQuotaProvider({
    id: "copilot",
    title: "GitHub Copilot",
    icon: "globe",
    order: 15,
    fetch: () => null,
  });
  try {
    expect(registeredQuotaProviders().map((p) => p.id)).toEqual([
      "codex",
      "copilot",
      "claude",
      "antigravity",
    ]);
  } finally {
    disposeDirect();
    disposeDirect();
  }
  expect(registeredQuotaProviders().map((p) => p.id)).toEqual(["codex", "claude", "antigravity"]);
});
