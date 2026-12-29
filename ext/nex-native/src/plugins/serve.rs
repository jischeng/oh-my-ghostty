//! Where Nex's `rex` command (`nexd rex`) reaches the plugins: a loopback
//! TCP port whose address and token are in `plugins.json` beside the
//! server's files, readable by the user only.
//!
//! One JSON line in, JSON lines out: `{ "log": … }` while a script runs,
//! then `{ "value": … }` or `{ "error": …, "code": n }`. Requests:
//!
//! - `{ do, args, ctx }`: runs an action and answers with what it returned.
//! - `{ script, chunk, args, block_id }`: runs a Lua script, as `rex do
//!   file.lua` does, in a Lua of its own with timers, `sleep` and `stop`.
//! - `{ host, params }`: what only the app can do (`new_window`,
//!   `block_close`, `list_blocks`, …), as plugins ask for it.
//! - `{ config: "check" | "reload" }`.

use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::OnceLock;

use mlua::{Function, Value};
use serde_json::{Value as Json, json};

use super::{config_dir, deliver, from_lua, host_call, install, invoke, message, new_lua, reload, subscribe, to_lua};

/// The folder with Nex's `rex` command, made once.
pub fn rex_dir() -> Option<&'static PathBuf> {
    static DIR: OnceLock<Option<PathBuf>> = OnceLock::new();
    DIR.get_or_init(nex_core::paths::install_rex_command)
        .as_ref()
}

fn token() -> String {
    use std::hash::{BuildHasher, Hasher};
    // Each RandomState is seeded from the OS's random source.
    (0..4)
        .map(|i| {
            let mut h = std::collections::hash_map::RandomState::new().build_hasher();
            h.write_u64(i ^ std::process::id() as u64);
            format!("{:016x}", h.finish())
        })
        .collect()
}

/// Starts listening (once) and writes `plugins.json`.
pub fn start() {
    static STARTED: OnceLock<()> = OnceLock::new();
    STARTED.get_or_init(|| {
        let _ = rex_dir();
        let listener = match TcpListener::bind("127.0.0.1:0") {
            Ok(l) => l,
            Err(e) => return log::warn!("plugins: rex command not available: {e}"),
        };
        let token = token();
        let info = json!({
            "address": listener.local_addr().map(|a| a.to_string()).unwrap_or_default(),
            "token": token,
            "pid": std::process::id(),
        });
        if let Err(e) = write_private(&nex_core::paths::plugins_file(), &info.to_string()) {
            return log::warn!("plugins: could not write plugins.json: {e}");
        }
        let _ = std::thread::Builder::new()
            .name("nex-plugins-rex".into())
            .spawn(move || {
                for stream in listener.incoming().flatten() {
                    let token = token.clone();
                    let _ = std::thread::Builder::new()
                        .name("nex-plugins-rex-conn".into())
                        .spawn(move || serve(stream, &token));
                }
            });
    });
}

fn write_private(path: &std::path::Path, text: &str) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension(format!("tmp{}", std::process::id()));
    {
        let mut o = std::fs::OpenOptions::new();
        o.write(true).create(true).truncate(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut o, 0o600);
        o.open(&tmp)?.write_all(text.as_bytes())?;
    }
    std::fs::rename(tmp, path)
}

