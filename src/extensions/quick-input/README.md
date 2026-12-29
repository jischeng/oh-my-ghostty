# OMG 1.x Quick Input Extension

Self-contained, independently toggleable native multiline prompt composer, FIFO follow-up queue, and fuzzy history extension for OMG 1.x (Nex / NSH + TSX).

Quick Input is intentionally decoupled from shared Nex host files (`App.tsx`, `commands.ts`, `appMenu.ts`, `settings.ts`, `src/state/ui.ts`, `src/nex/`) behind the injectable `QuickInputHost` contract so it compiles and tests cleanly on both `nex/main` and `nex/remote-runtime` with zero custom plugin framework or external state library.

---

## Architecture & Directory Structure

```text
src/extensions/quick-input/
├── types.ts               # Frozen shared contract (Host, Controller, PaneSnapshot, Config, UI props)
├── safety.ts              # Pure target identity, payload validation, sensitive filter, agent event gate
├── persistence.ts         # Schema-versioned debounced Storage persistence, bounds, corruption recovery
├── controller.ts          # NSH-signal QuickInputController (drafts, FIFO queue, history, Pin, lifecycle)
├── hostAdapter.ts         # Dual-branch createNexQuickInputHost() + deterministic createMockQuickInputHost()
├── QuickInputComposer.tsx # Native multiline <Input>, auto-grow, drag resize, CJK IME safety, shortcuts
├── QuickInputQueue.tsx    # Compact FIFO queue list (reorder, edit, cancel, send-now, confirm/resume)
├── QuickInputHistory.tsx  # Fuzzy history search surface (PanelFrame/Highlighted/EmptyRow, IME-safe search, append/replace)
├── QuickInputPanel.tsx    # Top-level mountable component (Light/Dark/Glass, responsive caps, enable gate)
├── index.ts               # Public barrel exports
└── README.md              # This integration guide

tests/
├── QuickInputHarness.tsx       # Standalone mountable NSH test harness for UI verification
├── quick-input-core.test.ts    # Pure unit tests: drafts, queue, history, Pin, persistence, lifecycle
├── quick-input-safety.test.ts  # Safety & adversarial tests: isolation, reconnect, password, dedup, races
└── quick-input-ui.test.tsx     # Headless NSH UI tests: IME, auto-grow/resize, themes, responsive, focus
```

### Core Design Invariants

- **NSH Signals Only**: All reactive state uses `signal`, `computed`, `batch`, and `untracked` from `"nsh"`.
- **Stable Pane Binding**: Drafts and queues are keyed by canonical `TargetKey`:
  - Local pane: `local:<paneId>`
  - Confirmed SSH pane: `ssh:<host>:<session>` (survives reconnect to the same remote PTY; rejects session changes)
  - Unconfirmed/Unknown pane: `unknown:<paneId>` (auto-delivery and sending blocked fail-closed)
- **Interactive PTY Delivery Only**: `createNexQuickInputHost()` delivers ONLY via interactive terminal methods (`terminalRef.paste()` + settle delay + `terminalRef.sendText("\r")`, or `Nex.sendText` fallback). It NEVER calls non-interactive `runPaneCommand` (`ExecPane`).
- **Post-Restart & Reconnect Safety**:
  - Restored queue items ALWAYS hydrate as `status: "paused"`, `requiresConfirmation: true`, `blockReason: "post-restart-unconfirmed"` and never auto-deliver until explicitly confirmed (`confirmRestoredQueue`) or sent (`sendQueuedItemNow`).
  - Disconnects immediately halt delivery timers; offline input is never queued or replayed on reconnect. Generation or SSH session changes require explicit confirmation.
- **Leak-Free Lifecycle**: `disable()` and `dispose()` synchronously unsubscribe all host listeners, cancel all timers (persistence debounce and auto-delivery settle), invalidate in-flight async tasks via monotonic tokens, flush pending persistence, and clear focus state.

---

## Required `QuickInputHost` Interface Checklist

When wiring Quick Input into Nex (or another host), provide a `QuickInputHost` implementation (or use `createNexQuickInputHost(deps)`):

