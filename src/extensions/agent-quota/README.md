# OMG 1.x Agent Quota Extension (`src/extensions/agent-quota`)

Standalone, independently testable NSH + TSX Agent Quota module for OMG 1.x supporting **Codex**, **Claude Code**, and **Antigravity** across local and remote SSH panes—without implementing SSH, session management, global plugin frameworks, or modifying shared Nex/OMG host files.

## Architecture

```text
src/extensions/agent-quota/
├── index.ts                 # Public module exports
├── types.ts                 # Domain model, QuotaTarget, injectable AgentQuotaHost, Provider & Controller contracts
├── format.ts                # Clamping, half-away rounding, tone thresholds, countdowns, ISO-8601/Apple epoch, identity helpers
├── persistence.ts           # Strictly token-free whitelisted v1 cache codec, scrubber, dirty-check, legacy seed import
├── host.ts                  # Target normalization, nex/remote-runtime structural adapter, NSH Storage & fake test host
├── store.ts                 # Lifecycle controller (enable/disable/dispose), host/account isolation, dedup, backoff, race guard
├── providers/
│   ├── index.ts             # Extensible provider registry & built-in providers
│   ├── shared.ts            # Shell PATH prelude, last-JSON extraction, UTF-8 base64, symlink-safe local FS helpers
│   ├── codex.ts             # Codex CLI JSON-RPC (local/remote) + 20-file 256 KiB JSONL transcript fallback
│   ├── claude.ts            # Claude strictly passive multi-dir claude-usage.json + read-only settings.json probe
│   └── antigravity.ts       # Antigravity manual-only agy usage --json + passive log/storage & startup banner parser
└── ui/
    ├── primitives.tsx       # Theme-token QuotaBar, QuotaToneDot, QuotaProvenanceBadge, QuotaFixedRefreshSlot
    ├── CompactView.tsx      # Compact / status-bar summary view
    ├── InspectorView.tsx    # Narrow-panel Inspector view (responsive down to 220px)
    └── DetailView.tsx       # Multi-provider Detail view (active provider pinned first)
```

## Public API

- **Lifecycle & Store**: `createAgentQuotaController({ host, providers, settings, initialEnabled })`
  - `enable()` / `disable()` / `dispose()` — clean idempotent lifecycle; `disable()` immediately detaches all host listeners, clears all intervals/timers, and aborts/invalidates all in-flight tasks.
  - `inspect(provider, target?)`, `inspectAll(target?)`, `refresh(provider, target?)`, `refreshAll(target?)`
  - `setVisible(bool)`, `setWindowFocused(bool)`, `setTarget(target, paneCtx?)`, `setSettings(patch)`
  - `observeViewportText(text, target?)`, `hydrateFromStorage()`, `getSnapshot(...)`, `getState()`, `subscribe(fn)`
- **Providers & Registry**: `createBuiltInQuotaProviders()`, `createProviderRegistry()`, `codexQuotaProvider`, `claudeQuotaProvider`, `antigravityQuotaProvider`, plus pure parsers (`parseCodexRateLimitsPayload`, `parseCodexTranscriptJsonl`, `parseClaudeStatusLinePayload`, `parseClaudeSettingsReadOnly`, `parseAntigravityUsagePayload`, `parseAntigravityBannerText`).
- **Host Adapters**: `createRemoteRuntimeHostAdapter(bridge)`, `createNshStorageAdapter(Storage)`, `createMemoryStorageAdapter()`, `createFakeQuotaHost(...)`, `createFakeClock(...)`.
- **Native UI Views** (pure NSH + TSX using `src/ui` + `theme.json` tokens; dark/light/glass safe; zero raw hex):
  - `CompactQuotaView` (`CompactQuotaViewProps`)
  - `InspectorQuotaView` (`InspectorQuotaViewProps`)
  - `DetailQuotaView` (`DetailQuotaViewProps`)

## Data Sources & Security Guardrails

