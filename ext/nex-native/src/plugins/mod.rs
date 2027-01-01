//! Rex plugins: Lua 5.1 code that adds actions and keys, as in Rex
//! (`~/.config/omg-nex-dev/init.lua`, which `require`s what's in
//! `~/.config/omg-nex-dev/plugins/`). The code runs on a thread of its own, since
//! the `rex` API blocks (a picker returns the choice); what only the app
//! can do (pickers, windows, splits) goes to TSX as a host call and waits
//! for its answer.
//!
//! The plugins installed in Settings need no init.lua: `manage` downloads
//! them and remembers their options, and they load after it.

pub mod manage;
pub mod secret;
pub mod serve;

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use futures_channel::mpsc::UnboundedSender;
use mlua::{DeserializeOptions, Function, Lua, LuaOptions, LuaSerdeExt, SerializeOptions, StdLib, Table, Value};
use serde_json::{Value as Json, json};

const PRELUDE: &str = include_str!("rex.lua");

/// Messages to the plugin thread.
enum Msg {
    Run { name: String, ctx: Json, args: Json },
    /// `rex do <action>`: runs it and answers with what it returned.
    Do { name: String, ctx: Json, args: Json, reply: mpsc::Sender<Result<Json, String>> },
    /// A Rex event (`terminal.title_changed`, …) for `rex.on` handlers.
    Event { name: String, ctx: Json, data: Json },
    Reload,
}

struct Runtime {
    tx: mpsc::Sender<Msg>,
}

static RUNTIME: OnceLock<Mutex<Option<Runtime>>> = OnceLock::new();
static EVENTS: OnceLock<Mutex<Option<UnboundedSender<Json>>>> = OnceLock::new();
static PENDING: OnceLock<Mutex<HashMap<u64, mpsc::Sender<Json>>>> = OnceLock::new();
static NEXT_CALL: AtomicU64 = AtomicU64::new(1);

fn pending() -> &'static Mutex<HashMap<u64, mpsc::Sender<Json>>> {
    PENDING.get_or_init(Default::default)
}

fn emit(event: Json) {
    if let Some(tx) = EVENTS.get_or_init(Default::default).lock().unwrap().as_ref() {
        let _ = tx.unbounded_send(event);
    }
}

/// A preview can isolate OMG's plugins without changing the configuration
/// directory inherited by every shell (notably fish and Starship).
/// Otherwise use `$XDG_CONFIG_HOME/omg-nex-dev`, `~/.config/omg-nex-dev`
/// (macOS too, as Rex's `~/.config/rex`), `%APPDATA%\omg-nex-dev` on Windows.
/// Release builds set `OMG_DATA_DIR_NAME=omg` at compile time.
/// Not `NEX_HOME`: that is where the server keeps its data.
pub fn config_dir() -> PathBuf {
    const NAME: &str = match option_env!("OMG_DATA_DIR_NAME") {
        Some(name) => name,
        None => "omg-nex-dev",
    };
    if let Some(dir) = std::env::var_os("OMG_CONFIG_DIR").map(PathBuf::from).filter(|dir| dir.is_absolute()) {
        return dir;
    }
    if cfg!(windows) {
        if let Ok(d) = std::env::var("APPDATA") {
            return PathBuf::from(d).join(NAME);
        }
    }
    if let Ok(d) = std::env::var("XDG_CONFIG_HOME") {
        if !d.is_empty() {
            return PathBuf::from(d).join(NAME);
        }
    }
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(PathBuf::from).unwrap_or_else(std::env::temp_dir);
    home.join(".config").join(NAME)
}

/// Starts the plugin thread (once) and sends its events to `events`:
/// `{ type: "state", ... }` after each load, `{ type: "host", id, kind,
/// params }` for host calls, `{ type: "error", ... }` and `{ type: "log", ...
/// }`.
pub fn start(events: UnboundedSender<Json>) {
    *EVENTS.get_or_init(Default::default).lock().unwrap() = Some(events);
    let mut rt = RUNTIME.get_or_init(Default::default).lock().unwrap();
    if let Some(rt) = rt.as_ref() {
        let _ = rt.tx.send(Msg::Reload);
        return;
    }
    let (tx, rx) = mpsc::channel();
    std::thread::Builder::new()
        .name("nex-plugins".into())
        .spawn(move || thread_main(rx))
        .expect("plugin thread");
    *rt = Some(Runtime { tx });
    serve::start();
}

fn send(msg: Msg) {
    if let Some(rt) = RUNTIME.get_or_init(Default::default).lock().unwrap().as_ref() {
        let _ = rt.tx.send(msg);
    }
}

/// Loads the plugins again. A call still waiting on the app (an open
/// picker) is answered "cancelled" first, so the reload doesn't wait on it.
pub fn reload() {
    for (_, tx) in pending().lock().unwrap().drain() {
        let _ = tx.send(json!({ "error": "cancelled" }));
    }
    send(Msg::Reload);
}

pub fn run(name: String, ctx: Json, args: Json) {
    send(Msg::Run { name, ctx, args });
}

/// Runs action `name` and waits for what it returns (`rex do`).
///
/// While the plugin thread waits in `rex.exec`, the program it runs may
/// itself run `rex do`: the request then goes to [`NESTED`], which that
/// wait serves, instead of the queue the busy thread would never reach.
pub fn invoke(name: String, ctx: Json, args: Json) -> Result<Json, String> {
    let (reply, rx) = mpsc::channel();
    {
        let mut nested = NESTED.lock().unwrap();
        if nested.depth > 0 {
            nested.queue.push(Msg::Do { name, ctx, args, reply });
        } else {
            drop(nested);
            send(Msg::Do { name, ctx, args, reply });
        }
    }
    rx.recv().unwrap_or_else(|_| Err("OMG's plugins are not running".into()))
}

