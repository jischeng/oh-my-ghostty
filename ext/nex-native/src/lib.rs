//! Rex NSH's native side, imported from `nex-native`:
//!
//! - [`Rex`]: the connection to the Rex server: its model and status as
//!   signals, requests, and the terminals' events;
//! - [`NexTerminal`]: one pane's terminal view.
//!
//! The server, the protocol and the emulation are `nex-core`'s, shared
//! with `nexd`.

mod acp;
mod app_icon;
mod children;
mod disk_access;
mod draw;
mod files;
mod fonts;
mod git_action;
mod keys;
mod launch;
mod omarchy;
mod paint;
mod rows;
mod plugins;
mod stats;
mod store;
mod superkeys;
mod terminal;
mod window;

use nsh_core::JsonValue;
use nsh_core::prelude::*;
use nex_core::proto::Request;

pub use terminal::{NexTerminal, NexTerminalApi, NexTerminalEvent, NexTerminalProps};

/// What the nshm exports to TSX.
#[native_module("nex-native")]
fn native(registry: &mut Registry) {
    registry.register::<NexTerminal>().module::<Nex>().module::<acp::Acp>().module::<stats::Diagnostics>();
}

/// Changes the plugins' files off the engine's thread, then loads them
/// again.
async fn change_plugins(change: impl FnOnce(&std::path::Path) -> Result<(), String> + Send + 'static) -> Result<(), String> {
    // One at a time: each reads plugins.json, changes it and writes it back.
    static ONE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    blocking(move || {
        let _one = ONE.lock().unwrap_or_else(|e| e.into_inner());
        change(&plugins::config_dir())
    })
    .await.map_err(|e| e.to_string())??;
    plugins::reload();
    Ok(())
}

/// The connection to the Rex server that owns this app's sessions.
#[module]
pub struct Nex;

#[module]
impl Nex {
    /// Connects to the local Rex server, starting one when none runs (a
    /// detached `nexd` when installed, so programs outlive the app; else
    /// one inside the app). Resolves once connected or failed; a dropped
    /// connection reconnects by itself.
    pub async fn connect() {
        let s = store::store();
        s.connect().await;
    }

    /// The server's model: sessions, their tabs and layouts, and panes
    /// (`null` until connected). Changes whenever the server's does.
    pub fn model(_cx: &mut ModuleCx) -> Signal<JsonValue> {
        store::store().model
    }

    /// The connection's state: `{ state, message, origin, address,
    /// clientId, server, generation }`.
    pub fn status(_cx: &mut ModuleCx) -> Memo<JsonValue> {
        let s = store::store();
        computed(move || serde_json::to_value(s.status.get()).unwrap_or(JsonValue::Null))
    }

    /// Sends a request (the protocol's `Request`, as JSON: `{ "NewTab": {
    /// "session": 1, "cwd": null, "after": null, "command": null } }`);
    /// resolves with its reply (`"Ok"`, `{ "Tab": [tab, pane] }`, ...).
    /// A request the server refuses rejects with its reason.
    pub async fn request(request: JsonValue) -> Result<JsonValue, String> {
        let request: Request = serde_json::from_value(request).map_err(|e| format!("not a request: {e}"))?;
        let s = store::store();
        match s.request(request).await {
            nex_core::proto::Reply::Error(e) => Err(e),
            reply => Ok(serde_json::to_value(reply).unwrap_or(JsonValue::Null)),
        }
    }

    /// Read only literal aliases and the packaged runtime revision. Never launch SSH.
    pub async fn ssh_host_catalog() -> Result<JsonValue, String> {
        #[cfg(unix)]
        return blocking(|| nex_core::remote::Config::from_env().host_catalog())
            .await.map_err(|e| e.to_string());
        #[cfg(not(unix))]
        Ok(serde_json::json!({ "aliases": [], "status": "unsupported", "revision": null }))
    }

    /// Calls `listener` with each terminal event: `{ type: "bell" |
    /// "notify" | "activity" | "clipboard" | "exited", pane, ... }`.
    pub fn on_event(#[args(event)] listener: Callback<JsonValue>, _cx: &mut ModuleCx) -> Stop {
        let s = store::store();
        let id = s.add_listener(listener);
        Stop::new(move || store::store().remove_listener(id))
    }

    /// Execute a typed Git operation against the exact focused pane.
    pub async fn git_action(target: JsonValue, operation: JsonValue) -> Result<JsonValue, String> {
        git_action::execute(target, operation).await
    }