| Provider | Local Source | Remote Source (via Host `runCommand`) | Safety Invariant |
|---|---|---|---|
| **Codex** | `codex app-server` JSON-RPC (`initialize`, `account/rateLimits/read` with `excludeResetCreditDetails: true`, best-effort `account/read`); fallback 20 newest `~/.codex/sessions/**/*.jsonl` (256 KiB tail, symlink-skip) | Same JSON-RPC via `/bin/sh -c` inline Python3 helper (compatible with `runPaneCommand` `stdin: Stdio::null()`) + remote JSONL tail fallback | Never calls `account/rateLimitResetCredit/consume`; never executes paid prompts; transcript-only tagged `unconfirmed` |
| **Claude Code** | Strictly passive read of newest valid `claude-usage.json` + `~/.claude.json` (`oauthAccount.emailAddress`) + read-only `~/.claude/settings.json` state | Single-roundtrip read-only shell/Python probe of remote cache + `~/.claude.json` + `settings.json` | **Never** installs/overwrites `settings.json` or `statusLine`; zero network/Keychain calls |
| **Antigravity** | Manual-only by default (`antigravityManualQuota: true`); `agy usage --json` + passive `cli.log`/`app_storage.json` + terminal startup banner | Remote `agy usage --json` + passive remote log/storage scan | Never auto-triggers `agy usage`; never runs `agy -p`; inferred logs isolated per host |

**Cross-cutting invariants**:
- **Strictly token-free persistence**: Whitelisted v1 schema rejects forbidden keys (`token`, `oauth`, `cookie`, `authorization`, `stderr`, etc.) and secret patterns (`Bearer`, `sk-`, JWTs, API keys). Mock snapshots are never persisted.
- **Strict account & host isolation**: **Only** `identityConfidence === "verified"` with a valid normalized email (`contains "@"` and zero whitespace) shares cached quota across hosts. `"inferred"` and `"unconfirmed"` remain strictly isolated per host.
- **Remote disconnect boundary**: Disconnected/reconnecting SSH panes never execute local probes and never fall back to local Mac cache.
- **Immutable `lastSuccessAt`**: Failed automatic or manual refreshes never overwrite `lastSuccessAt` or erase prior valid windows.

## Required Host Interface Checklist (`AgentQuotaHost`)

| Member | Required | Purpose |
|---|---|---|
| `runCommand(target, argv, options?)` | Yes | Execute non-interactive argv scoped strictly to `target` (compatible with `nex/remote-runtime` `runPaneCommand`, `timeoutMs ∈ [1, 30_000]`, `stdin: null`). Must return `null` on stale pane switch and throw on disconnect—never fall back remote→local. |
| `fs` (`readFile`, `lstat`, `readdir`) | Optional (recommended) | Zero-subprocess local read-only file access for Claude cache, Codex transcripts, and Antigravity logs; must report `isSymbolicLink`. |
| `env` (`homeDir`, `cacheDir`, `env`, `platform`) | Optional | Resolves local home/cache paths without hardcoding environment globals. |
| `storage` (`read`, `write`) | Optional | Persists token-free v1 cache (wrap NSH `Storage` via `createNshStorageAdapter`). |
| `clock` (`now`, timers) | Optional | Defaults to system clock; injectable fake clock for deterministic tests. |
| `getAccountHints(target)` | Optional | Supplies verified host/account hints if known by the host. |
| `getActivePane()` / `subscribePaneChange(fn)` | Optional | Tracks active pane target, provider, conversation/session metadata, and viewport text. |
| `subscribeWindowFocus(fn)` | Optional | Pauses foreground 60s refresh tick when window loses focus. |

## Host Integration Example (Pending Real-Host Wiring)

Once `nex/remote-runtime` merges into `nex/main` and host Inspector/Toolbar mount points exist, wire the extension with ~25 lines in the host shell (no edits inside this module required):