/// Scripts (`rex do`) waiting for events, each with its own Lua.
type Subscriber = mpsc::Sender<(String, Json, Json)>;
static SUBSCRIBERS: Mutex<Vec<Subscriber>> = Mutex::new(Vec::new());

/// Sends a Rex event to the `rex.on` handlers: init.lua's and running
/// scripts'. `ctx` is `{ session_id, window_id, block_id }`.
pub fn event(name: String, ctx: Json, data: Json) {
    SUBSCRIBERS
        .lock()
        .unwrap()
        .retain(|tx| tx.send((name.clone(), ctx.clone(), data.clone())).is_ok());
    if RUNTIME.get().is_some_and(|rt| rt.lock().unwrap().is_some()) {
        send(Msg::Event { name, ctx, data });
    }
}

/// Events from now on, for a script that listens (`rex.on`); it stops
/// getting them once the receiver is dropped.
fn subscribe() -> mpsc::Receiver<(String, Json, Json)> {
    let (tx, rx) = mpsc::channel();
    SUBSCRIBERS.lock().unwrap().push(tx);
    rx
}

/// Calls the Lua's `rex.on` handlers for an event. A handler's failure is
/// logged; what comes back is a script's `rex.stop`.
fn deliver(lua: &Lua, name: &str, ctx: &Json, data: &Json) -> mlua::Result<()> {
    use nex_core::rexid::ids_as_text;
    let f: Function = lua.globals().get("__nex_event")?;
    f.call::<()>((name, to_lua(lua, &ids_as_text(ctx.clone()))?, to_lua(lua, &ids_as_text(data.clone()))?))
}

/// `rex do` requests that arrive while the plugin thread is in `rex.exec`.
struct Nested {
    /// How many `rex.exec` calls the plugin thread is waiting in.
    depth: usize,
    queue: Vec<Msg>,
}

static NESTED: Mutex<Nested> = Mutex::new(Nested { depth: 0, queue: Vec::new() });

fn is_plugin_thread() -> bool {
    std::thread::current().name() == Some("nex-plugins")
}

/// Runs the `rex do` requests waiting in [`NESTED`] on this Lua.
fn serve_nested(lua: &Lua) {
    let queue = std::mem::take(&mut NESTED.lock().unwrap().queue);
    for msg in queue {
        if let Msg::Do { name, ctx, args, reply } = msg {
            let _ = reply.send(do_action(lua, &name, &ctx, &args));
        }
    }
}

fn do_action(lua: &Lua, name: &str, ctx: &Json, args: &Json) -> Result<Json, String> {
    call_action(lua, name, ctx, args).and_then(|v| from_lua(lua, v)).map_err(|e| message(&e))
}

/// The app's answer to host call `id`: `{ value }` or `{ error }`.
pub fn reply(id: u64, answer: Json) {
    if let Some(tx) = pending().lock().unwrap().remove(&id) {
        let _ = tx.send(answer);
    }
}

/// A Lua with the standard libraries, debug included: plugins tell which
/// plugin registered an action from it, and Rex gives them all of Lua.
fn new_lua() -> Lua {
    // SAFETY: the debug library lets plugin code inspect the stack; it is
    // the person's own code, as trusted as their shell config.
    unsafe { Lua::unsafe_new_with(StdLib::ALL_SAFE | StdLib::DEBUG, LuaOptions::new()) }
}

fn thread_main(rx: mpsc::Receiver<Msg>) {
    loop {
        let lua = new_lua();
        let state = load(&lua);
        emit(state);
        loop {
            match rx.recv() {
                Ok(Msg::Run { name, ctx, args }) => {
                    if let Err(e) = run_action(&lua, &name, &ctx, &args) {
                        emit(json!({ "type": "error", "action": name, "message": message(&e) }));
                    }
                }
                Ok(Msg::Do { name, ctx, args, reply }) => {
                    let _ = reply.send(do_action(&lua, &name, &ctx, &args));
                }
                Ok(Msg::Event { name, ctx, data }) => {
                    if let Err(e) = deliver(&lua, &name, &ctx, &data) {
                        log::warn!("plugins: {name} handler: {}", message(&e));
                    }
                }
                Ok(Msg::Reload) => break,
                Err(_) => return,
            }
        }
    }
}

fn message(e: &mlua::Error) -> String {
    match e {
        mlua::Error::CallbackError { cause, .. } => message(cause),
        // What the person reads: the message, not Lua's stack traceback.
        mlua::Error::RuntimeError(m) => m.split("\nstack traceback:").next().unwrap_or(m).to_owned(),
        e => e.to_string(),
    }
}

fn ser() -> SerializeOptions {
    SerializeOptions::new().serialize_none_to_null(false).serialize_unit_to_null(false)
}

fn de() -> DeserializeOptions {
    DeserializeOptions::new().deny_unsupported_types(false).deny_recursive_tables(false)
}

fn to_lua(lua: &Lua, v: &Json) -> mlua::Result<Value> {
    lua.to_value_with(v, ser())
}

fn from_lua(lua: &Lua, v: Value) -> mlua::Result<Json> {
    lua.from_value_with(v, de())
}

fn run_action(lua: &Lua, name: &str, ctx: &Json, args: &Json) -> mlua::Result<()> {
    call_action(lua, name, ctx, args).map(drop)
}

