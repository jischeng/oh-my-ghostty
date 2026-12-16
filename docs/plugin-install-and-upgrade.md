# Third-Party Plugin Installation, Upgrade, Rollback, and Verification Design

- Status: Phase 6 Design Specification
- Scope: Third-party Lua plugins running in supervised `omg-lua --instance plugin:<id>` sandboxes on macOS
- Related: [OMG Lua Extensibility Design](omg-extensibility-design.md) (Sections 6.3, 6.6, 6.8, 8.1, 10.2, 13, 15 Phase 6), [OMG Plugin Development](PLUGIN_DEVELOPMENT.md)

## 1. Security Model and Principles

Third-party extensions in OMG are **Lua 5.1 source packages** executed inside per-plugin supervised `omg-lua` instances (`Contents/Resources/bin/omg-lua`). OMG does **not** load arbitrary third-party native executables, dylibs, or Lua C modules.

Key invariants:

1. **Channel isolation**: Release, Dev, Dev Workspace, and Dev PTY channels use separate Application Support roots and never share installed plugins, grants, state files, or audit logs.
2. **Least privilege by intersection**: At `client.hello`, the host computes `granted = requested ∩ manifest.capabilities ∩ user_approved_capabilities` and binds the connection to `principal = { kind: "plugin", id: "<plugin-id>" }` via a one-time host token and `LOCAL_PEERPID`. Capabilities can never be expanded at runtime.
3. **Defense in depth**: `omg-lua` enforces a strict Lua 5.1 sandbox (64 MiB memory cap, 200 ms CPU slice, no `io`/`debug`/`dofile`/`loadfile`/`package.loadlib`/`package.cpath`, `os` restricted to `clock`/`time`/`date`/`difftime`, canonicalized `require` confined to `<plugin-dir>` and bundled `<resources-lua>`, `omg.bind`/`omg.unbind` blocked, `omg.exec` gated on `process.exec` grant), while the macOS host independently enforces capability checks and writes an audit log for mutating operations.
4. **Explicit escalation on upgrades**: Upgrading a plugin never silently grants newly added capabilities. Capability additions require explicit user re-confirmation; adding `process.exec` always requires a standalone full-trust confirmation.
5. **Atomic swap and rollback**: Installs and upgrades stage into a private directory, validate before activation, preserve user data in `PluginData/<id>/`, and automatically roll back if the new version fails to reach `client.ready`.

## 2. On-Disk Storage Layout

Each OMG channel owns an isolated root under `~/Library/Application Support/<channel>/`:

```text
~/Library/Application Support/<channel>/
├── Plugins/
│   ├── <plugin-id>/               # Active plugin package (read-only to plugin)
│   │   ├── manifest.json          # Manifest v2
│   │   ├── init.lua               # Entry script (or manifest.entry)
│   │   └── ...                    # Additional .lua modules
│   ├── .staging/                  # Private 0700 staging area for install/upgrade
│   ├── .backup/                   # Retained previous version for rollback
│   ├── grants.json                # 0600 persisted user capability grants + key pin
│   └── disabled.json              # 0600 disabled plugin IDs + crash-disable reasons
├── PluginData/
│   └── <plugin-id>/               # Persistent plugin data (preserved on upgrade)
├── lua/
│   └── state/
│       └── plugin_<sanitized_id>.json  # 0600 omg.state KV store (max 1 MiB)
└── extensions/
    └── audit.log                  # 0600 size-rotated audit log of plugin writes
```

## 3. Manifest v2 Contract

Every third-party plugin package must contain a root `manifest.json` conforming to Manifest v2:

```json
{
  "id": "com.example.ports",
  "version": "1.2.0",
  "entry": "init.lua",
  "protocol": 2,
  "capabilities": ["events", "actions", "slots"],
  "minimum_host_version": "0.30.0",
  "suggested_bindings": [
    { "key": "cmd+shift+k", "action": "com.example.ports.show" }
  ]
}
```

### Validation Rules