| Member | Required | Purpose |
| --- | --- | --- |
| `getFocusedPane()` | Yes | Returns normalized `PaneSnapshot` for the focused pane (or `null`). |
| `getPane(paneId)` | Yes | Looks up a live `PaneSnapshot` by pane ID (or `null` if closed). |
| `listPanes()` | Yes | Lists all currently open panes for isolation & reconnect checks. |
| `subscribePaneChanges(fn)` | Yes | Fires on model/focus/connection/password changes; returns `() => void` cleanup. |
| `subscribeAgentEvents(fn)` | Yes | Emits normalized `AgentLifecycleEvent`s; returns `() => void` cleanup. |
| `deliverText(target, text, opts)` | Yes | Re-verifies target/generations/password and sends interactive PTY input + Return. |
| `restoreTerminalFocus(paneId)` | Yes | Restores keyboard focus to the target terminal pane on dismiss. |
| `storage` | Yes | Async key-value store (`getItem`, `setItem`, `removeItem`), e.g. NSH `Storage`. |
| `isPasswordInput?(paneId)` | Recommended | Live PTY no-echo / Secure Input probe supplementing `PaneSnapshot.isPasswordInput`. |
| `verifyAgentForeground?(paneId, agentId)` | Recommended | Confirms bound agent is still in the foreground before auto-delivering head item. |
| `acknowledgeAgentState?(paneId)` | Recommended | Clears terminal `Done`/`Error` state after delivery (`markSeen` / agent ack). |
| `onFocusChange?(focused)` | Recommended | Updates host `panesCovered` so pane switches don't steal focus while typing. |
| `now?()` / `timers?` / `createId?()` | Optional | Deterministic clock/timer/ID overrides for tests. |
| `onAttachmentPaste?(payload)` | Optional (P1) | Handles pasted images/files (local temp path or SSH upload) and returns text to insert. |
| `importExternalDraft?(paneId)` | Optional (P1) | Imports an external `$EDITOR` draft into the composer. |

---

## Host Integration Examples (Reference Snippets)

These snippets illustrate how to wire Quick Input into Nex's host files when integrating into the main app.

### 1. Focus Coordination (`src/state/ui.ts`)

Include Quick Input's keyboard focus state in `panesCovered` so `PaneArea`'s focus-tracking effect does not steal focus away from Quick Input during pane switches in Global Pin mode while leaving terminal keyboard untouched when Quick Input is visible but unfocused:

```ts
export const quickInputFocused = signal(false);

export const panesCovered = computed(
  () =>
    overlay() != null ||
    find() != null ||
    quickInputFocused() ||
    (!settings().onboarded && !onboardingLeaving()),
);
```

### 2. Settings Toggle (`src/state/settings.ts`)

Add an independent feature toggle (and optional preferences) to `Settings`:

```ts
// Inside Settings interface & defaults:
quickInputEnabled: boolean; // default: true
```

### 3. Controller Bootstrap & Mounting (`App.tsx`)

Create the host adapter and controller once, sync its lifecycle with the setting toggle, and mount `<QuickInputPanel />` below `<PaneArea />`:

```tsx
import { Storage, effect, cleanup } from "nsh";
import { Nex } from "nex-native";
import {
  QuickInputPanel,
  createNexQuickInputHost,
  createQuickInputController,
} from "./src/extensions/quick-input";
import { focusedPaneId, model, onPaneEvent, status } from "./src/nex/client";
import * as A from "./src/nex/actions";
import { quickInputFocused, terminalRef } from "./src/state/ui";
import { settings } from "./src/state/settings";

const stateListeners = new Set<() => void>();

const quickInputHost = createNexQuickInputHost({
  getModel: () => model(),
  getStatus: () => status(),
  getFocusedPaneId: () => focusedPaneId(),
  subscribeStateChanges: (listener) => {
    stateListeners.add(listener);
    return () => {
      stateListeners.delete(listener);
    };
  },
  subscribePaneEvents: (listener) => onPaneEvent(listener),
  getTerminalRef: (paneId) => terminalRef(paneId),
  sendRawText: (paneId, text) => Nex.sendText(paneId, text),
  acknowledgeAgentState: (paneId) => void A.markSeen(paneId),
  onFocusChange: (focused) => quickInputFocused.set(focused),
  storage: Storage,
});

export const quickInput = createQuickInputController(quickInputHost);

// Inside Workspace() / app startup (single root effect prevents leaks across disable/re-enable):
effect(() => {
  model();
  status();
  focusedPaneId();
  for (const listener of [...stateListeners]) listener();
});
effect(() => {
  if (settings().quickInputEnabled) {
    void quickInput.enable();
  } else {
    quickInput.disable();
  }
});
cleanup(() => {
  stateListeners.clear();
  quickInput.dispose();
});

// Inside Workspace JSX below <PaneArea />:
<QuickInputPanel controller={quickInput} compact={compactPanes()} />
```

