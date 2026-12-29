# OMG 1.x AI Rename Extension (`src/extensions/ai-rename`)

Standalone, independently toggleable, pure TypeScript/TSX AI title-naming extension for OMG 1.x (Nex / NSH). Built strictly from `src/ui` design-system primitives and `theme.json` semantic tokens without modifying shared host files or adding a Rust crate.

---

## 1. Architecture & Core Guarantees

### Strict 4-Slot Title Separation
The extension keeps four title slots strictly isolated so background updates never clobber user intent or terminal state:

1. **Slot 1 — Manual user title (`manualTitle` / `manualLocked`)**: Owned exclusively by explicit user rename actions. Always wins over automatic titles and locks background AI/native writes until the user triggers **Restore Auto-Naming** or an explicit forced **Regenerate Title** succeeds.
2. **Slot 2 — AI display title (`source: "generated" | "prompt"`)**: Stored in `TitleStore` separately from manual overrides and PTY state, preserving `supersededNativeTitle` and `isUserRequested` across mode switches.
3. **Slot 3 — Agent native title (`source: "native"`)**: Agent-reported session titles (e.g., Claude `custom-title`/`ai-title`, Codex `thread_name`, OSC 7501 `program_status.title`). Explicit CLI user renames (`isUserRenamed: true`, e.g., `/rename`) always win even when `alwaysUseAI` is enabled.
4. **Slot 4 — Terminal program title (`pane.title`, `pane.program`, `pane.cwd`)**: Untouched by AI/native store writes; used only as a fallback when higher-priority slots are absent.

### 5-Tier Title Precedence (`resolver.ts`)
1. **User manual title** (`tabManualTitle` > focused `paneManualTitle`)
2. **Stored conversation title** (`TitleStore`, gated by `mode`: `off` | `native` | `generate`, with rank `prompt < generated < native` and `alwaysUseAI` override semantics)
3. **Agent-decorated terminal title** (`stripAgentDecoratedTerminalTitle`, only when store has no visible title, `mode !== "off"`, and binding scope is verified)
4. **Split-tab sibling fallback** (focus-ordered sibling panes, skipping manually named panes)
5. **Fallback chain** (restored non-agent title -> meaningful terminal program title -> directory / `host › ~/dir` -> process name -> `"Terminal"`)

### Strict Local vs Remote Session Identity Isolation
- Every conversation record is keyed by `${scopeKey}::${agent}::${conversationId}` where `scopeKey` is `"local"` or `"remote:<host>"`.
- Identical `(agent, conversationId)` values on `local`, `remote:hostA`, and `remote:hostB` never collide or cross-read.
- Unverified / disconnected scopes (`{ kind: "unknown" }`) or invalid conversation IDs never bind, never fetch seeds, and never trigger external AI calls.

### Privacy Opt-In, Redaction & Resilience
- **Explicit opt-in gate**: `allowExternalRequests` defaults to `false`. Zero external HTTP calls occur until the extension is enabled, a valid provider/model route is saved, and the user explicitly enables external AI requests.
- **Secret isolation**: API keys live exclusively in `SecretStoreHost` and are never written to `StorageHost` / config JSON.
- **14-rule secret redactor + sensitive path scrubber**: PEM keys, URL userinfo, Bearer tokens, JWTs, Anthropic/OpenAI/Slack/GitHub/GitLab/AWS/Google/npm tokens, generic `key`/`token`/`password`/`secret` assignments, `~/.ssh`, `.aws`, `.gnupg`, `.kube`, `.env*`, `/etc/shadow`, and home directory usernames are redacted before leaving the process or entering fallback titles.
- **Bounded concurrency & circuit breaker**: `maxInFlight = 2`, `maxQueueDepth = 64` (priority queue for forced manual requests), 401/403 `auth_blocked` latch (resets on endpoint or API-key rotation), 3-failure 300s pause cooldown (`empty_output`/`truncated_output` exempt), 256 KiB response cap, 3xx redirect refusal, private-network-only plain `http://` allowlist, single OpenAI 400 `max_completion_tokens` retry, and local secret-redacted `.prompt` fallback whenever external AI is unavailable.
- **Legacy compatibility**: `importLegacyOmgConfig` and `importLegacyRexConfig` provide pure read-only migration parsers for OMG 0.x `settings.json` and `rex-ai-rename` JSON formats without reading disk or importing plaintext keys.

---

## 2. Module Layout