| Field                  | Validation                                                                                      |
| ---------------------- | ----------------------------------------------------------------------------------------------- |
| `id`                   | Required reverse-DNS identifier (`^[a-z0-9][a-z0-9._-]{1,63}$`), no `..` or path separators     |
| `version`              | Required strict SemVer (`MAJOR.MINOR.PATCH`, optional pre-release)                              |
| `entry`                | Required relative `.lua` path inside `<plugin-dir>`; canonicalized to prevent `..` or symlinks  |
| `protocol`             | Must equal `2`                                                                                  |
| `capabilities`         | Array of known Control Plane v2 capability names (unknown names fail validation)                |
| `minimum_host_version` | Optional SemVer floor; install/upgrade fails if current OMG host version is lower               |
| `suggested_bindings`   | Optional advisory key/action pairs; never auto-bound (users adopt them in `init.lua`/Settings)  |

Action names registered by the plugin via `omg.action` are automatically prefixed with `<plugin-id>.` if not already prefixed. Calls to `omg.bind`, `omg.unbind`, and `omg.mode` are rejected with `capability_denied`.

## 4. Signature Verification Flow

Signed plugin packages distribute a detached Ed25519 signature (`<archive>.sig`) and publisher public key metadata (or trusted registry key ID) covering the canonical archive SHA-256 digest and `manifest.json` content.

```mermaid
flowchart TD
  A[Receive package] --> B[Stage and extract safely]
  B --> C[Validate manifest v2]
  C --> D{Signature present}
  D -->|Yes| E[Verify Ed25519 digest]
  E --> F{Valid and key matches}
  F -->|No| X[Reject package]
  F -->|Yes| G[Capability review]
  D -->|No| H{Local dev install}
  H -->|No| X
  H -->|Yes| I[Show unsigned warning]
  I --> G
```

Verification rules:

1. **Archive safety first**: Before parsing code, extraction rejects absolute paths, `..` traversal, symlinks pointing outside the staging root, device/FIFO entries, binary Lua bytecode (leading `0x1B`), and archives exceeding the package size limit.
2. **Cryptographic verification**: Verify the Ed25519 signature against the archive SHA-256 digest and manifest `id`/`version`.
3. **Key continuity (TOFU / pinned publisher key)**: When upgrading an already-installed signed plugin, the signing key fingerprint must match the key pinned in `grants.json`. A key rotation or downgrade from signed to unsigned aborts automatic upgrade and requires explicit user re-verification.
4. **Local development installs**: Installing an unsigned local directory (e.g., from disk during plugin authoring) is permitted only through an explicit local-install path that displays an **Unsigned Local Plugin** banner and records `trust: "local_unsigned"` in `grants.json`.

## 5. Installation Flow and Capability Consent

1. **Stage & validate**: Copy or extract package into `Plugins/.staging/<id>-<uuid>/`, run archive safety checks, validate `manifest.json`, check `minimum_host_version`, and run signature verification.
2. **Risk-tiered capability review**: Present all requested capabilities grouped by risk:
   - **Low risk**: `events`, `actions`, `ui.prompt`, `slots`
   - **Medium risk**: `layer`, `topology.write`
   - **High risk**: `pane.read` (default deny; blocked during Secure Input/read-only), `pane.write` (requires per-write confirmation)
   - **Full trust**: `process.exec`
3. **Standalone `process.exec` full-trust confirmation**:
   - Because any child process spawned by `omg.exec` runs with the user's UID and can invoke the local `omg` CLI or access user files directly, `process.exec` is **equivalent to full user trust**.
   - The UI **must never** pre-select `process.exec` or bundle it into a "Grant All" toggle.
   - Granting `process.exec` requires a separate, explicit confirmation step stating that the plugin can execute arbitrary local commands with the user's permissions and bypass capability restrictions.
   - If the user declines `process.exec` (or other optional capabilities), the plugin may still be installed with the reduced grant set; `omg.exec` / `omg.exec.start` will return `capability_denied` at runtime.
4. **Commit & launch**:
   - Atomically move `Plugins/.staging/<id>-<uuid>/` to `Plugins/<id>/`.
   - Create `PluginData/<id>/` (`0700`) if absent.
   - Persist granted capabilities, version, digest, and signing key fingerprint in `grants.json` (`0600`).
   - Launch `omg-lua serve --socket <sock> --config <plugin-dir>/<entry> --instance plugin:<id> --plugin-dir <plugin-dir> --generation <N> --token <one-time-token> --state-dir <state-dir> --resources-lua <res-lua>`.
   - Wait for `client.hello` (verifying token and `LOCAL_PEERPID`) and `client.ready`.