/// Runs an action and gives back what it returned.
fn call_action(lua: &Lua, name: &str, ctx: &Json, args: &Json) -> mlua::Result<Value> {
    let run: Function = lua.globals().get("__nex_run")?;
    let ctx = nex_core::rexid::ids_as_text(ctx.clone());
    run.call::<Value>((name, to_lua(lua, &ctx)?, to_lua(lua, args)?))
}

/// Sets up `rex`, runs init.lua, loads the plugins Nex manages and reports
/// what they registered.
fn load(lua: &Lua) -> Json {
    let dir = config_dir();
    // Rex plugins keep their files in Rex's config folder beside ours
    // (rex-routines locks `~/.config/rex/routines.json` with a mkdir), which
    // Rex makes on install and a Mac without Rex doesn't have.
    if let Some(parent) = dir.parent() {
        let _ = std::fs::create_dir_all(parent.join("rex"));
    }
    load_from(lua, &dir)
}

fn load_from(lua: &Lua, dir: &std::path::Path) -> Json {
    let init = dir.join("init.lua");
    let mut errors: Vec<String> = Vec::new();
    if let Err(e) = install(lua, dir) {
        errors.push(message(&e));
    } else if init.is_file() {
        let loaded = std::fs::read_to_string(&init)
            .map_err(mlua::Error::external)
            .and_then(|code| lua.load(code).set_name(format!("@{}", init.display())).exec());
        if let Err(e) = loaded {
            errors.push(message(&e));
        }
    }
    let manifest = manage::read(dir).unwrap_or_else(|e| {
        errors.push(e);
        Default::default()
    });
    let plugins: Vec<Json> = installed_plugins(dir)
        .into_iter()
        .map(|id| {
            let entry = manifest.get(&id).cloned().unwrap_or_default();
            // init.lua's own options win: loading it twice would undo them.
            let by_init = is_loaded(lua, &id);
            let error = (entry.enabled && !by_init).then(|| set_up(lua, dir, &id, &entry.options).err().map(|e| message(&e))).flatten();
            json!({
                "id": id,
                "enabled": entry.enabled || by_init,
                "byInit": by_init,
                "options": entry.options,
                "repository": entry.repository,
                "commit": entry.commit,
                "error": error,
            })
        })
        .collect();
    let state = lua
        .globals()
        .get::<Function>("__nex_state")
        .and_then(|f| f.call::<Value>(()))
        .and_then(|v| from_lua(lua, v))
        .unwrap_or_else(|_| json!({}));
    json!({
        "type": "state",
        "configDir": dir.to_string_lossy(),
        "init": init.is_file(),
        "plugins": plugins,
        "actions": state.get("actions").cloned().filter(Json::is_array).unwrap_or_else(|| json!([])),
        "binds": state.get("binds").cloned().filter(Json::is_array).unwrap_or_else(|| json!([])),
        "errors": errors,
    })
}

fn is_loaded(lua: &Lua, id: &str) -> bool {
    let loaded = || lua.globals().get::<Table>("package")?.get::<Table>("loaded")?.get::<Value>(format!("plugins.{id}"));
    loaded().is_ok_and(|v: Value| !v.is_nil())
}

/// `require("plugins.<id>").setup(options, ctx)`. A plugin laid out as
/// Rex plugin managers expect keeps its modules in `lua/` (panes.rex's
/// `require("panes.layout")`), so that folder goes on the path first;
/// `ctx.dir` is the plugin's folder, as those managers pass it. Like
/// theirs, the path is shared: two plugins' same-named modules collide.
fn set_up(lua: &Lua, dir: &std::path::Path, id: &str, options: &serde_json::Map<String, Json>) -> mlua::Result<()> {
    let folder = dir.join("plugins").join(id);
    let modules = folder.join("lua");
    if modules.is_dir() {
        let package: Table = lua.globals().get("package")?;
        let m = modules.to_string_lossy().replace('\\', "/");
        let path: String = package.get("path")?;
        let entry = format!("{m}/?.lua;{m}/?/init.lua;");
        if !path.contains(&entry) {
            package.set("path", format!("{entry}{path}"))?;
        }
    }
    let module: Value = lua.globals().get::<Function>("require")?.call(format!("plugins.{id}"))?;
    if let Value::Table(t) = module {
        if let Some(setup) = t.get::<Option<Function>>("setup")? {
            let ctx = lua.create_table()?;
            ctx.set("dir", folder.to_string_lossy().replace('\\', "/"))?;
            ctx.set("id", id)?;
            setup.call::<()>((to_lua(lua, &Json::Object(options.clone()))?, ctx))?;
        }
    }
    Ok(())
}

/// What's in plugins/: directories and .lua files, by name.
fn installed_plugins(dir: &std::path::Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir.join("plugins"))
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') {
                return None;
            }
            let path = e.path();
            if path.is_dir() {
                Some(name)
            } else {
                name.strip_suffix(".lua").map(str::to_owned)
            }
        })
        .collect();
    names.sort();
    names
}