fn serve(stream: TcpStream, token: &str) {
    use std::io::Read;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};
    let Ok(read) = stream.try_clone() else { return };
    // One request line, of a bounded size, soon.
    let _ = read.set_read_timeout(Some(std::time::Duration::from_secs(10)));
    let mut reader = BufReader::new(read);
    let mut line = String::new();
    if (&mut reader).take(4 << 20).read_line(&mut line).is_err() {
        return;
    }
    // A `rex do` that is gone (Ctrl-C) ends its script.
    let gone = Arc::new(AtomicBool::new(false));
    {
        let gone = gone.clone();
        let _ = reader.get_ref().set_read_timeout(None);
        let _ = std::thread::Builder::new().name("nex-plugins-rex-watch".into()).spawn(move || {
            let mut buf = [0u8; 256];
            while matches!(reader.get_mut().read(&mut buf), Ok(n) if n > 0) {}
            gone.store(true, Ordering::SeqCst);
        });
    }
    let out = std::cell::RefCell::new(stream);
    let say = |v: Json| {
        let mut o = out.borrow_mut();
        let _ = writeln!(o, "{v}");
        let _ = o.flush();
    };
    let alive = || !gone.load(Ordering::SeqCst);
    let answer = match serde_json::from_str::<Json>(&line) {
        Err(_) => Err(("bad request".to_owned(), 2)),
        Ok(req) if req.get("token").and_then(Json::as_str) != Some(token) => {
            Err(("not allowed".to_owned(), 2))
        }
        Ok(req) => handle(&req, &mut |text| say(json!({ "log": text })), &alive),
    };
    say(answer.unwrap_or_else(|(e, code)| json!({ "error": e, "code": code })));
    if let Ok(o) = out.borrow().try_clone() {
        let _ = o.shutdown(std::net::Shutdown::Both);
    }
}

/// Answers one request; `log` gets what a script logs, and a script ends
/// once `alive` says its `rex do` is gone.
pub fn handle(req: &Json, log: &mut dyn FnMut(&str), alive: &dyn Fn() -> bool) -> Result<Json, (String, i32)> {
    let args = req.get("args").cloned().unwrap_or_else(|| json!({}));
    if let Some(name) = req.get("do").and_then(Json::as_str) {
        let ctx = req.get("ctx").cloned().unwrap_or_else(|| json!({}));
        return invoke(name.to_owned(), ctx, args)
            .map(|v| json!({ "value": v }))
            .map_err(|e| (e, 1));
    }
    if let Some(code) = req.get("script").and_then(Json::as_str) {
        let chunk = req
            .get("chunk")
            .and_then(Json::as_str)
            .unwrap_or("=(rex do)");
        let block = req.get("block_id").cloned().unwrap_or(Json::Null);
        return run_script(code, chunk, &args, &block, log, alive);
    }
    if let Some(method) = req.get("call").and_then(Json::as_str) {
        let Some(kind) = call_kind(method) else {
            return Err((format!("OMG does not support {method} yet"), 1));
        };
        if kind.is_empty() {
            // Nex has no attaching: every session is reachable.
            return Ok(json!({ "value": {} }));
        }
        return host(
            kind,
            req.get("params").cloned().unwrap_or_else(|| json!({})),
        );
    }
    if let Some(kind) = req.get("host").and_then(Json::as_str) {
        return host(
            kind,
            req.get("params").cloned().unwrap_or_else(|| json!({})),
        );
    }
    if let Some(block) = req.get("inspect") {
        // `rex block inspect`: the pane's entry in the list of blocks.
        let list = host("list_blocks", json!({}))?;
        let same = |b: &Json| {
            b["block_id"] == *block || b["block_id"].to_string() == block.as_str().unwrap_or("")
        };
        return match list["value"]["blocks"]
            .as_array()
            .and_then(|bs| bs.iter().find(|b| same(b)))
        {
            Some(b) => Ok(json!({ "value": b })),
            None => Err((format!("there is no block {block}"), 1)),
        };
    }
    match req.get("config").and_then(Json::as_str) {
        Some("check") => {
            let path = config_dir().join("init.lua");
            Ok(json!({ "value": { "path": path.to_string_lossy(), "exists": path.is_file() } }))
        }
        Some("reload") => {
            reload();
            Ok(json!({ "value": null }))
        }
        _ => Err(("OMG's rex command does not know this request".into(), 2)),
    }
}