## 6. Upgrade Flow and Capability Diff Re-Confirmation

Upgrading `<plugin-id>` from version `V1` to `V2`:

1. **Stage & verify**: Stage `V2` in `Plugins/.staging/<id>-<V2>/`, validate manifest v2, verify `minimum_host_version`, and enforce publisher key continuity.
2. **Compute capability diff**:
   - `removed = V1.granted - V2.capabilities` → immediately revoked on activation.
   - `retained = V1.granted ∩ V2.capabilities` → preserved without re-prompting.
   - `added = V2.capabilities - V1.granted` → requires explicit user approval.
3. **Re-confirmation gate**:
   - If `added` is empty: proceed directly to atomic swap.
   - If `added` is non-empty: pause the upgrade in a **Pending Approval** state and display the capability diff (`+ added`, `- removed`, `= retained`).
   - If `added` includes `process.exec`, display the standalone **Full-Trust Warning** confirmation dialog before enabling `process.exec`.
   - If the user rejects the added capabilities, either cancel the upgrade (keeping `V1` running) or activate `V2` with `retained` capabilities only.
4. **Atomic swap & generation handoff**:
   - Move `Plugins/<id>/` to `Plugins/.backup/<id>-<V1>/`.
   - Move `Plugins/.staging/<id>-<V2>/` to `Plugins/<id>/`.
   - Update `grants.json` with a backup of `V1`'s grant record.
   - Start the new `omg-lua` instance with `generation = N + 1`.
   - Once the new instance sends `client.ready { generation: N + 1 }`, atomically commit its actions and extension slots and terminate the old `V1` instance.
   - `PluginData/<id>/` and `plugin_<sanitized_id>.json` remain untouched across the upgrade.

## 7. Rollback and Uninstall

### Automatic Rollback on Failed Upgrade

If the newly upgraded `V2` instance fails during startup (syntax error, top-level runtime error, missing `client.ready` before timeout, or immediate crash before `client.ready`):

1. Terminate the failed `V2` process (if still running).
2. Remove the failed `Plugins/<id>/` directory and atomically restore `Plugins/.backup/<id>-<V1>/` back to `Plugins/<id>/`.
3. Restore `V1`'s `grants.json` entry.
4. Keep or restart the `V1` instance so the user's workspace stays functional.
5. Record the failure diagnostic and notify the user with the file/line error.

### Manual Rollback

- While `Plugins/.backup/<id>-<V1>/` exists, the user can trigger rollback from Settings or CLI to restore `V1` and its prior grant snapshot.
- Subsequent successful upgrades replace the previous `.backup` entry after the new generation is healthy.

### Crash Supervision and Isolation

- Each plugin runs in its own `omg-lua` process; a crash or OOM (64 MiB limit) affects only that plugin.
- Supervisor restart backoff: `0.5s × 2^n`, capped at `30s`.
- If a plugin crashes 5 times within 2 minutes, the supervisor marks it disabled in `disabled.json`, revokes its registered actions/slots/layers, and notifies the user. Re-enabling resets the crash counter.

### Uninstall

- Stops the plugin's `omg-lua` instance and revokes all active actions, slots, and temporary layers.
- Deletes `Plugins/<id>/`, any `.backup/<id>-*`, and its `grants.json` entry.
- By default preserves `PluginData/<id>/` and `plugin_<sanitized_id>.json` unless the user explicitly selects **Remove Plugin Data**.

## 8. Audit Logging

All mutating host RPCs performed by a `plugin:<id>` principal (including topology writes, `pane.write`, and layer operations) are appended to:

```text
~/Library/Application Support/<channel>/extensions/audit.log
```

- File mode: `0600` (size-rotated).
- Recorded fields: ISO-8601 timestamp, `plugin_id`, RPC `method`, target identifier (e.g., `pane_id`/`tab_id`/`layer_id`), and payload byte length.
- **No sensitive content**: Terminal text, keystrokes, environment values, and command arguments are never written to `audit.log`.