fn install(lua: &Lua, dir: &std::path::Path) -> mlua::Result<()> {
    // `require("plugins.diffdeck")` finds plugins/diffdeck/init.lua.
    let package: Table = lua.globals().get("package")?;
    let d = dir.to_string_lossy().replace('\\', "/");
    let path: String = package.get("path")?;
    package.set("path", format!("{d}/?.lua;{d}/?/init.lua;{path}"))?;

    let n = lua.create_table()?;
    n.set(
        "log",
        lua.create_function(|_, (level, text): (String, String)| {
            match level.as_str() {
                "error" => log::error!("plugin: {text}"),
                "warn" => log::warn!("plugin: {text}"),
                _ => log::info!("plugin: {text}"),
            }
            emit(json!({ "type": "log", "level": level, "message": text }));
            Ok(())
        })?,
    )?;
    n.set(
        "json_encode",
        lua.create_function(|lua, v: Value| {
            let j = from_lua(lua, v)?;
            serde_json::to_string(&j).map_err(mlua::Error::external)
        })?,
    )?;
    n.set(
        "json_decode",
        lua.create_function(|lua, s: String| {
            let j: Json = serde_json::from_str(&s).map_err(mlua::Error::external)?;
            to_lua(lua, &j)
        })?,
    )?;
    n.set(
        "host",
        lua.create_function(|lua, (kind, params): (String, Value)| {
            let params = from_lua(lua, params)?;
            let answer = nex_core::rexid::ids_as_text(host_call(&kind, params));
            to_lua(lua, &answer)
        })?,
    )?;
    n.set(
        "exec",
        lua.create_function(|lua, (argv, opts): (Value, Value)| {
            let argv = from_lua(lua, argv)?;
            let opts = from_lua(lua, opts)?;
            let r = if is_plugin_thread() {
                NESTED.lock().unwrap().depth += 1;
                let r = exec_polling(&argv, &opts, &mut || serve_nested(lua));
                NESTED.lock().unwrap().depth -= 1;
                // One that came in as the wait ended.
                serve_nested(lua);
                r
            } else {
                exec(&argv, &opts)
            };
            to_lua(lua, &r.map_err(mlua::Error::RuntimeError)?)
        })?,
    )?;
    n.set(
        "now",
        lua.create_function(|_, ()| {
            static T0: OnceLock<Instant> = OnceLock::new();
            Ok(T0.get_or_init(Instant::now).elapsed().as_secs_f64())
        })?,
    )?;
    n.set(
        "sleep",
        lua.create_function(|_, secs: f64| {
            if secs.is_finite() && secs > 0.0 {
                std::thread::sleep(Duration::from_secs_f64(secs.min(86_400.0)));
            }
            Ok(())
        })?,
    )?;
    n.set(
        "invoke",
        lua.create_function(|lua, (name, ctx, args): (String, Value, Value)| {
            let (ctx, args) = (from_lua(lua, ctx)?, from_lua(lua, args)?);
            let r = match invoke(name, ctx, args) {
                Ok(v) => json!({ "value": v }),
                Err(e) => json!({ "error": e }),
            };
            to_lua(lua, &r)
        })?,
    )?;
    n.set(
        "spawn",
        lua.create_function(|lua, (argv, opts): (Value, Value)| {
            let argv = from_lua(lua, argv)?;
            let opts = from_lua(lua, opts)?;
            spawn(&argv, &opts).map_err(mlua::Error::RuntimeError)
        })?,
    )?;
    lua.globals().set("__nex", n)?;
    lua.load(PRELUDE).set_name("@nex/rex.lua").exec()
}

/// Asks the app and waits for its answer (a person may take a while to
/// pick, so up to ten minutes).
fn host_call(kind: &str, params: Json) -> Json {
    let id = NEXT_CALL.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = mpsc::channel();
    pending().lock().unwrap().insert(id, tx);
    emit(json!({ "type": "host", "id": id, "kind": kind, "params": params }));
    match rx.recv_timeout(Duration::from_secs(600)) {
        Ok(answer) => answer,
        Err(_) => {
            pending().lock().unwrap().remove(&id);
            json!({ "error": "timeout" })
        }
    }
}

fn command(argv: &Json, opts: &Json) -> Result<Command, String> {
    let args: Vec<String> = match argv {
        Json::Array(a) => a.iter().map(|v| v.as_str().map(str::to_owned).unwrap_or_else(|| v.to_string())).collect(),
        Json::String(s) if cfg!(windows) => vec!["cmd".into(), "/C".into(), s.clone()],
        Json::String(s) => vec!["/bin/sh".into(), "-c".into(), s.clone()],
        _ => return Err("rex.exec needs a list such as { \"git\", \"status\" }".into()),
    };
    let Some((program, rest)) = args.split_first() else {
        return Err("rex.exec needs a program to run".into());
    };
    let mut cmd = Command::new(program);
    cmd.args(rest);
    // Programs plugins run find Nex's `rex` first, as in a pane, and it
    // talks to Nex: a Rex endpoint or block Nex was started with (from a Rex
    // terminal) is not theirs. With none, `rex` finds Nex's own server.
    if let Some(dir) = serve::rex_dir() {
        cmd.env("PATH", nex_core::paths::path_with_first(dir));
    }
    for name in ["REX_SERVER", "REX_SESSION", "REX_BLOCK"] {
        cmd.env_remove(name);
    }
    if let Some(cwd) = opts.get("cwd").and_then(Json::as_str) {
        cmd.current_dir(cwd);
    }
    if let Some(env) = opts.get("env").and_then(Json::as_object) {
        for (k, v) in env {
            match v {
                Json::Bool(false) | Json::Null => {
                    cmd.env_remove(k);
                }
                Json::String(s) => {
                    cmd.env(k, s);
                }
                v => {
                    cmd.env(k, v.to_string());
                }
            }
        }
    }
    Ok(cmd)
}

/// Starts `argv` and leaves it running (`rex.exec.start` with `detach`):
/// no input, its output dropped, reaped on a thread of its own.
pub fn spawn(argv: &Json, opts: &Json) -> Result<(), String> {
    let mut cmd = command(argv, opts)?;
    cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    let program = cmd.get_program().to_string_lossy().into_owned();
    let mut child = cmd.spawn().map_err(|e| format!("could not run {program}: {e}"))?;
    std::thread::spawn(move || child.wait());
    Ok(())
}