/// The app's side of a Rex method, as `rex.call` maps it.
fn call_kind(method: &str) -> Option<&'static str> {
    Some(match method {
        "session.list" => "session_list",
        "session.describe_block" => "describe_block",
        "session.view" => "view",
        "session.new_layer" => "new_layer",
        "session.float_block" => "float_block",
        "session.set_layer_state" => "set_layer_state",
        "session.close_layer" => "close_layer",
        "session.move_block" => "move_block",
        "session.new_block" => "new_block",
        "session.detach_block" => "detach_block",
        "session.create" => "session_create",
        "session.close_window" => "close_window",
        "session.select" => "select",
        "session.attach" | "session.detach" => "",
        "client.list" => "client_list",
        "client.perform" => "client_perform",
        "session.list_blocks" => "list_blocks",
        "session.new_split" => "new_split",
        "session.new_window" => "new_window",
        "session.focus_block" => "focus_block",
        "block.close" => "block_close",
        "block.method" => "block_method",
        _ => return None,
    })
}

fn host(kind: &str, params: Json) -> Result<Json, (String, i32)> {
    let answer = host_call(kind, params);
    match answer.get("error") {
        Some(e) if !e.is_null() => Err((
            e.as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| e.to_string()),
            1,
        )),
        _ => Ok(json!({ "value": answer.get("value").cloned().unwrap_or(Json::Null) })),
    }
}

/// Runs a `rex do` script: its body, then its timers. Answers with what the
/// body returned, or the `rex.stop` code.
pub fn run_script(
    code: &str,
    chunk: &str,
    args: &Json,
    block: &Json,
    log: &mut dyn FnMut(&str),
    alive: &dyn Fn() -> bool,
) -> Result<Json, (String, i32)> {
    let lua = new_lua();
    let fail = |e: mlua::Error| (message(&e), 1);
    install(&lua, &config_dir()).map_err(fail)?;
    let g = lua.globals();
    let setup: Function = g.get("__nex_script").map_err(fail)?;
    setup
        .call::<()>((
            to_lua(&lua, args).map_err(fail)?,
            to_lua(&lua, &nex_core::rexid::ids_as_text(json!({ "block_id": block }))["block_id"]).map_err(fail)?,
        ))
        .map_err(fail)?;
    // Only a script that listens (`rex.on`) gets events.
    let events = std::cell::RefCell::new(None);
    lua.scope(|scope| {
        // A script's logs go to the `rex do` that runs it.
        let rex: mlua::Table = g.get("rex")?;
        g.set("__nex_alive", scope.create_function(|_, ()| Ok(alive()))?)?;
        let events = &events;
        g.set(
            "__nex_subscribe",
            scope.create_function(move |_, ()| {
                events.borrow_mut().get_or_insert_with(subscribe);
                Ok(())
            })?,
        )?;
        // Waits up to `secs` for events, running their handlers.
        g.set(
            "__nex_poll",
            scope.create_function(move |lua, secs: f64| {
                let wait = std::time::Duration::from_secs_f64(secs.clamp(0.0, 1.0));
                let events = events.borrow();
                let Some(events) = events.as_ref() else {
                    std::thread::sleep(wait);
                    return Ok(());
                };
                if let Ok((name, ctx, data)) = events.recv_timeout(wait) {
                    deliver(lua, &name, &ctx, &data)?;
                    while let Ok((name, ctx, data)) = events.try_recv() {
                        deliver(lua, &name, &ctx, &data)?;
                    }
                }
                Ok(())
            })?,
        )?;
        rex.set(
            "log",
            scope.create_function_mut(|_, (level, text): (Value, Value)| {
                let (level, text) = (show(&level), show(&text));
                log(&if text.is_empty() {
                    level
                } else {
                    format!("{level}: {text}")
                });
                Ok(())
            })?,
        )?;
        let body = lua.load(code).set_name(chunk).eval::<Value>();
        let result = body.and_then(|v| {
            let loop_: Function = g.get("__nex_loop")?;
            loop_.call::<()>(())?;
            Ok(v)
        });
        Ok(result)
    })
    .map_err(fail)
    .and_then(|r| match r {
        Ok(v) => Ok(json!({ "value": from_lua(&lua, v).unwrap_or(Json::Null) })),
        // `rex.stop`, unless the script caught it and failed later.
        Err(e) if !message(&e).contains("__nex_stop__") => Err(fail(e)),
        Err(e) => match g.get::<Option<i32>>("__nex_stopped").ok().flatten() {
            Some(0) => Ok(json!({ "value": null })),
            Some(code) => Err((String::new(), code)),
            None => Err(fail(e)),
        },
    })
}