    /// Sends `text` to `pane`'s program as typed (a command palette's
    /// `cd <path>`, a script's keys).
    pub fn send_text(pane: f64, text: String) {
        store::store_if_ready(|s| s.input(pane as u64, text.into_bytes()));
    }

    /// Whether the process `pid` (a pane's shell) has programs running under
    /// it, in front or in the background.
    pub fn has_children(pid: f64) -> bool {
        children::has_children(pid as u32)
    }

    /// Takes the Super (Windows key) shortcuts in `keystrokes`
    /// (`["super+enter", "super+shift+left"]`) on Windows while a window of
    /// the app is in front, before the shell does, and calls `listener` with
    /// the keystroke as given at each press. Later calls replace the list;
    /// the returned function stops it. On Linux a non-empty list asks the
    /// Wayland compositor (Omarchy's Hyprland) to pass all its shortcuts to
    /// a focused window of the app, where the keymap's bindings take them,
    /// and an empty one gives them back; `listener` is not called and the
    /// returned function does nothing there. Elsewhere it takes nothing.
    pub fn capture_super_keys(keystrokes: JsonValue, #[args(keystroke)] listener: Callback<String>, _cx: &mut ModuleCx) -> Stop {
        let keys: Vec<String> = serde_json::from_value(keystrokes).unwrap_or_default();
        superkeys::set_taken(&keys);
        #[cfg(windows)]
        {
            use futures_util::StreamExt;
            let (tx, mut rx) = futures_channel::mpsc::unbounded::<String>();
            superkeys::start(tx);
            spawn(async move {
                while let Some(k) = rx.next().await {
                    listener.post(k);
                }
            });
        }
        // The JS stop runs as soon as the call's owner goes, which can be
        // at once: Linux follows the last list instead, an empty one gives
        // the shortcuts back.
        #[cfg(target_os = "linux")]
        superkeys::want_inhibited(!keys.is_empty());
        #[cfg(target_os = "linux")]
        spawn(async move {
            let _ = run_on_main_thread(superkeys::apply_inhibited).await;
        });
        #[cfg(not(windows))]
        let _ = listener;
        Stop::new(|| superkeys::set_taken(&[]))
    }

    /// Makes `png` the app's icon while it runs: every open window's on
    /// Windows (call again as a window opens), the Dock's on macOS; nothing
    /// elsewhere. Rejects when it isn't a PNG or no window took it.
    pub async fn set_app_icon(png: Vec<u8>) -> Result<(), String> {
        run_on_main_thread(move || app_icon::set(&png)).await.map_err(|e| format!("{e:?}"))?
    }

    /// Configures a secondary macOS window (matched by title prefix, e.g.
    /// `"Settings"`) as a fullscreen-auxiliary window (`MoveToActiveSpace |
    /// FullScreenAuxiliary | FullScreenDisallowsTiling`, tabbing disallowed,
    /// zoom button disabled) so opening it over a macOS Full Screen Space
    /// floats cleanly without spawning a new Full Screen Space or bleeding
    /// onto other Spaces. Returns `false` off macOS or when no window matches.
    pub async fn configure_auxiliary_window(title_prefix: String) -> bool {
        run_on_main_thread(move || window::configure_auxiliary(&title_prefix))
            .await
            .unwrap_or(false)
    }

    /// Demo mode's scene player (`nex-demo`): `NEX_DEMO`'s path, or null
    /// outside demo mode (scripts/demo.sh and demo.ps1 set it).
    pub fn demo() -> Option<String> {
        std::env::var("NEX_DEMO").ok().filter(|p| !p.is_empty())
    }

    /// Loads the Rex plugins (`~/.config/omg-nex-dev/init.lua`, which requires
    /// what's in `plugins/`) on a thread of their own, or reloads them, and
    /// calls `listener` with their events: `{ type: "state", configDir,
    /// init, plugins, actions, binds, errors }` after each load, `{ type:
    /// "host", id, kind, params }` for what only the app can do (answer with
    /// `pluginReply`), `{ type: "error", action, message }` and `{ type:
    /// "log", level, message }`.
    pub fn start_plugins(#[args(event)] listener: Callback<JsonValue>, _cx: &mut ModuleCx) -> Stop {
        use futures_util::StreamExt;
        let (tx, mut rx) = futures_channel::mpsc::unbounded::<JsonValue>();
        plugins::start(tx);
        let task = spawn(async move {
            while let Some(e) = rx.next().await {
                listener.post(e);
            }
        });
        Stop::new(move || drop(task))
    }