```text
src/extensions/ai-rename/
├── index.ts                      # Public exports, createAiRenameExtension(), createDefaultAiRenameHost()
├── types.ts                      # Scope keys, 4-slot model, config/status schemas, injectable Host interfaces
├── config.ts                     # NSH signal-backed config store, clamping/validation, SecretStoreHost, legacy importers
├── redactor.ts                   # 14-rule secret redactor, sensitive path scrubber, XML tag escaper, UTF-8 byte truncation
├── sanitizer.ts                  # Unicode grapheme width (CJK/emoji), 3-pass markdown/prefix/punct sanitizer, local fallback cleaner
├── endpoint.ts                   # Base URL validation, OpenAI/Anthropic HTTP client (fetch + AbortController + 400 retry)
├── service.ts                    # Opt-in ModelTitleGenerator: prompt/XML framing, priority queue, circuit breaker
├── store.ts                      # Scope-isolated TitleStore (rank monotonicity, 90d/2000 pruning, version>1 read-only guard)
├── resolver.ts                   # Pure 4-slot / 5-tier resolvePaneTitle() & resolveTabTitle()
├── coordinator.ts                # Lifecycle state machine: triggers, coalescing, grace window, race guards, clean teardown
├── host-adapters.ts              # Default Nex read-only adapters + in-memory/conservative/mock host builders
├── ui/
│   ├── AiRenameSettingsPage.tsx  # Native src/ui Settings view (toggles, mode, language, width, prompt, provider, status)
│   └── AiRenameActions.tsx       # Native src/ui quick actions (Manual Regenerate, Restore Auto-Naming, status copy)
└── README.md                     # Integration guide, Host API checklist, verification commands, unwired host gaps
```

---

## 3. Required Host Interface Checklist

| Host Interface | Status in Current Nex Host | Default Provided Here | Notes / Gap |
| --- | --- | --- | --- |
| `WorkspaceHost` | **Available** (`src/nex/client.ts`, `nex-native`) | `createNexWorkspaceHost()` | Wraps `model`, `focusedPaneId`, `paneInfo`, `tabOfPane`, `onPaneEvent`, `Nex.paneText`, `showToast` read-only. |
| `StorageHost` | **Available** (`nsh` `Storage`) | `createDefaultStorageHost()` | Persists non-secret config (`omg.ai-rename.config.v1`) and titles (`omg.ai-rename.titles.v1`). |
| `HttpHost` | **Available** (global `fetch`) | `createDefaultHttpHost()` | Uses NSH native `fetch` (`NSURLSession` / `HttpURLConnection`) with `AbortController` and `redirect: "manual"`. |
| `ClockHost` | **Available** (global timers) | `createSystemClockHost()` | Uses `Date.now` / `setTimeout` / `clearTimeout`; injectable for deterministic tests. |
| `TitleSlotHost` | **Missing in host** | `createInMemoryTitleSlotHost()` | `PaneInfo`/`TabInfo` currently have only one `name` slot (`src/nex/types.ts`, `src/workspace/titles.ts`). Host must wire separate Slot 1 manual override vs Slot 2 AI display rendering + tab focus order. |
| `AgentSessionHost` | **Missing in host** | `createNullAgentSessionHost()` | Host does not yet expose verified remote host identity (`local` vs `remote:host` vs `unknown`), agent conversation binding (`agent`, `conversationId`), or transcript/SQLite `ConversationTitleSeed` lookup. |
| `SecretStoreHost` | **Partially missing in host** | `createMemorySecretStoreHost()` | `nex-native` exposes `hasPluginSecret` and `setPluginSecret` (macOS Keychain), but intentionally omits a `getPluginSecret` read method required for outbound Authorization headers. |

---

## 4. Concrete Host Integration Example

When integrating into the host app (outside this standalone branch), wire the extension once at app startup, mount the Settings page under Settings, and delegate tab/pane title resolution to `extension.resolveTabTitle`:

### A. App Startup (`App.tsx` — host wiring)
```ts
import { createAiRenameExtension } from "./src/extensions/ai-rename";

export const aiRename = createAiRenameExtension({
  host: {
    // WorkspaceHost, StorageHost, HttpHost, and ClockHost default to Nex/NSH adapters.
    // Inject real host bridges once available:
    titleSlots: hostTitleSlotAdapter,       // implements TitleSlotHost (4-slot bridge)
    agentSessions: hostAgentSessionAdapter, // implements AgentSessionHost (local + omgd remote)
    secrets: hostKeychainSecretAdapter,     // implements SecretStoreHost (get/set/has/delete)
  },
  locale: () => navigatorLocaleOrSetting(),
});

// During App startup:
void aiRename.start();

// On app shutdown / plugin disable:
// aiRename.disable(); // pauses & unsubscribes cleanly
// aiRename.dispose(); // permanent teardown
```