fn show(v: &Value) -> String {
    match v {
        Value::String(s) => s.to_string_lossy(),
        Value::Nil => String::new(),
        v => format!("{v:?}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `rex api call` and Lua's rex.call know the same methods.
    #[test]
    fn call_kind_matches_rex_lua_calls() {
        let lua = include_str!("rex.lua");
        let table = &lua[lua.find("local calls = {").unwrap()..];
        let table = &table[..table.find("\n}").unwrap()];
        let mut n = 0;
        for line in table.lines().filter(|l| l.trim_start().starts_with("[\"")) {
            let mut q = line.split('"');
            let (method, kind) = (q.nth(1).unwrap(), q.nth(1).unwrap());
            assert_eq!(call_kind(method), Some(kind), "{method}");
            n += 1;
        }
        assert!(n > 10);
    }

    fn script(code: &str, args: Json) -> (Result<Json, (String, i32)>, Vec<String>) {
        let mut logs = Vec::new();
        let r = run_script(code, "=test", &args, &Json::Null, &mut |s| logs.push(s.to_owned()), &|| true);
        (r, logs)
    }

    #[test]
    fn script_gets_args_and_returns_its_value() {
        let (r, _) = script(
            r#"return { who = rex.args.who, n = 2 }"#,
            json!({ "who": "nex" }),
        );
        assert_eq!(r.unwrap(), json!({ "value": { "who": "nex", "n": 2 } }));
    }

    #[test]
    fn timers_run_in_order_then_the_script_ends() {
        let (r, logs) = script(
            r#"local n = 0
               local t
               t = rex.every(0.01, function() n = n + 1; rex.log("info", "tick " .. n); if n == 3 then t.cancel() end end)
               rex.after(0.005, function() rex.log("info", "after") end)
               local dead = rex.after(0.001, function() rex.log("info", "never") end)
               dead.cancel()
               rex.sleep(0.001)
               return "ok""#,
            json!({}),
        );
        assert_eq!(r.unwrap(), json!({ "value": "ok" }));
        assert_eq!(
            logs,
            [
                "info: after",
                "info: tick 1",
                "info: tick 2",
                "info: tick 3"
            ]
        );
    }

    #[test]
    fn stop_ends_with_its_code_and_errors_say_why() {
        let (r, _) = script(
            r#"rex.after(0, function() rex.stop(3) end) rex.after(1, function() error("late") end)"#,
            json!({}),
        );
        assert_eq!(r.unwrap_err().1, 3);
        let (r, _) = script(r#"rex.stop()"#, json!({}));
        assert_eq!(r.unwrap(), json!({ "value": null }));
        let (r, _) = script(r#"error("no luck", 0)"#, json!({}));
        assert_eq!(r.unwrap_err(), ("no luck".to_owned(), 1));
    }

    #[test]
    fn a_script_whose_rex_do_is_gone_ends() {
        let ticks = std::cell::Cell::new(0);
        let r = run_script(
            r#"rex.every(0.001, function() rex.log("tick") end) return 1"#,
            "=test",
            &json!({}),
            &Json::Null,
            &mut |_| ticks.set(ticks.get() + 1),
            &|| ticks.get() < 3,
        );
        assert_eq!(r.unwrap(), json!({ "value": 1 }));
        assert_eq!(ticks.get(), 3);
    }

    #[test]
    fn wait_times_out_and_on_is_accepted() {
        let (r, _) = script(
            r#"local h = rex.on("terminal.title_changed", function() end)
               local ev, why = rex.wait("terminal.title_changed", 0.01)
               h.cancel()
               return why"#,
            json!({}),
        );
        assert_eq!(r.unwrap(), json!({ "value": "timeout" }));
    }

    #[test]
    fn unknown_requests_and_bad_tokens_are_refused() {
        assert_eq!(
            handle(&json!({ "nothing": 1 }), &mut |_| {}, &|| true).unwrap_err().1,
            2
        );
        assert!(
            handle(&json!({ "call": "session.swap_blocks" }), &mut |_| {}, &|| true)
                .unwrap_err()
                .0
                .contains("does not support")
        );
        let path = config_dir().join("init.lua");
        let r = handle(&json!({ "config": "check" }), &mut |_| {}, &|| true).unwrap();
        assert_eq!(r["value"]["path"], path.to_string_lossy().as_ref());
    }

    #[test]
    fn token_is_long_and_differs() {
        let (a, b) = (token(), token());
        assert_eq!(a.len(), 64);
        assert_ne!(a, b);
    }
    #[test]
    fn scripts_get_events_until_they_stop() {
        let sender = std::thread::spawn(|| {
            for n in 0..40 {
                std::thread::sleep(std::time::Duration::from_millis(25));
                super::super::event(
                    "test.ticked".into(),
                    json!({ "block_id": 7, "session_id": 1 }),
                    json!({ "title": format!("t{n}") }),
                );
            }
        });
        let (r, logs) = script(
            r#"local n = 0
               rex.on("test.ticked", function(ctx, ev)
                 n = n + 1
                 rex.log("info", ctx.block_id .. " " .. (n == 1 and "first" or "next"))
                 if n == 2 then rex.stop(0) end
               end)
               rex.on("test.other", function() rex.log("info", "never") end)
               return "listening""#,
            json!({}),
        );
        sender.join().unwrap();
        assert_eq!(r.unwrap(), json!({ "value": null }));
        assert_eq!(logs, ["info: 7 first", "info: 7 next"]);
    }

    #[test]
    fn wait_gives_the_matching_event_or_times_out() {
        let sender = std::thread::spawn(|| {
            for n in 0..40 {
                std::thread::sleep(std::time::Duration::from_millis(25));
                super::super::event("test.waited".into(), json!({ "block_id": n % 3 }), json!({ "n": n }));
            }
        });
        let (r, _) = script(
            r#"local ev = rex.wait("test.waited", { block_id = 2 }, 5)
               local none, why = rex.wait("test.never", 0.05)
               return { block = ev and ev.n % 3, none = none == nil, why = why }"#,
            json!({}),
        );
        sender.join().unwrap();
        assert_eq!(r.unwrap(), json!({ "value": { "block": 2, "none": true, "why": "timeout" } }));
    }
}

#[cfg(test)]
mod end_to_end {
    //! The real `rex` command against the real plugin runtime. Needs a
    //! built nexd: `NEX_TEST_NEXD=…/nexd cargo test -- --ignored rex_command`.
    use super::*;
    use std::time::Duration;

    #[cfg(unix)]
    #[test]
    #[ignore]
    fn rex_command_runs_actions_scripts_and_host_calls() {
        let nexd = PathBuf::from(std::env::var("NEX_TEST_NEXD").expect("NEX_TEST_NEXD"));
        let root = std::env::temp_dir().join(format!("nex-rex-e2e-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let config = root.join("config/omg-nex-dev");
        std::fs::create_dir_all(&config).unwrap();
        std::fs::write(
            config.join("init.lua"),
            r#"rex.action{ name = "demo_list", run = function(ctx, args)
                 return { tasks = { { id = args.id, block = ctx.block_id } } }
               end }
               rex.action{ name = "demo_fail", run = function() error("no ClickUp key", 0) end }
               -- A program the plugin thread waits on runs `rex do` itself.
               rex.action{ name = "demo_nested", run = function(ctx, args)
                 local r, why = rex.exec({ args.rex, "do", "demo_list", "id=inner" }, { timeout = 10 })
                 if not r then return tostring(why) end
                 return r.ok and rex.json.decode(r.stdout) or r.stderr
               end }"#,
        )
        .unwrap();
        // SAFETY: this test runs alone (`--ignored`), before any thread reads them.
        unsafe {
            std::env::set_var("XDG_CONFIG_HOME", root.join("config"));
            std::env::set_var("NEX_HOME", root.join("home"));
            // A plugin's `rex` runs the first on PATH: this test's.
            std::env::set_var("PATH", nex_core::paths::path_with_first(&root.join("bin")));
        }
        let (tx, mut rx) = futures_channel::mpsc::unbounded::<Json>();
        super::super::start(tx);
        // The app's side: answers new_window.
        std::thread::spawn(move || {
            loop {
                match rx.try_recv() {
                    Ok(e) if e["type"] == "host" => super::super::reply(
                        e["id"].as_u64().unwrap(),
                        json!({ "value": { "window_id": 5, "block_ids": [6], "asked": e["params"] } }),
                    ),
                    Ok(_) => {}
                    Err(_) => std::thread::sleep(Duration::from_millis(5)),
                }
            }
        });
        std::thread::sleep(Duration::from_millis(300));
        let bin = nex_core::paths::install_rex_command_in(&root.join("bin"), &nexd).unwrap();
        let rex = |args: &[&str]| {
            let out = std::process::Command::new(bin.join("rex"))
                .args(args)
                .env("REX_BLOCK", "7")
                .output()
                .unwrap();
            (
                out.status.code().unwrap(),
                String::from_utf8_lossy(&out.stdout).into_owned(),
                String::from_utf8_lossy(&out.stderr).into_owned(),
            )
        };
        let (code, out, _) = rex(&["do", "demo_list", "id=86abc"]);
        assert_eq!(code, 0);
        assert_eq!(
            serde_json::from_str::<Json>(&out).unwrap(),
            json!({ "tasks": [{ "id": "86abc", "block": "7" }] })
        );
        let rex_path = format!("rex={}", bin.join("rex").display());
        let (code, out, err) = rex(&["do", "demo_nested", &rex_path]);
        assert_eq!(code, 0, "{err}");
        assert_eq!(serde_json::from_str::<Json>(&out).unwrap()["tasks"][0]["id"], "inner", "{out}");
        let (code, _, err) = rex(&["do", "demo_fail"]);
        assert_eq!((code, err.trim()), (1, "rex: no ClickUp key"));
        let (code, out, err) = rex(&[
            "do",
            "-e",
            "rex.after(0.05, function() rex.log('info', 'later') end) return rex.invoke('demo_list', { id = rex.args.n })",
            "n=2",
        ]);
        assert_eq!(code, 0, "{err}");
        assert_eq!(err.trim(), "info: later");
        assert_eq!(
            serde_json::from_str::<Json>(&out).unwrap()["tasks"][0]["id"],
            2
        );
        let (code, out, _) = rex(&[
            "window", "new", "Codex", "-c", "/tmp", "--json", "--", "codex", "hi",
        ]);
        assert_eq!(code, 0);
        let out: Json = serde_json::from_str(&out).unwrap();
        // Ids are text, as Rex prints them.
        assert_eq!(out["window_id"], "5");
        assert_eq!(
            out["asked"]["layout"]["options"]["command"],
            json!(["codex", "hi"])
        );
        // rex-tree's split, and an API call.
        let (code, out, err) = rex(&[
            "split", "-s", "7", "-b", "7", "--split", "left", "--focus=false", "--ratio", "25",
            "--label", "files", "-c", "/tmp", "--json", "--", "rextree", "/tmp",
        ]);
        assert_eq!(code, 0, "{err}");
        let out: Json = serde_json::from_str(&out).unwrap();
        assert_eq!(out["block_ids"], json!(["6"]));
        assert_eq!(out["asked"]["anchor_id"], "7");
        assert_eq!(out["asked"]["side"], "before");
        let (code, out, err) = rex(&["api", "call", "-s", "7", "session.describe_block", r#"{"block_id":"7"}"#]);
        assert_eq!(code, 0, "{err}");
        assert_eq!(serde_json::from_str::<Json>(&out).unwrap()["asked"]["block_id"], "7");
        let (code, out, _) = rex(&["config", "check"]);
        assert_eq!(code, 0);
        assert!(
            out.starts_with(&format!("path: {}", config.join("init.lua").display())),
            "{out}"
        );
        let (code, _, err) = rex(&["layer", "new"]);
        assert_eq!(code, 2, "{err}");
        let _ = std::fs::remove_dir_all(&root);
    }

}