### 4. Commands & Application Menu (`src/state/commands.ts`, `src/state/appMenu.ts`)

Register the controller's command descriptors directly into `commands` and expose them in `appMenu.ts`:

```ts
// src/state/commands.ts
import { quickInput } from "../../App";

export const commands: Command[] = [
  // ...existing commands...
  ...quickInput.getCommandDescriptors().map((desc) => ({
    id: desc.id,
    title: desc.title,
    group: desc.group,
    mac: desc.mac ? [...desc.mac] : undefined,
    other: desc.other ? [...desc.other] : undefined,
    palette: desc.palette,
    keywords: desc.keywords,
    enabled: desc.enabled,
    run: desc.run,
  })),
];
```

```ts
// src/state/appMenu.ts (inside Pane or View submenu)
cmd("quickInput.toggle"),
cmd("quickInput.history"),
cmd("quickInput.togglePin", { checked: quickInput.pinned() }),
```

---

## Currently Unintegrated / Missing Host Runtime APIs

The following host capabilities do not yet exist in `nex/main` (or are partially absent in `nex/remote-runtime`) and are explicitly abstracted behind `QuickInputHost` with mock test coverage:

1. **Generation-Checked Interactive PTY Input & Bracketed Paste for Unmounted Panes**:
   - `ClientMsg::Input` currently sends `{ pane, data }` without a server-side `generation` fence, and libghostty bracketed paste (`ref.paste`) is only exposed on mounted `NexTerminalRef` instances.
   - `createNexQuickInputHost()` compensates in JS by re-checking `verifyTargetBindingSnapshot()` before paste AND after the pre-Enter settle delay before sending `"\r"`, falling back to `Nex.sendText` for unmounted panes. When the server adds generation-fenced bracketed paste RPCs, swap `deliverText` inside `hostAdapter.ts`.
2. **PTY Password / No-Echo / Secure Input Detection**:
   - Neither `nex/main` nor `nex/remote-runtime` currently surfaces `termios` (`ICANON && !ECHO`) or libghostty password-prompt state in `PaneInfo`.
   - Quick Input exposes `QuickInputHost.isPasswordInput?(paneId)` plus `PaneSnapshot.isPasswordInput` so the guard activates immediately once the runtime exposes PTY echo state.
3. **Structured Agent Lifecycle Events (`eventId`, `agentId`, `agentEpoch`, `turnId`, `activeSubagents`, `restoring`, `tier`)**:
   - Nex currently emits coarse `PaneEvent` `activity` (`Idle | Working | Blocked | Error | Done`) and `exited` events without unique event/turn IDs, authority tiers (`osc7501` / `hook` / `detector`), subagent counts, or hydration flags.
   - `createNexQuickInputHost()` translates existing `PaneEvent`s into normalized `AgentLifecycleEvent`s with monotonic IDs and program-change epochs. When structured OMG agent events land in `nex-core`, wire them straight into `subscribeAgentEvents`.
4. **Foreground Agent Process Verification**:
   - `QuickInputHost.verifyAgentForeground?(paneId, expectedAgentId)` is optional today because Nex does not yet expose local/remote foreground PGID agent classification (`LocalAgentProcessDetector`).
5. **Host Wiring (`App.tsx`, `commands.ts`, `appMenu.ts`, `settings.ts`, `src/state/ui.ts`)**:
   - Intentionally left untouched in this extension slice; use the snippets above during host integration.

---

## P1 Extensibility Notes

The frozen contract in `types.ts` already reserves clean extension seams for P1 features without breaking P0 callers:

- **Image & File Attachments (`QuickInputHost.onAttachmentPaste`)**:
  - `QuickInputComposer` can forward native `<Input onPaste>` (`PasteEvent.files` / `PasteEvent.uris`) as a `QuickInputAttachmentPayload` to `host.onAttachmentPaste(payload)`.
  - Local panes can write temp PNG paths; SSH panes can run remote upload (`SSHImagePasteTransfer`) and return the inserted remote path string via `controller.insertTextIntoDraft()`.
- **External `$EDITOR` Draft Bridge (`QuickInputHost.importExternalDraft`)**:
  - Allows importing an active external editor draft into the composer for a specific pane (`paneId`) with `"external-draft-imported"` feedback notice.
- **Tab Inbox / Activity Integration**:
  - Host sidebar/inbox views can observe `controller.allQueues()` and `controller.draftText()` reactively via NSH signals to highlight panes with pending drafts or queued prompts.