/// Runs `argv` (a list, or a string run by the shell) and waits:
/// `{ ok, code, stdout, stderr }`. Options: `cwd`, `env` (a `false` value
/// unsets), `stdin`, `timeout` (seconds).
pub fn exec(argv: &Json, opts: &Json) -> Result<Json, String> {
    exec_polling(argv, opts, &mut || {})
}

/// [`exec`], calling `poll` while it waits.
fn exec_polling(argv: &Json, opts: &Json, poll: &mut dyn FnMut()) -> Result<Json, String> {
    let mut cmd = command(argv, opts)?;
    cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let program = cmd.get_program().to_string_lossy().into_owned();
    let mut child = cmd.spawn().map_err(|e| format!("could not run {program}: {e}"))?;
    let input = opts.get("stdin").and_then(Json::as_str).unwrap_or("").to_owned();
    let mut stdin = child.stdin.take();
    let feeder = std::thread::spawn(move || {
        if let Some(s) = stdin.as_mut() {
            let _ = s.write_all(input.as_bytes());
        }
    });
    let mut out = child.stdout.take().unwrap();
    let mut err = child.stderr.take().unwrap();
    let reader = std::thread::spawn(move || {
        let mut s = Vec::new();
        let _ = out.read_to_end(&mut s);
        s
    });
    let ereader = std::thread::spawn(move || {
        let mut s = Vec::new();
        let _ = err.read_to_end(&mut s);
        s
    });
    let timeout = opts.get("timeout").and_then(Json::as_f64).map(Duration::from_secs_f64);
    let started = Instant::now();
    let mut timed_out = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break Some(s),
            Ok(None) => {
                if timeout.is_some_and(|t| started.elapsed() >= t) {
                    let _ = child.kill();
                    timed_out = true;
                    break child.wait().ok();
                }
                poll();
                std::thread::sleep(Duration::from_millis(5));
            }
            Err(e) => return Err(e.to_string()),
        }
    };
    let _ = feeder.join();
    let stdout = String::from_utf8_lossy(&reader.join().unwrap_or_default()).into_owned();
    let stderr = String::from_utf8_lossy(&ereader.join().unwrap_or_default()).into_owned();
    let code = status.and_then(|s| s.code());
    Ok(json!({
        "ok": !timed_out && code == Some(0),
        "code": code,
        "stdout": stdout,
        "stderr": if timed_out { format!("{stderr}timed out") } else { stderr },
        "timed_out": timed_out,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loads_managed_plugins_with_their_options() {
        let dir = std::env::temp_dir().join(format!("nex-plugins-load-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let plugin = |id: &str, code: &str| {
            std::fs::create_dir_all(dir.join("plugins").join(id)).unwrap();
            std::fs::write(dir.join("plugins").join(id).join("init.lua"), code).unwrap();
        };
        let greet = |id: &str| format!(r#"return {{ setup = function(o) rex.action{{ name = "{id}", title = "Hi " .. (o.who or "?"), run = function() end }} end }}"#);
        for id in ["on", "off", "mine"] {
            plugin(id, &greet(id));
        }
        plugin("broken", r#"error("no luck", 0)"#);
        std::fs::write(dir.join("init.lua"), r#"require("plugins.mine").setup{ who = "init" }"#).unwrap();
        let options: serde_json::Map<String, Json> = serde_json::from_str(r#"{"who":"Nex"}"#).unwrap();
        for id in ["on", "mine", "broken"] {
            manage::set_options(&dir, id, options.clone()).unwrap();
            manage::set_enabled(&dir, id, true).unwrap();
        }

        let s = load_from(&new_lua(), &dir);
        let _ = std::fs::remove_dir_all(&dir);
        let titles: Vec<_> = s["actions"].as_array().unwrap().iter().map(|a| a["title"].as_str().unwrap()).collect();
        // One that fails doesn't keep the next from loading.
        assert_eq!(titles, ["Hi init", "Hi Nex"]);
        let by = |id: &str| s["plugins"].as_array().unwrap().iter().find(|p| p["id"] == id).unwrap().clone();
        assert_eq!(by("broken")["error"], "no luck");
        assert_eq!(by("mine")["byInit"], true);
        assert_eq!(by("off")["enabled"], false);
        assert_eq!(by("on")["error"], Json::Null);
    }

    /// A plugin in the layout Rex plugin managers expect: its modules in
    /// lua/ (panes.rex, rex-ghq), its folder as setup's ctx.dir
    /// (java-dev-rex-plugins).
    #[test]
    fn loads_plugins_with_a_lua_folder() {
        let dir = std::env::temp_dir().join(format!("nex-plugins-layout-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let root = dir.join("plugins").join("panes-rex");
        std::fs::create_dir_all(root.join("lua").join("panes")).unwrap();
        std::fs::write(root.join("lua").join("panes").join("layout.lua"), r#"return { name = "layout" }"#).unwrap();
        std::fs::write(
            root.join("init.lua"),
            r#"local Layout = require("panes.layout")
               return { setup = function(o, ctx)
                 local mine = ctx.dir:match("plugins/panes%-rex$") and ctx.id == "panes-rex"
                 rex.action{ name = "p", title = Layout.name .. (mine and " here" or " lost"), run = function() end }
               end }"#,
        )
        .unwrap();
        manage::set_enabled(&dir, "panes-rex", true).unwrap();

        let s = load_from(&new_lua(), &dir);
        let _ = std::fs::remove_dir_all(&dir);
        let titles: Vec<_> = s["actions"].as_array().unwrap().iter().map(|a| a["title"].as_str().unwrap()).collect();
        assert_eq!(titles, ["layout here"], "{s}");
    }

    fn lua_with_rex() -> Lua {
        let lua = new_lua();
        install(&lua, std::path::Path::new("/nonexistent")).unwrap();
        lua
    }

    #[test]
    fn registers_actions_and_binds_with_their_plugin() {
        let lua = lua_with_rex();
        lua.load(r#"rex.action{ name = "a", title = "Do A", run = function() end }
                    rex.bind("alt+cmd+g", "a")
                    rex.bind("ctrl+b", function() end)"#)
            .set_name("@/home/x/.config/omg-nex-dev/plugins/diffdeck/init.lua")
            .exec()
            .unwrap();
        let f: Function = lua.globals().get("__nex_state").unwrap();
        let s = from_lua(&lua, f.call::<Value>(()).unwrap()).unwrap();
        assert_eq!(s["actions"][0]["name"], "a");
        assert_eq!(s["actions"][0]["plugin"], "diffdeck");
        assert_eq!(s["actions"][1]["hidden"], true);
        assert_eq!(s["binds"][0]["key"], "alt+cmd+g");
        assert_eq!(s["binds"][1]["action"], "__bind1");
    }

    #[test]
    fn config_dir_is_in_the_home_folder() {
        if cfg!(windows) || std::env::var_os("XDG_CONFIG_HOME").is_some() || std::env::var_os("OMG_CONFIG_DIR").is_some() {
            return;
        }
        let home = PathBuf::from(std::env::var_os("HOME").unwrap());
        assert_eq!(config_dir(), home.join(".config/omg-nex-dev"));
    }

    #[test]
    fn json_round_trips_and_nil_is_absent() {
        let lua = lua_with_rex();
        let ok: bool = lua
            .load(r#"local t = rex.json.decode('{"a":1,"b":null,"c":[1,2]}')
                     return t.a == 1 and t.b == nil and #t.c == 2 and rex.json.encode({x=true}) == '{"x":true}'"#)
            .eval()
            .unwrap();
        assert!(ok);
    }

    #[cfg(unix)]
    #[test]
    fn exec_reports_output_stdin_and_timeout() {
        let lua = lua_with_rex();
        let ok: bool = lua
            .load(r#"local r = rex.exec({ "cat" }, { stdin = "hi" })
                     local t = rex.exec({ "sleep", "5" }, { timeout = 0.2 })
                     local _, err = rex.exec({ "/no/such/program" })
                     return r.ok and r.stdout == "hi" and not t.ok and err ~= nil"#)
            .eval()
            .unwrap();
        assert!(ok);
    }

    #[test]
    fn unsupported_calls_answer_nil_and_a_reason() {
        let lua = lua_with_rex();
        let ok: bool = lua
            .load(r#"local r, err = rex.call("session.swap_blocks", {}) return r == nil and err:find("does not support") ~= nil"#)
            .eval()
            .unwrap();
        assert!(ok);
    }

    #[test]
    fn actions_see_their_args_and_ids_and_can_stop() {
        let lua = lua_with_rex();
        lua.load(r#"rex.action{ name = "a", run = function(ctx, args)
                      seen = { rex.args.x, rex.session_id, rex.block_id }
                      rex.stop()
                      seen = "not stopped"
                    end }
                    rex.action{ name = "b", run = function() return rex.args end }"#)
            .exec()
            .unwrap();
        run_action(&lua, "a", &json!({ "session_id": 4, "block_id": 9 }), &json!({ "x": "y" })).unwrap();
        let ok: bool = lua.load(r#"return seen[1] == "y" and seen[2] == "4" and seen[3] == "9" and rex.args == nil and rex.block_id == nil"#).eval().unwrap();
        assert!(ok);
        // Outside an action there is no client to queue for.
        let ok: bool = lua.load(r#"return not pcall(rex.client.queue, "session.select", {})"#).eval().unwrap();
        assert!(ok);
    }

    #[test]
    fn there_are_no_other_servers() {
        let lua = lua_with_rex();
        let ok: bool = lua.load(r#"local ok, err = pcall(rex.server, "devbox") return not ok and #rex.servers() == 0 and tostring(err):find("devbox") ~= nil"#).eval().unwrap();
        assert!(ok);
    }

    #[cfg(unix)]
    #[test]
    fn exec_start_detached_leaves_it_running() {
        let lua = lua_with_rex();
        let file = std::env::temp_dir().join(format!("nex-detach-{}", std::process::id()));
        let _ = std::fs::remove_file(&file);
        let ok: bool = lua
            .load(format!(r#"local h = rex.exec.start({{ "/bin/sh", "-c", "sleep 0.1; echo hi > {}" }}, {{ detach = true }})
                     return h ~= nil and h:wait().ok"#, file.display()))
            .eval()
            .unwrap();
        assert!(ok);
        let started = Instant::now();
        while !file.exists() && started.elapsed() < Duration::from_secs(5) {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "hi\n");
        let _ = std::fs::remove_file(&file);
    }

    #[test]
    fn layout_block_keeps_its_options() {
        let lua = lua_with_rex();
        let ok: bool = lua
            .load(r#"local b = rex.layout.block{ flavor = "x", options = { command = { "diffdeck" } } }
                     return b.type == "block" and b.options.command[1] == "diffdeck""#)
            .eval()
            .unwrap();
        assert!(ok);
    }
}

#[cfg(test)]
mod catalog_tests {
    //! The catalog's DiffDeck and Linear plugins, loaded as Rex loads them,
    //! with the app's side answered here.
    use super::*;

    /// The app's side is one channel: one test at a time answers it.
    static HOST: Mutex<()> = Mutex::new(());

    const DIFFDECK: &str = include_str!("testdata/diffdeck.lua");
    const LINEAR: &str = include_str!("testdata/linear.lua");
    const DIFFNOTE: &str = include_str!("testdata/diffnote.lua");

    fn load_plugin(lua: &Lua, name: &str, code: &str) {
        let package: Table = lua.globals().get("package").unwrap();
        let preload: Table = package.get("preload").unwrap();
        let f = lua.load(code).set_name(format!("@/cfg/plugins/{name}/init.lua")).into_function().unwrap();
        preload.set(format!("plugins.{name}"), f).unwrap();
    }

    /// Answers host calls on another thread, recording their kinds.
    fn answer_host(answers: Vec<(&'static str, Json)>) -> (std::thread::JoinHandle<Vec<Json>>, ()) {
        let (tx, mut rx) = futures_channel::mpsc::unbounded::<Json>();
        *EVENTS.get_or_init(Default::default).lock().unwrap() = Some(tx);
        let h = std::thread::spawn(move || {
            let mut seen = Vec::new();
            let mut answers = answers.into_iter();
            while let Some((kind, value)) = answers.next() {
                let e = loop {
                    match rx.try_recv() {
                        Ok(e) if e["type"] == "host" => break e,
                        Ok(_) => continue,
                        _ => std::thread::sleep(Duration::from_millis(2)),
                    }
                };
                assert_eq!(e["kind"], kind, "{e}");
                seen.push(e.clone());
                reply(e["id"].as_u64().unwrap(), value);
            }
            seen
        });
        (h, ())
    }

    /// The calls the new plugins make, and what the app is asked.
    #[test]
    fn session_block_and_client_calls_reach_the_app() {
        let _serial = HOST.lock().unwrap_or_else(|e| e.into_inner());
        let lua = new_lua();
        install(&lua, std::path::Path::new("/cfg")).unwrap();
        lua.load(r#"rex.action{ name = "go", run = function(ctx)
                      local view = rex.session.view{}
                      local proc = rex.block.call("com.superlogical.terminal", "process", { block_id = ctx.block_id })
                      local list = rex.call("session.list")
                      local made = rex.call("session.create", { label = "app", initial_windows = { { window_label = "t" } } })
                      rex.session.close_window{ window_id = 2 }
                      rex.client.queue("session.select", { session_id = made.session_id })
                      return view.windows[1].window_id + #list.sessions + #proc.foreground.cwd
                    end }"#)
            .exec()
            .unwrap();
        let (h, _) = answer_host(vec![
            ("view", json!({ "value": { "windows": [{ "window_id": 2 }] } })),
            ("block_method", json!({ "value": { "foreground": { "cwd": "/tmp" } } })),
            ("session_list", json!({ "value": { "sessions": [{ "session_id": 1, "label": "a" }] } })),
            ("session_create", json!({ "value": { "session_id": 5 } })),
            ("close_window", json!({ "value": {} })),
            ("client_queue", json!({ "value": {} })),
        ]);
        run_action(&lua, "go", &json!({ "session_id": 1, "block_id": 7 }), &json!({})).unwrap();
        let seen = h.join().unwrap();
        // Ids reach Lua as text, as Rex gives them.
        assert_eq!(seen[0]["params"]["session_id"], "1", "session filled in");
        assert_eq!(seen[1]["params"]["block_id"], "7");
        assert_eq!(seen[1]["params"]["method"], "process");
        assert_eq!(seen[4]["params"]["session_id"], "1");
        assert_eq!(seen[5]["params"], json!({ "name": "session.select", "args": { "session_id": "5" } }));
    }

    /// `rex ls` and `rex window new` from a plugin are answered by Nex.
    #[test]
    fn the_rex_command_is_answered_by_nex() {
        let _serial = HOST.lock().unwrap_or_else(|e| e.into_inner());
        let lua = new_lua();
        install(&lua, std::path::Path::new("/cfg")).unwrap();
        lua.load(r#"rex.action{ name = "go", run = function()
                      local ls = rex.exec({ "/opt/homebrew/bin/rex", "--autostart", "false", "ls", "--json" })
                      local w = rex.exec({ "rex", "--autostart=false", "window", "new", "-s", "3", "Fix it", "--cwd", "/src", "--json", "--", "sh", "-c", "claude --resume x" })
                      -- The rest go to Nex's rex command (none here), not to the Rex named.
                      -- No rex on PATH, and no pane to close: the test must not reach the host's rex.
                      local bad, why = rex.exec({ "/no/such/dir/rex", "block", "close" }, { env = { PATH = "/nonexistent", REX_BLOCK = false } })
                      result = { rex.json.decode(ls.stdout).sessions[1].label, rex.json.decode(w.stdout).window_id, bad == nil, tostring(why) }
                    end }"#)
            .exec()
            .unwrap();
        let (h, _) = answer_host(vec![
            ("session_list", json!({ "value": { "sessions": [{ "session_id": 3, "label": "src" }] } })),
            ("new_window", json!({ "value": { "window_id": 11, "block_ids": [12] } })),
        ]);
        run_action(&lua, "go", &json!({}), &json!({})).unwrap();
        let seen = h.join().unwrap();
        assert_eq!(seen[1]["params"]["session_id"], 3);
        assert_eq!(seen[1]["params"]["window_label"], "Fix it");
        assert_eq!(seen[1]["params"]["layout"]["options"], json!({ "cwd": "/src", "command": ["sh", "-c", "claude --resume x"] }));
        let ok: bool = lua.load(r#"return result[1] == "src" and result[2] == "11" and result[3] and result[4]:find("could not run rex:") ~= nil"#).eval().unwrap();
        assert!(ok);
    }

    #[test]
    fn diffdeck_and_linear_register_and_diffdeck_asks_to_install() {
        let _serial = HOST.lock().unwrap_or_else(|e| e.into_inner());
        let lua = new_lua();
        install(&lua, std::path::Path::new("/cfg")).unwrap();
        load_plugin(&lua, "diffdeck", DIFFDECK);
        load_plugin(&lua, "linear", LINEAR);
        lua.load(r#"require("plugins.diffdeck").setup{ key = "alt+cmd+g" }
                    require("plugins.linear").setup()"#)
            .set_name("@/cfg/init.lua")
            .exec()
            .unwrap();
        let state = from_lua(&lua, lua.globals().get::<Function>("__nex_state").unwrap().call::<Value>(()).unwrap()).unwrap();
        let names: Vec<_> = state["actions"].as_array().unwrap().iter().map(|a| (a["name"].as_str().unwrap().to_owned(), a["plugin"].as_str().unwrap().to_owned())).collect();
        assert!(names.contains(&("diffdeck_toggle".into(), "diffdeck".into())), "{names:?}");
        assert!(names.contains(&("linear_start".into(), "linear".into())), "{names:?}");
        assert_eq!(state["binds"][0]["key"], "alt+cmd+g");

        // Toggle with no DiffDeck pane open: lists panes, asks the pane's
        // directory, then (diffdeck not installed here) asks how to install
        // — cancelled — so nothing opens.
        let (h, _) = answer_host(vec![
            ("list_blocks", json!({ "value": { "blocks": [{ "block_id": 7, "window_id": 3, "label": null }] } })),
            ("pick", json!({ "error": "cancelled" })),
        ]);
        run_action(&lua, "diffdeck_toggle", &json!({ "session_id": 1, "block_id": 7 }), &json!({})).unwrap();
        let seen = h.join().unwrap();
        assert_eq!(seen[1]["params"]["title"], "DiffDeck is not installed");
    }

    #[test]
    fn diffnote_opens_and_hides_a_floating_layer() {
        let _serial = HOST.lock().unwrap_or_else(|e| e.into_inner());
        let lua = new_lua();
        install(&lua, std::path::Path::new("/cfg")).unwrap();
        load_plugin(&lua, "diffnote", DIFFNOTE);
        lua.load(r#"require("plugins.diffnote").setup{ key = "cmd+shift+r", command = "/usr/bin/true" }"#)
            .set_name("@/cfg/init.lua")
            .exec()
            .unwrap();

        // No diffnote yet: it opens one in a floating layer over the window.
        let tmp = std::env::temp_dir().to_string_lossy().into_owned();
        let (h, _) = answer_host(vec![
            ("list_blocks", json!({ "value": { "blocks": [{ "block_id": 7, "window_id": 3, "label": null }] } })),
            ("view", json!({ "value": { "windows": [{ "window_id": 3, "layers": [{ "layer_id": "tiled-3", "kind": "tiled", "blocks": [{ "block_id": 7 }] }] }] } })),
            ("block_method", json!({ "value": { "foreground": { "cwd": tmp } } })),
            ("new_layer", json!({ "value": { "layer_id": 9, "block_ids": [9] } })),
        ]);
        run_action(&lua, "diffnote_open", &json!({ "session_id": 1, "block_id": 7 }), &json!({})).unwrap();
        let seen = h.join().unwrap();
        let p = &seen[3]["params"];
        assert_eq!(p["window_id"], "3");
        assert_eq!(p["bounds"], json!([0, 0, 1, 1]));
        assert_eq!(p["layout"]["block"]["label"], "diffnote:7");
        assert_eq!(p["layout"]["block"]["options"]["command"][0], "/usr/bin/true");

        // Toggled from the diffnote pane: its floating layer is minimized.
        let (h, _) = answer_host(vec![
            ("list_blocks", json!({ "value": { "blocks": [{ "block_id": 9, "window_id": 3, "label": "diffnote:7" }] } })),
            ("view", json!({ "value": { "windows": [{ "window_id": 3, "layers": [{ "layer_id": 9, "kind": "floating", "state": "normal", "blocks": [{ "block_id": 9 }] }] }] } })),
            ("set_layer_state", json!({ "value": {} })),
        ]);
        run_action(&lua, "diffnote_open", &json!({ "session_id": 1, "block_id": 9 }), &json!({})).unwrap();
        let seen = h.join().unwrap();
        assert_eq!(seen[2]["params"]["layer_id"], "9");
        assert_eq!(seen[2]["params"]["state"], "minimized");
    }

    #[test]
    fn session_methods_reach_the_host() {
        let _serial = HOST.lock().unwrap_or_else(|e| e.into_inner());
        let lua = new_lua();
        install(&lua, std::path::Path::new("/cfg")).unwrap();
        let (h, _) = answer_host(vec![
            ("close_layer", json!({ "value": {} })),
            ("float_block", json!({ "value": { "layer_id": 4 } })),
        ]);
        lua.load(r#"assert(rex.session.close_layer{ layer_id = 5 })
                    assert(assert(rex.session.float_block{ block_id = 4 }).layer_id == "4")
                    local ok, err = rex.session.swap_blocks{ block_id = 4 }
                    assert(ok == nil and err:find("does not support"))"#)
            .exec()
            .unwrap();
        let seen = h.join().unwrap();
        assert_eq!(seen[0]["params"]["layer_id"], 5);
    }
}