```tsx
import { effect, signal, Storage } from "nsh";
import { Nex } from "nex-native";
import { focusedPaneTarget, paneInfo, focusedPaneId } from "./nex/client";
import { runPaneCommand } from "./nex/actions";
import {
  createAgentQuotaController,
  createBuiltInQuotaProviders,
  createNshStorageAdapter,
  createRemoteRuntimeHostAdapter,
  InspectorQuotaView,
  type AgentQuotaViewState,
} from "./extensions/agent-quota";

const host = createRemoteRuntimeHostAdapter({
  getFocusedTarget: () => focusedPaneTarget(),
  getFocusedPane: () => paneInfo(focusedPaneId()) ?? null,
  runPaneCommand: (target, argv, timeoutMs) => runPaneCommand(target, argv, timeoutMs),
  readPaneText: (paneId) => Nex.paneText(paneId),
  storage: createNshStorageAdapter(Storage),
  subscribePaneChange(listener) {
    let active = true;
    // Bridge NSH reactive signal changes into the plain host subscription.
    effect(() => {
      focusedPaneTarget();
      paneInfo(focusedPaneId());
      if (active) listener();
    });
    return () => { active = false; };
  },
});

const controller = createAgentQuotaController({
  host,
  providers: createBuiltInQuotaProviders(),
});
const viewState = signal<AgentQuotaViewState>(controller.getState());
const unsub = controller.subscribe((next) => viewState.set(next));
controller.enable();

// Render in Inspector (cleanly unmount with unsub() + controller.dispose()):
// <InspectorQuotaView
//   snapshot={viewState().orderedSnapshots[0]}
//   isRefreshing={viewState().refreshingProviders.has(viewState().orderedSnapshots[0].provider)}
//   onRefresh={() => void controller.refresh(viewState().orderedSnapshots[0].provider)}
// />
```

## Not Yet Verified Against Real Integrated Host

The following items are designed, typed, and verified against structural adapters and isolated fixtures, and **have not yet been integration-tested against a live merged OMG 1.x host**:

1. **Live `nex/remote-runtime` merge wiring**: `src/nex/target.ts` (`PaneTarget`, `focusedPaneTarget`) and `runPaneCommand` currently live on branch `nex/remote-runtime` and are not yet merged into `nex/main`. `createRemoteRuntimeHostAdapter` mirrors their exact structural signatures and is tested against fake bridges.
2. **Real `App.tsx` / Inspector / Toolbar mount & Settings toggle**: Host UI mounting, keyboard command registration (`src/state/commands.ts`), and Settings UI toggle for `antigravityManualQuota` are intentionally deferred to host integration to obey strict module boundaries.
3. **Live macOS/Linux host filesystem adapter & live vendor CLIs**: Real `codex app-server`, `agy usage --json`, real SSH relay disconnects over `omgd`, and real Liquid Glass window compositing on macOS 26 must be verified once integrated into the host app bundle.

## Verification

Run checks and tests **serially** from the worktree root with isolated `NEX_HOME` and `XDG_CONFIG_HOME`:

```bash
export PATH="$PWD/../oh-my-ghostty-nex/.nsh/toolchain-0.11.1/nsh/bin:$PATH"
nsh check

T="$(mktemp -d /tmp/omg-aq-test.XXXXXX)"
trap 'rm -rf "$T"' EXIT
for suite in \
  tests/agent-quota-format.test.ts \
  tests/agent-quota-providers.test.ts \
  tests/agent-quota-store.test.ts \
  tests/agent-quota-security.test.ts \
  tests/agent-quota-ui.test.tsx; do
  NEX_NO_DAEMON=1 NEX_REX_LISTEN=none NEX_SHELL=/bin/sh \
    NEX_HOME="$T/nh-$(basename "$suite")" \
    XDG_CONFIG_HOME="$T/xc-$(basename "$suite")" \
    nsh test "$suite"
done
```

### Latest Verification Results

Verified serially in an isolated environment (`NEX_NO_DAEMON=1`, `NEX_REX_LISTEN=none`, fresh `NEX_HOME` and `XDG_CONFIG_HOME` per suite):

| Check / Suite | Result |
|---|---|
| `nsh check` (`nex-native` + TypeScript) | PASS (`0` type errors) |
| `tests/agent-quota-format.test.ts` | 5 passed, 0 failed |
| `tests/agent-quota-providers.test.ts` | 18 passed, 0 failed |
| `tests/agent-quota-store.test.ts` | 9 passed, 0 failed |
| `tests/agent-quota-security.test.ts` | 5 passed, 0 failed |
| `tests/agent-quota-ui.test.tsx` | 6 passed, 0 failed |
| **Total** | **43 passed, 0 failed** |

Static & boundary audits confirmed: zero modifications outside `src/extensions/agent-quota/`, `tests/agent-quota*.{ts,tsx}`, and `tests/fixtures/agent-quota/`; zero raw hex/rgb/rgba colors in UI; zero imports of `src/nex/target.ts`; zero writes to user agent configs or Claude `settings.json`; zero reset-credit consumption or paid model calls; zero secret/token leakage in persisted cache or fixtures.
