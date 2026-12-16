# Plugin Capability Audit

Audit date: 2026-12-09

Developer-facing status, protocol reference, and maintenance rules live in
[`PLUGIN_DEVELOPMENT.md`](PLUGIN_DEVELOPMENT.md). This matrix and that guide
must change together when implementation status changes.

Status vocabulary:

- **Done**: connected to the running app and covered by behavioral tests.
- **Partial**: useful implementation exists, but at least one production path is absent.
- **Stub**: type/capability name exists without an operational implementation.
- **Design only**: documented contract with no runtime implementation.
- **Missing**: no implementation.

## Capability Matrix

| Capability | Status | Implementation / Gap |
| --- | --- | --- |
| Discover plugins | Missing | No runtime discovery/registry loader; `PluginInstallationManager` only scans installed directories under Application Support `Plugins/`. |
| Load manifest | Partial | `PluginManifest` is Codable with v2 `PluginCapability` (plus legacy v1 name decoding); no runtime loader launches external plugins yet. |
| Enable/disable | Partial | `PluginInstallationManager` persists disabled IDs and exposes enable/disable storage operations; no external runtime lifecycle action yet. |
| Persist plugin state | Missing | Status entries are intentionally ephemeral; per-instance `omg.state` storage is planned with `omg-lua`. |
| Plugin settings | Stub | `PluginSettingDescriptor` defines safe data types; no contribution registry or renderer is connected (`settingsContribution` deferred). |
| Control Plane v2 (`events`, `api.*`, `$/cancel`) | Done | NDJSON JSON-RPC 2.0 on `control/v1.sock` supports `client.hello`/`ready`/`bye`, `LOCAL_PEERPID`, bounded send queues with coalescing/`events.overflow`, `events.subscribe`/`unsubscribe`/`snapshot`, `api.list`/`describe`, and v1 compatibility. |
| `actions` (command palette) | Stub | v2 capability is defined; dynamic extension command registry (`action.register`/`invoke`) ships with `omg-lua` (Phase 1). |
| `ui.prompt` (`ui.pick`/`input`/`notify`) | Stub | v2 capability is defined; prompt RPCs ship with `omg-lua` (Phase 1). |
| `slots` (Inspector, Tab icon/metadata, status) | Partial | Host-owned Inspector registry, Tab icon/metadata providers, and `TabActivityStore` exist in-process; external slot RPCs ship in Phase 3. |
| `layer` (floating layers) | Design only | v2 capability is defined; `layerHost` and `TabLayerStack` ship in Phase 4. |
| `topology.write` | Partial | Local control socket supports tab/pane/workspace mutations for same-UID `user` clients; third-party plugin gating and audit log ship in Phase 6. |
| `pane.read` / `pane.write` | Partial | Same-UID `user` CLI supports `pane.read` and `pane.send` (guarded by Secure Input and readonly); per-write confirmation and plugin audit log ship in Phase 6. |
| `process.exec` | Design only | v2 capability is defined; `omg.exec` ships in Phase 1 and separate full-trust plugin confirmation ships in Phase 6. |
| Workspace filesystem | Partial | Shared local/SSH provider boundary and system-SFTP SSH provider exist; external plugin registration and file watching are not connected. |
| Process lifecycle (`omg-lua`) | Missing | Supervised `omg-lua` runtime launch, heartbeat, backoff restart, and atomic reload ship in Phase 1. |
| Protocol versioning | Done | Control Plane v2 (`protocol == 2`) negotiates via `client.hello` with `-32011` on mismatch while keeping un-handshaked v1 clients compatible. |
| Host compatibility | Stub | Manifest `minimumHostVersion` field exists; no semantic-version loader enforcement yet. |
| Permissions/security | Partial | `getpeereid` UID, `LOCAL_PEERPID`, and v2 principal/capability intersection exist on the control socket; third-party Lua sandbox and audit log ship in Phase 6. |
| Documentation | Done | Architecture baseline, extensibility design, this audit, settings docs/schema, and `PLUGIN_DEVELOPMENT.md` document the current boundary and gaps. |

## What Actually Runs Today

The running app owns the normalized `TabActivity` model and validated `TabActivityStore` in `TabActivityModel.swift`. The manifest-driven in-tree Agent Status bridge reduces bounded, process-instance-scoped hook/plugin/TOML/script/title/screen signals per Surface for the bundled Agent roster, including idle identity, working/progress, approval, completion, error, clear, and optional conversation identity. Vertical Tabs aggregate all split activities into one identity icon slot and host-owned status presentation; Horizontal Tabs remain native Ghostty UI. Typed v9 Surface restoration may resume only bundled allowlisted agents locally or through validated SSH replay; manifests and persisted state cannot supply arbitrary commands.

The retired 4-byte length-prefixed plugin wire protocol (`PluginWireCodec`, `PluginWireMessage`, `PluginMessageRouter`) has been removed. All local automation and future extensions converge on Control Plane v2 over the channel-isolated NDJSON JSON-RPC 2.0 socket (`control/v1.sock`). `SSHPlugin` and the Agent hook bridge remain trusted in-tree code using generic workspace/activity boundaries, not installable third-party plugins.

## Stable Extension Boundary

Extensions contribute only declarative data, actions, and events over Control Plane v2:

- event subscriptions (`events`)
- command palette actions (`actions`)
- host-presented prompts (`ui.prompt`)
- Inspector, tab decoration/menu, and status slots (`slots`)
- floating layers (`layer`)

Plugins do not receive `NSView`, `NSWindow`, SwiftUI `View`, `TerminalController`, PTY, or renderer objects. The host validates all data, owns state reduction, and controls presentation.

## Required Next Runtime Block

1. Ship the supervised `omg-lua` runtime (`lua-runtime/`) and `LuaRuntimeSupervisor` for user `init.lua` (Phase 1).
2. Connect the unified key dispatcher (`OMGKeyDispatcher`) for `omg.bind`, sequences, and modes (Phase 2).
3. Connect declarative extension slots (`slot.inspector.*`, `slot.tab.*`, `slot.status.*`) with owner/revision/TTL leases (Phase 3).
4. Add floating layers (`TabLayerStack`) and unified Block abstractions (Phases 4–5).
5. Enable sandboxed third-party Lua plugins with manifest v2, per-plugin `omg-lua` instances, capability confirmation UI, and write audit logging (Phase 6).

A plugin crash or invalid message must terminate/disable only that plugin instance. The terminal Surface, PTY, and app process remain host-owned and are never passed across the boundary.