### B. Settings Window (`src/settings/SettingsWindow.tsx` — host wiring)
```tsx
import { AiRenameSettingsPage } from "../extensions/ai-rename";
import { aiRename } from "../../App";

// Inside SettingsWindow's Page switcher:
{id() === "ai-rename" ? <AiRenameSettingsPage {...aiRename.getSettingsProps()} /> : null}
```

### C. Tab / Pane Title Presentation (`src/workspace/titles.ts` — host wiring)
```ts
import type { TabInfo } from "../nex/types";
import type { TitleParts } from "./titles";
import { aiRename } from "../../App";

export function resolvedTabTitleParts(tab: TabInfo): TitleParts {
  const resolved = aiRename.resolveTabTitle(tab.id);
  return {
    main: resolved.title,
    detail: resolved.isNamed ? resolved.subtitle : "",
  };
}
```

### D. Command Palette / Context Menu Actions (`src/state/commands.ts` — host wiring)
```ts
// Manual regenerate on active tab:
await aiRename.regenerateFocusedTab();

// Restore automatic naming (clears manual lock & re-evaluates):
await aiRename.restoreAutoNamingFocusedTab();

// Batch rename all unlocked tabs in workspace:
await aiRename.regenerateAllTabs();
```

---

## 5. Standalone Verification & Test Commands

Run checks and tests serially in this worktree with isolated `NEX_HOME` and `XDG_CONFIG_HOME` (`NEX_NO_DAEMON=1`) so host sessions and user configs are never touched:

```sh
# 1. Static Rust + TypeScript verification
nsh check

# 2. Isolated AI Rename test suites (unit + headless UI)
TMP_NEX="$(mktemp -d)"
trap 'rm -rf "$TMP_NEX"' EXIT
NEX_HOME="$TMP_NEX/nex" XDG_CONFIG_HOME="$TMP_NEX/xdg" NEX_NO_DAEMON=1 \
  nsh test \
    tests/ai-rename-sanitizer.test.ts \
    tests/ai-rename-service.test.ts \
    tests/ai-rename-coordinator.test.ts \
    tests/ai-rename-extension.test.ts \
    tests/ai-rename-settings.test.tsx
```

*(If `nsh` is not on your default `PATH`, invoke it via the installed NSH 0.11.1 toolchain binary directly.)*

---

## 6. Not Yet Live-Wired / Unfinished Host Integration Items

All core logic, state machines, HTTP protocol handling, sanitizer/redactor rules, and native `src/ui` Settings components are implemented and tested end-to-end against injectable adapters and fixtures. The following items intentionally remain unwired because modifying shared host/core files is out of scope for this standalone plugin branch:

1. **Host 4-slot tab/pane storage & chrome rendering**: `src/workspace/titles.ts`, `src/workspace/Toolbar.tsx`, `src/workspace/Sidebar.tsx`, `src/workspace/Panes.tsx`, and `crates/nex-core/src/proto.rs` have not been modified. Live rendering currently requires a host `TitleSlotHost` adapter backed by separate manual vs AI title slots.
2. **Real agent session discovery & transcript seed reading**: `createNullAgentSessionHost()` returns `scope: { kind: "unknown" }` and `null` seeds by default. Wiring live Claude/Codex/Pi/OpenCode/Hermes/Antigravity session ID discovery, WAL/JSONL transcript parsing, and OSC 7501 `program_status` plumbing requires the host's upcoming Agent History + Remote Runtime (`omgd`) integration.
3. **Verified remote host identity from `nexd omg-ssh`**: Local vs remote scope isolation is fully enforced in `types.ts`, `store.ts`, `resolver.ts`, and `coordinator.ts`, but live propagation of verified remote host identity from `crates/nexd/src/omg_ssh.rs` into `PaneAgentBinding.scope` awaits host remote-runtime plumbing.
4. **OS Keychain secret retrieval (`SecretStoreHost.get`)**: `ext/nex-native` currently exposes `hasPluginSecret` and `setPluginSecret` without a read API; live host wiring should connect `SecretStoreHost` to an explicit OS Keychain read/write/delete bridge.
5. **Host Settings navigation & Command Palette registration**: `SettingsWindow.tsx`, `App.tsx`, and `src/state/commands.ts` have not been edited; `AiRenameSettingsPage` and `AiRenameActions` are verified standalone via `tests/fixtures/ai-rename/SettingsHarness.tsx`.