    /// Calls `listener` with the Omarchy system theme (`{ name, appearance,
    /// background, foreground, cursor, cursorText, selection, selectionText,
    /// ansi }`, or null where there is none) now and each time `omarchy
    /// theme set` changes it, until the returned function is called.
    pub fn watch_omarchy_theme(#[args(theme)] listener: Callback<JsonValue>, _cx: &mut ModuleCx) -> Stop {
        use futures_util::StreamExt;
        use std::sync::Arc;
        use std::sync::atomic::{AtomicBool, Ordering};
        let stop = Arc::new(AtomicBool::new(false));
        let (tx, mut rx) = futures_channel::mpsc::unbounded::<JsonValue>();
        omarchy::watch(stop.clone(), move |t| tx.unbounded_send(t).is_ok());
        let task = spawn(async move {
            while let Some(t) = rx.next().await {
                listener.post(t);
            }
        });
        Stop::new(move || {
            stop.store(true, Ordering::Relaxed);
            drop(task);
        })
    }

    /// Loads the plugins again (after editing init.lua).
    pub fn reload_plugins() {
        plugins::reload();
    }

    /// Downloads plugin `id` from the GitHub repository `repository`
    /// (`owner/repo`) and loads it, or updates it. `entry` is the plugin's
    /// Lua file where the repository has no init.lua.
    pub async fn install_plugin(id: String, repository: String, entry: Option<String>) -> Result<(), String> {
        let response = fetch(format!("https://codeload.github.com/{repository}/tar.gz/HEAD")).await.map_err(|e| format!("could not reach GitHub: {e}"))?;
        if !response.ok() {
            return Err(format!("GitHub answered {} for {repository}", response.status()));
        }
        change_plugins(move |dir| {
            let package = plugins::manage::Package { id: &id, repository: &repository, entry: entry.as_deref(), archive: &response.body };
            plugins::manage::install(dir, &package)
        })
        .await
    }

    /// The commit the repository `owner/repo` is at now.
    pub async fn latest_plugin_commit(repository: String) -> Result<String, String> {
        let response = fetch(format!("https://github.com/{repository}.git/info/refs?service=git-upload-pack")).await.map_err(|e| e.to_string())?;
        plugins::manage::head_commit(&response.body).ok_or_else(|| format!("GitHub answered {} for {repository}", response.status()))
    }

    /// Deletes a plugin `installPlugin` installed.
    pub async fn remove_plugin(id: String) -> Result<(), String> {
        change_plugins(move |dir| plugins::manage::remove(dir, &id)).await
    }

    /// Turns a plugin in plugins/ on or off.
    pub async fn set_plugin_enabled(id: String, enabled: bool) -> Result<(), String> {
        change_plugins(move |dir| plugins::manage::set_enabled(dir, &id, enabled)).await
    }

    /// Sets what the plugin's `setup` is called with (an object).
    pub async fn set_plugin_options(id: String, options: JsonValue) -> Result<(), String> {
        let JsonValue::Object(options) = options else { return Err("options are an object".into()) };
        change_plugins(move |dir| plugins::manage::set_options(dir, &id, options)).await
    }

    /// Whether the macOS Keychain has an item for `service`, where plugins
    /// look for their API keys. It never reads the key.
    pub async fn has_plugin_secret(service: String) -> bool {
        blocking(move || plugins::secret::exists(&service)).await.unwrap_or(false)
    }

    /// Saves `secret` as the Keychain's item for `service`.
    pub async fn set_plugin_secret(service: String, secret: String) -> Result<(), String> {
        blocking(move || plugins::secret::save(&service, &secret, None)).await.map_err(|e| e.to_string())?
    }

    /// Only the built-in AI Rename namespace has a read API. Never expose
    /// a general Keychain getter to the plugin host.
    pub async fn ai_rename_key(id: String) -> Result<Option<String>, String> {
        blocking(move || plugins::secret::rename_key(&id, None)).await.map_err(|e| e.to_string())?
    }

    /// Null removes this endpoint's key.
    pub async fn set_ai_rename_key(id: String, key: Option<String>) -> Result<(), String> {
        blocking(move || plugins::secret::set_rename_key(&id, key.as_deref(), None)).await.map_err(|e| e.to_string())?
    }

    /// Runs plugin action `name` with `ctx` (`{ session_id, window_id,
    /// block_id }`); a failure arrives as an `error` event.
    pub fn run_plugin_action(name: String, ctx: JsonValue) {
        plugins::run(name, ctx, JsonValue::Object(Default::default()));
    }

    /// The text of `pane` (scrollback and screen, soft wraps joined), or
    /// null for a pane this window has not shown.
    pub fn pane_text(pane: f64) -> Option<String> {
        let mut text = None;
        store::store_if_ready(|s| text = s.text_of(pane as u64));
        text
    }

    /// Sends a Rex event (`terminal.title_changed`, …) to the plugins'
    /// `rex.on` handlers. `ctx` is `{ session_id, window_id, block_id }`.
    pub fn plugin_event(name: String, ctx: JsonValue, data: JsonValue) {
        plugins::event(name, ctx, data);
    }

    /// Answers host call `id`: `{ value }`, or `{ error }` (`"cancelled"`
    /// when the person backed out).
    pub fn plugin_reply(id: f64, answer: JsonValue) {
        plugins::reply(id as u64, answer);
    }

    /// What the command line asks this window to open (see `launch`):
    /// `{ command, cwd, title }`, or null for the usual window.
    pub fn launch() -> Option<JsonValue> {
        let l = launch::take();
        if l.is_empty() { None } else { serde_json::to_value(&l).ok() }
    }

    /// Ends the app: a window opened to run one program closes with it.
    pub fn quit() {
        std::process::exit(0);
    }

    /// This build's version.
    pub fn version() -> String {
        option_env!("NEX_VERSION").unwrap_or(env!("CARGO_PKG_VERSION")).to_owned()
    }

    /// Whether the app has Full Disk Access (see `disk_access`): null off
    /// macOS.
    pub fn full_disk_access() -> Option<bool> {
        disk_access::granted()
    }

    /// The folder only a process with Full Disk Access can list, for asking
    /// the server whether it has it: null off macOS.
    pub fn full_disk_access_probe() -> Option<String> {
        disk_access::probe_dir().map(|p| p.to_string_lossy().into_owned())
    }

    /// Teaches coding agents to use `omg` (see `nex_core::agents`): `action`
    /// is `status`, `setup` or `remove`. Answers `{ installed, partly,
    /// changed, error }`: `installed` when every agent has the skill and
    /// its hook, `partly` when some do.
    pub fn agent_integration(action: String) -> JsonValue {
        use nex_core::agents;
        let Some(dirs) = agents::AgentDirs::current() else {
            return serde_json::json!({ "installed": false, "partly": false, "changed": [], "error": "no home folder" });
        };
        let outcome = match action.as_str() {
            "setup" => agents::setup(&dirs),
            "remove" => agents::remove(&dirs),
            _ => Ok(Vec::new()),
        };
        let status = agents::status(&dirs);
        let (changed, error) = match outcome {
            Ok(c) => (c, None),
            Err(e) => (Vec::new(), Some(e)),
        };
        serde_json::json!({
            "installed": status.iter().all(|s| s.installed()),
            "partly": status.iter().any(|s| s.skill || s.hook == Some(true)),
            "changed": changed,
            "error": error,
        })
    }

    /// Where `nexd` was found, or null when the app runs its own server.
    pub fn server_binary() -> Option<String> {
        nex_core::client::find_server_binary().map(|p| p.to_string_lossy().into_owned())
    }

    /// The shells installed here, as JSON: `[{ id, name, command }]`.
    pub fn shells() -> String {
        serde_json::to_string(&nex_core::server::available_shells()).unwrap_or_else(|_| "[]".into())
    }

    /// A typed command line's arguments, as JSON (`["bash", "--login"]`):
    /// double quotes group, as on Windows.
    pub fn split_command(line: String) -> String {
        serde_json::to_string(&nex_core::shells::split_command_line(&line)).unwrap_or_else(|_| "[]".into())
    }

    /// The font families installed here, sorted, without hidden ones;
    /// empty when they cannot be read.
    pub fn font_families() -> Vec<String> {
        fonts::installed_families()
    }

    /// The monospaced font families installed here, sorted, without hidden
    /// ones; empty when they cannot be read.
    pub fn monospaced_font_families() -> Vec<String> {
        fonts::installed_monospaced_families()
    }

    /// The machine's name.
    pub fn host_name() -> String {
        std::env::var("COMPUTERNAME")
            .or_else(|_| std::env::var("HOSTNAME"))
            .unwrap_or_else(|_| "localhost".into())
    }

    /// The user's name.
    pub fn user_name() -> String {
        std::env::var("USERNAME").or_else(|_| std::env::var("USER")).unwrap_or_default()
    }
}
