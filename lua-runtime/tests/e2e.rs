use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use control_protocol::{error_code, method, RpcId};
use lua_runtime::cli::{CheckArgs, RunArgs, ServeArgs};
use lua_runtime::runtime::{run_check, run_script, run_serve_with_options};
use lua_runtime::transport::{IncomingMessage, PeerConfig, RpcPeer};
use serde_json::{json, Value};
use tokio::net::UnixListener;

static TEST_COUNTER: AtomicU64 = AtomicU64::new(1);

fn temp_test_dir(prefix: &str) -> PathBuf {
    let n = TEST_COUNTER.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("omg-lua-e2e-{prefix}-{}-{n}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn fast_peer_config() -> PeerConfig {
    PeerConfig {
        ping_interval: Duration::from_secs(60),
        ping_timeout: Duration::from_secs(60),
    }
}

#[tokio::test]
async fn e2e_serve_hello_register_ready_invoke_pick_cancel_and_events_resync() {
    let local = tokio::task::LocalSet::new();
    local
        .run_until(async {
            let dir = temp_test_dir("serve");
            let sock = dir.join("v1.sock");
            let state_dir = dir.join("state");
            let res_lua = dir.join("resources_lua");
            fs::create_dir_all(dir.join("lua")).unwrap();
            fs::create_dir_all(&res_lua).unwrap();

            // Helper module in <config_dir>/lua/helper.lua and <resources_lua>/res_mod.lua
            fs::write(dir.join("lua/helper.lua"), "return { tag = 'from_cfg' }").unwrap();
            fs::write(res_lua.join("res_mod.lua"), "return { tag = 'from_res' }").unwrap();

            let init_lua = dir.join("init.lua");
            fs::write(
                &init_lua,
                r#"
local helper = require("helper")
local res_mod = require("res_mod")

-- Partial error: invalid action name should warn and continue
local ok_bad, err_bad = omg.action{ name = "Bad-Name!", title = "Broken", run = function() end }
assert(not ok_bad and err_bad ~= nil)

-- Valid action: exercises ui.pick, json, state, settings, call, exec, package.path
omg.action{
  name = "pick_project",
  title = "Pick Project",
  category = "Workflows",
  keywords = { "proj", "open" },
  run = function(ctx, args)
    local picked = omg.ui.pick{ title = "Choose", items = { { id = "alpha", title = "Alpha" } } }
    if not picked or picked.status ~= "ok" then
      return { status = picked and picked.status or "err" }
    end
    omg.state.set("last_project", picked.value)
    local setting = omg.settings.get("theme")
    local encoded = omg.json.encode({ p = picked.value, h = helper.tag, r = res_mod.tag })
    local decoded = omg.json.decode(encoded)
    local exec_res = omg.exec({ "/bin/echo", "hello" })
    return {
      picked = decoded.p,
      helper = decoded.h,
      res = decoded.r,
      theme = setting and setting.value,
      echo = exec_res.stdout:gsub("%s+$", ""),
      state_back = omg.state.get("last_project"),
      origin = ctx.origin,
    }
  end,
}

-- Action that hangs on ui.pick so host can $/cancel it
omg.action{
  name = "cancellable_pick",
  title = "Cancellable Pick",
  run = function(ctx)
    return omg.ui.pick{ title = "Wait forever", items = {} }
  end,
}

-- Action with infinite loop to verify <200ms abort without wedging runtime
omg.action{
  name = "hang_cpu",
  title = "Hang CPU",
  run = function()
    pcall(function()
      while true do end
    end)
  end,
}

-- Simple healthy action to verify runtime still responds after CPU abort
omg.action{
  name = "ping_action",
  title = "Ping Action",
  run = function()
    return { alive = true }
  end,
}

-- Events: merged topics + direct payload fields + resynced
omg.on("pane.command_finished", function(ctx, ev)
  if ev.topic == "pane.command_finished" and ev.exit_code == 42 and ev.data.exit_code == 42 then
    omg.ui.notify{ title = "seen_cmd_finished", body = tostring(ev.pane_id) }
  end
end)

omg.on("pane.command_finished", function(ctx, ev)
  -- Duplicate topic should be deduplicated in events.subscribe
end)

omg.on("events.resynced", function(ctx, ev)
  omg.ui.notify{ title = "seen_resynced", body = tostring(ev.reason) }
end)
"#,
            )
            .unwrap();

            let listener = UnixListener::bind(&sock).unwrap();

            let serve_args = ServeArgs {
                socket: sock.clone(),
                config: init_lua.clone(),
                instance: "user".to_owned(),
                generation: 7,
                token: Some("tok-123".to_owned()),
                state_dir: Some(state_dir.clone()),
                resources_lua: Some(res_lua.clone()),
                plugin_dir: None,
            };

            let serve_handle = tokio::task::spawn_local(async move {
                run_serve_with_options(&serve_args, fast_peer_config(), false).await
            });

            let (stream, _) = listener.accept().await.unwrap();
            let (host, mut rx) = RpcPeer::from_stream(stream, fast_peer_config());

            // 1. Expect client.hello
            let hello = match rx.recv().await.unwrap() {
                IncomingMessage::Request(r) => r,
                other => panic!("expected hello request, got {other:?}"),
            };
            assert_eq!(hello.method, method::CLIENT_HELLO);
            let hp = hello.params.unwrap();
            assert_eq!(hp["token"], "tok-123");
            assert_eq!(hp["client"]["instance"], "user");
            host.reply(
                hello.id,
                json!({
                    "protocol": 2,
                    "principal": { "kind": "user" },
                    "granted": ["events", "actions", "ui.prompt", "process.exec"],
                    "host": { "app_version": "0.27.0", "channel": "dev" },
                    "limits": { "max_frame_bytes": 1048576, "max_pending_events": 4096 }
                }),
            )
            .unwrap();

            // 2. Expect 4 action.register requests, keymap.apply, client.ready { generation: 7 }, then events.subscribe
            let mut registered = Vec::new();
            let mut saw_keymap_apply = false;
            let mut saw_ready = false;
            let mut sub_topics: Option<Vec<String>> = None;

            while sub_topics.is_none() {
                let req = match rx.recv().await.unwrap() {
                    IncomingMessage::Request(r) => r,
                    other => panic!("expected request during startup, got {other:?}"),
                };
                match req.method.as_str() {
                    "action.register" => {
                        let p = req.params.unwrap();
                        assert_eq!(p["generation"], 7);
                        registered.push(p["name"].as_str().unwrap().to_owned());
                        host.reply(req.id, json!({ "ok": true })).unwrap();
                    }
                    method::KEYMAP_APPLY => {
                        assert!(!saw_ready, "keymap.apply must arrive before client.ready");
                        let p = req.params.unwrap();
                        assert_eq!(p["generation"], 7);
                        saw_keymap_apply = true;
                        host.reply(req.id, json!({ "ok": true })).unwrap();
                    }
                    method::CLIENT_READY => {
                        let p = req.params.unwrap();
                        assert_eq!(p["generation"], 7);
                        saw_ready = true;
                        host.reply(req.id, json!({ "ok": true })).unwrap();
                    }
                    method::EVENTS_SUBSCRIBE => {
                        let p = req.params.unwrap();
                        let topics: Vec<String> = p["topics"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .map(|v| v.as_str().unwrap().to_owned())
                            .collect();
                        sub_topics = Some(topics);
                        host.reply(req.id, json!({ "subscription": "sub-1", "seq": 10 }))
                            .unwrap();
                    }
                    other => panic!("unexpected startup method: {other}"),
                }
            }

            assert!(saw_keymap_apply);
            assert!(saw_ready);
            assert_eq!(
                registered,
                vec![
                    "pick_project",
                    "cancellable_pick",
                    "hang_cpu",
                    "ping_action"
                ]
            );
            // Deduplicated and excludes local `events.resynced`
            assert_eq!(sub_topics.unwrap(), vec!["pane.command_finished"]);

            // 3. Host invokes `pick_project`, responds to `ui.pick` and `settings.get`
            let (inv_id, inv_rx) = host
                .start_call(
                    "action.invoke",
                    Some(json!({ "name": "pick_project", "ctx": { "origin": "palette" } })),
                )
                .unwrap();

            // Expect ui.pick
            let pick_req = match rx.recv().await.unwrap() {
                IncomingMessage::Request(r) => r,
                other => panic!("expected ui.pick, got {other:?}"),
            };
            assert_eq!(pick_req.method, "ui.pick");
            host.reply(pick_req.id, json!({ "status": "ok", "value": "alpha" }))
                .unwrap();

            // Expect settings.get
            let set_req = match rx.recv().await.unwrap() {
                IncomingMessage::Request(r) => r,
                other => panic!("expected settings.get, got {other:?}"),
            };
            assert_eq!(set_req.method, "settings.get");
            assert_eq!(set_req.params.unwrap()["key"], "theme");
            host.reply(set_req.id, json!({ "value": "nord" })).unwrap();

            let inv_res = inv_rx.await.unwrap().unwrap();
            let _ = inv_id;
            assert_eq!(inv_res["picked"], "alpha");
            assert_eq!(inv_res["helper"], "from_cfg");
            assert_eq!(inv_res["res"], "from_res");
            assert_eq!(inv_res["theme"], "nord");
            assert_eq!(inv_res["echo"], "hello");
            assert_eq!(inv_res["state_back"], "alpha");
            assert_eq!(inv_res["origin"], "palette");

            // 4. Host invokes `cancellable_pick`, waits for `ui.pick`, then sends `$/cancel`
            let (cancel_inv_id, cancel_inv_rx) = host
                .start_call("action.invoke", Some(json!({ "name": "cancellable_pick" })))
                .unwrap();

            let hanging_pick = match rx.recv().await.unwrap() {
                IncomingMessage::Request(r) => r,
                other => panic!("expected hanging ui.pick, got {other:?}"),
            };
            assert_eq!(hanging_pick.method, "ui.pick");

            // Host cancels the action.invoke request
            host.notify(method::CANCEL, Some(json!({ "id": cancel_inv_id })))
                .unwrap();

            // Runtime should cancel the outbound ui.pick via `$/cancel` AND reply -32012 to action.invoke
            let cancel_notif = tokio::time::timeout(Duration::from_secs(2), rx.recv())
                .await
                .unwrap()
                .unwrap();
            match cancel_notif {
                IncomingMessage::Notification(n) => {
                    assert_eq!(n.method, method::CANCEL);
                    let cancelled_id: RpcId =
                        serde_json::from_value(n.params.unwrap()["id"].clone()).unwrap();
                    assert_eq!(cancelled_id, hanging_pick.id);
                }
                other => panic!("expected $/cancel notification for ui.pick, got {other:?}"),
            }

            let cancel_err = cancel_inv_rx.await.unwrap().unwrap_err();
            assert_eq!(cancel_err.code, error_code::CANCELLED);

            // 5. Host invokes `hang_cpu` -> aborts < 350ms, then `ping_action` still works!
            let t0 = Instant::now();
            let hang_err = host
                .call("action.invoke", Some(json!({ "name": "hang_cpu" })))
                .await
                .unwrap_err();
            assert!(
                t0.elapsed() < Duration::from_millis(500),
                "hang_cpu took too long: {:?}",
                t0.elapsed()
            );
            assert_eq!(hang_err.code, error_code::TIMEOUT);

            let alive = host
                .call("action.invoke", Some(json!({ "name": "ping_action" })))
                .await
                .unwrap();
            assert_eq!(alive["alive"], true);

            // 6. Send event with seq gap (last_seq was 10, send 15) -> triggers events.snapshot + events.resynced + handler
            host.notify(
                method::EVENT,
                Some(json!({
                    "subscription": "sub-1",
                    "seq": 15,
                    "topic": "pane.command_finished",
                    "ts_ms": 1765278000000_u64,
                    "data": { "pane_id": "pane-9", "exit_code": 42 }
                })),
            )
            .unwrap();

            let mut saw_cmd_notify = false;
            let mut saw_snapshot = false;
            let mut saw_resync_notify = false;

            for _ in 0..3 {
                let req = tokio::time::timeout(Duration::from_secs(2), rx.recv())
                    .await
                    .unwrap()
                    .unwrap();
                let IncomingMessage::Request(r) = req else {
                    continue;
                };
                match r.method.as_str() {
                    method::EVENTS_SNAPSHOT => {
                        saw_snapshot = true;
                        host.reply(r.id, json!({ "seq": 15, "panes": [] })).unwrap();
                    }
                    "ui.notify" => {
                        let p = r.params.unwrap();
                        if p["title"] == "seen_cmd_finished" {
                            assert_eq!(p["body"], "pane-9");
                            saw_cmd_notify = true;
                        } else if p["title"] == "seen_resynced" {
                            assert_eq!(p["body"], "seq_gap");
                            saw_resync_notify = true;
                        }
                        host.reply(r.id, json!({ "ok": true })).unwrap();
                    }
                    other => panic!("unexpected request after event: {other}"),
                }
            }

            assert!(saw_cmd_notify, "event handler should have fired");
            assert!(
                saw_snapshot,
                "seq gap should have triggered events.snapshot"
            );
            assert!(
                saw_resync_notify,
                "events.resynced local handler should have fired"
            );

            // Close host connection -> serve exits cleanly
            host.close();
            drop(host);
            drop(rx);
            let res = tokio::time::timeout(Duration::from_secs(2), serve_handle)
                .await
                .unwrap()
                .unwrap();
            assert!(
                res.is_ok(),
                "serve should exit cleanly on disconnect: {res:?}"
            );

            let _ = fs::remove_dir_all(&dir);
        })
        .await;
}

#[tokio::test]
async fn e2e_check_mode_reports_file_line_diagnostics() {
    let local = tokio::task::LocalSet::new();
    local
        .run_until(async {
            let dir = temp_test_dir("check");

            // 1. Valid config
            let ok_file = dir.join("ok.lua");
            fs::write(
                &ok_file,
                r#"
omg.action{ name = "valid_action", title = "Valid", run = function() end }
omg.on("pane.title_changed", function(ctx, ev) end)
"#,
            )
            .unwrap();
            let report = run_check(&CheckArgs {
                path: ok_file,
                resources_lua: None,
            })
            .await
            .unwrap();
            assert!(report.is_ok(), "expected ok, got {:?}", report.diagnostics);

            // 2. Syntax error
            let syntax_file = dir.join("syntax.lua");
            fs::write(&syntax_file, "local x = 1\nfunction broken(\n").unwrap();
            let report = run_check(&CheckArgs {
                path: syntax_file.clone(),
                resources_lua: None,
            })
            .await
            .unwrap();
            assert!(!report.is_ok());
            assert!(
                report.diagnostics[0]
                    .location
                    .contains(&syntax_file.display().to_string()),
                "diagnostic should include file path: {:?}",
                report.diagnostics
            );

            // 3. API validation errors (bad action name + unknown event topic)
            let api_err_file = dir.join("api_err.lua");
            fs::write(
                &api_err_file,
                r#"
omg.action{ name = "UpperBad", title = "Bad", run = function() end }
omg.on("not.a.real.topic", function() end)
"#,
            )
            .unwrap();
            let report = run_check(&CheckArgs {
                path: api_err_file.clone(),
                resources_lua: None,
            })
            .await
            .unwrap();
            assert_eq!(report.diagnostics.len(), 2);
            assert!(report.diagnostics[0].location.ends_with(":2"));
            assert!(report.diagnostics[1].location.ends_with(":3"));

            let _ = fs::remove_dir_all(&dir);
        })
        .await;
}

#[tokio::test]
async fn e2e_run_mode_no_ready_ui_unsupported_and_action_exec() {
    let local = tokio::task::LocalSet::new();
    local
        .run_until(async {
            let dir = temp_test_dir("run");
            let sock = dir.join("v1.sock");
            let state_dir = dir.join("state");
            let script = dir.join("script.lua");
            fs::write(
                &script,
                r#"
local pick_res = omg.ui.pick{ title = "Nope", items = {} }
assert(pick_res.status == "unsupported", "ui.pick must return unsupported in run mode")
local input_res = omg.ui.input{ title = "Nope" }
assert(input_res.status == "unsupported", "ui.input must return unsupported in run mode")

omg.action{
  name = "greet",
  title = "Greet",
  run = function(ctx, args)
    local p = omg.ui.pick{ title = "Still nope", items = {} }
    assert(p.status == "unsupported")
    omg.after(20, function()
      omg.state.set("greeted", args[1] or "world")
    end)
  end,
}
"#,
            )
            .unwrap();

            let listener = UnixListener::bind(&sock).unwrap();

            let host_task = tokio::task::spawn_local(async move {
                let (stream, _) = listener.accept().await.unwrap();
                let (host, mut rx) = RpcPeer::from_stream(stream, fast_peer_config());
                let mut saw_hello = false;
                let mut saw_ready = false;
                let mut saw_bye = false;

                while let Some(msg) = rx.recv().await {
                    match msg {
                        IncomingMessage::Request(r) => match r.method.as_str() {
                            method::CLIENT_HELLO => {
                                saw_hello = true;
                                host.reply(
                                    r.id,
                                    json!({
                                        "protocol": 2,
                                        "principal": { "kind": "user" },
                                        "granted": ["events", "actions"],
                                        "host": { "app_version": "0.27.0", "channel": "dev" },
                                        "limits": { "max_frame_bytes": 1048576, "max_pending_events": 4096 }
                                    }),
                                )
                                .unwrap();
                            }
                            method::CLIENT_READY => {
                                saw_ready = true;
                                host.reply(r.id, json!({ "ok": true })).unwrap();
                            }
                            other => {
                                host.reply(r.id, json!({ "echo": other })).unwrap();
                            }
                        },
                        IncomingMessage::Notification(n) if n.method == method::CLIENT_BYE => {
                            saw_bye = true;
                            break;
                        }
                        IncomingMessage::Disconnected(_) => break,
                        _ => {}
                    }
                }
                (saw_hello, saw_ready, saw_bye)
            });

            run_script(&RunArgs {
                script,
                action: Some("greet".to_owned()),
                socket: Some(sock),
                state_dir: Some(state_dir.clone()),
                resources_lua: None,
                script_args: vec!["alice".to_owned()],
            })
            .await
            .unwrap();

            let (saw_hello, saw_ready, saw_bye) = host_task.await.unwrap();
            assert!(saw_hello, "run mode should send client.hello");
            assert!(!saw_ready, "run mode must NOT send client.ready");
            assert!(saw_bye, "run mode should send client.bye on completion");

            // Verify timer ran before run_script exited and persisted state
            let persisted: Value =
                serde_json::from_str(&fs::read_to_string(state_dir.join("user.json")).unwrap())
                    .unwrap();
            assert_eq!(persisted["greeted"], "alice");

            let _ = fs::remove_dir_all(&dir);
        })
        .await;
}

#[tokio::test]
async fn e2e_keymap_apply_keybinding_invoke_modes_and_offline_check() {
    let local = tokio::task::LocalSet::new();
    local
        .run_until(async {
            let dir = temp_test_dir("keymap");
            let sock = dir.join("v1.sock");
            let init_lua = dir.join("init.lua");

            fs::write(
                &init_lua,
                r#"
-- Modes
omg.mode{
  name = "resize",
  exclusive = true,
  on_enter = function(ctx)
    omg.ui.notify{ title = "entered_resize", body = tostring(ctx.origin) }
  end,
  on_exit = function(ctx)
    omg.ui.notify{ title = "exited_resize", body = tostring(ctx.origin) }
  end,
}

-- Mode binding rejecting fn (partial error: warns and continues)
local ok_mode_fn, err_mode_fn = omg.bind("resize/left", function() end)
assert(not ok_mode_fn and err_mode_fn ~= nil)

-- Valid mode binding with action
assert(omg.bind("resize/left", "pane.resize", { direction = "left", amount = 5 }))

-- Sequence vs single-key conflict: later wins + warning
assert(omg.bind("ctrl+b", "pane.zoom"))
assert(omg.bind("ctrl+b>c", "tab.new", { cwd = "/tmp" }, { when = "terminal" }))

-- Function binding (gets callback_id)
assert(omg.bind("super+shift+k", function(ctx)
  local enter_res = omg.mode.enter{ name = "resize", once = true }
  assert(enter_res and enter_res.ok)
  local exit_res = omg.mode.exit()
  assert(exit_res and exit_res.ok)
  omg.ui.notify{ title = "kb_ran", body = tostring(ctx.key) }
end, { when = "any", passthrough = true }))

-- Function binding that hangs to verify CPU budget abort on keybinding.invoke
assert(omg.bind("cmd+shift+h", function()
  while true do end
end))

-- Unbind a default key
assert(omg.unbind("cmd+1"))

-- Introspection helpers
assert(#omg.bindings() == 4)
assert(#omg.modes() == 1)
"#,
            )
            .unwrap();

            // 1. Offline check reports the 2 warnings (mode fn + prefix conflict) cleanly
            let report = run_check(&CheckArgs {
                path: init_lua.clone(),
                resources_lua: None,
            })
            .await
            .unwrap();
            assert_eq!(report.diagnostics.len(), 2, "got {:?}", report.diagnostics);
            assert!(report.diagnostics[0]
                .message
                .contains("cannot bind a Lua function"));
            assert!(report.diagnostics[1]
                .message
                .contains("conflicts with earlier `ctrl+b`"));

            // 2. Serve: verify keymap.apply arrives BEFORE client.ready and keybinding.invoke runs callbacks
            let listener = UnixListener::bind(&sock).unwrap();
            let serve_args = ServeArgs {
                socket: sock.clone(),
                config: init_lua.clone(),
                instance: "user".to_owned(),
                generation: 11,
                token: None,
                state_dir: None,
                resources_lua: None,
                plugin_dir: None,
            };

            let serve_handle = tokio::task::spawn_local(async move {
                run_serve_with_options(&serve_args, fast_peer_config(), false).await
            });

            let (stream, _) = listener.accept().await.unwrap();
            let (host, mut rx) = RpcPeer::from_stream(stream, fast_peer_config());

            // client.hello
            let hello = match rx.recv().await.unwrap() {
                IncomingMessage::Request(r) => r,
                other => panic!("expected hello, got {other:?}"),
            };
            assert_eq!(hello.method, method::CLIENT_HELLO);
            host.reply(
                hello.id,
                json!({
                    "protocol": 2,
                    "principal": { "kind": "user" },
                    "granted": ["events", "actions", "ui.prompt"],
                    "host": { "app_version": "0.27.0", "channel": "dev" },
                    "limits": { "max_frame_bytes": 1048576, "max_pending_events": 4096 }
                }),
            )
            .unwrap();

            // Expect keymap.apply BEFORE client.ready
            let km_req = match rx.recv().await.unwrap() {
                IncomingMessage::Request(r) => r,
                other => panic!("expected keymap.apply, got {other:?}"),
            };
            assert_eq!(km_req.method, method::KEYMAP_APPLY);
            let km = km_req.params.unwrap();
            assert_eq!(km["generation"], 11);
            let bindings = km["bindings"].as_array().unwrap();
            assert_eq!(bindings.len(), 4);
            assert_eq!(bindings[0]["key"], "resize/left");
            assert_eq!(bindings[1]["key"], "ctrl+b>c");
            assert_eq!(bindings[1]["when"], "terminal");
            assert_eq!(bindings[2]["key"], "cmd+shift+k");
            assert_eq!(bindings[2]["when"], "any");
            assert_eq!(bindings[2]["passthrough"], true);
            let kb_cb_id = bindings[2]["callback_id"].as_str().unwrap().to_owned();
            let hang_cb_id = bindings[3]["callback_id"].as_str().unwrap().to_owned();
            assert_eq!(km["unbinds"].as_array().unwrap()[0]["key"], "cmd+1");
            assert_eq!(km["modes"].as_array().unwrap()[0]["name"], "resize");
            assert_eq!(km["modes"].as_array().unwrap()[0]["exclusive"], true);
            host.reply(km_req.id, json!({ "ok": true })).unwrap();

            // Expect client.ready
            let ready_req = match rx.recv().await.unwrap() {
                IncomingMessage::Request(r) => r,
                other => panic!("expected client.ready, got {other:?}"),
            };
            assert_eq!(ready_req.method, method::CLIENT_READY);
            assert_eq!(ready_req.params.unwrap()["generation"], 11);
            host.reply(ready_req.id, json!({ "ok": true })).unwrap();

            // Trigger hanging keybinding callback -> aborted by CPU budget, runtime stays alive
            host.notify(
                method::KEYBINDING_INVOKE,
                Some(json!({ "callback_id": hang_cb_id, "key": "cmd+shift+h" })),
            )
            .unwrap();

            // Trigger healthy keybinding callback -> calls mode.enter, mode.exit, ui.notify
            host.notify(
                method::KEYBINDING_INVOKE,
                Some(json!({
                    "callback_id": kb_cb_id,
                    "key": "cmd+shift+k",
                    "ctx": { "origin": "key", "pane_id": "p1" }
                })),
            )
            .unwrap();

            let enter_req = tokio::time::timeout(Duration::from_secs(2), rx.recv())
                .await
                .unwrap()
                .unwrap();
            let enter_req = match enter_req {
                IncomingMessage::Request(r) => r,
                other => panic!("expected mode.enter, got {other:?}"),
            };
            assert_eq!(enter_req.method, method::MODE_ENTER);
            assert_eq!(
                enter_req.params.unwrap(),
                json!({ "name": "resize", "once": true })
            );
            host.reply(enter_req.id, json!({ "ok": true })).unwrap();

            let exit_req = tokio::time::timeout(Duration::from_secs(2), rx.recv())
                .await
                .unwrap()
                .unwrap();
            let exit_req = match exit_req {
                IncomingMessage::Request(r) => r,
                other => panic!("expected mode.exit, got {other:?}"),
            };
            assert_eq!(exit_req.method, method::MODE_EXIT);
            assert_eq!(exit_req.params.unwrap(), json!({ "all": false }));
            host.reply(exit_req.id, json!({ "ok": true })).unwrap();

            let notify_req = tokio::time::timeout(Duration::from_secs(2), rx.recv())
                .await
                .unwrap()
                .unwrap();
            let notify_req = match notify_req {
                IncomingMessage::Request(r) => r,
                other => panic!("expected ui.notify, got {other:?}"),
            };
            assert_eq!(notify_req.method, method::UI_NOTIFY);
            let np = notify_req.params.unwrap();
            assert_eq!(np["title"], "kb_ran");
            assert_eq!(np["body"], "cmd+shift+k");
            host.reply(notify_req.id, json!({ "ok": true })).unwrap();

            host.close();
            drop(host);
            drop(rx);
            let res = tokio::time::timeout(Duration::from_secs(3), serve_handle)
                .await
                .unwrap()
                .unwrap();
            assert!(res.is_ok(), "serve should exit cleanly: {res:?}");

            let _ = fs::remove_dir_all(&dir);
        })
        .await;
}

#[tokio::test]
async fn e2e_phase3_extension_slots_lazy_inspector_tab_status_and_quick_input() {
    let local = tokio::task::LocalSet::new();
    local
        .run_until(async {
            let dir = temp_test_dir("slots");
            let sock = dir.join("v1.sock");
            let init_lua = dir.join("init.lua");

            fs::write(
                &init_lua,
                r#"
local render_count = 0

omg.inspector.pane{
  id = "ports",
  title = "Ports",
  icon = "network",
  render = function(ctx)
    render_count = render_count + 1
    return omg.ui.section{
      title = "Ports (" .. tostring(render_count) .. ")",
      children = {
        omg.ui.list{
          items = {
            {
              id = "3000",
              title = "localhost:3000",
              subtitle = tostring(ctx.tab_id),
              actions = { "open", { id = "kill", title = "Kill", role = "destructive" } },
            },
          },
        },
        omg.ui.button{ title = "Refresh", action = "refresh", role = "primary" },
      },
    }
  end,
  on_action = function(ctx, action, item_id, payload)
    if action == "hang" then
      while true do end
    elseif action == "kill" then
      omg.tab.decorate{
        tab_id = ctx.tab_id,
        icon = "bolt",
        badge = tostring(item_id),
        subtitle = payload and payload.force and "forced" or "soft",
        ttl = 15,
      }
      omg.status.set{
        pane_id = "pane-1",
        state = "working",
        message = "Killing " .. tostring(item_id),
        ttl = 10,
      }
      omg.quick_input.insert{ text = "lsof -i :" .. tostring(item_id), pane_id = "pane-1" }
      omg.quick_input.toggle()
      omg.inspector.refresh("ports")
    elseif action == "clear_all" then
      omg.tab.clear{ tab_id = ctx.tab_id }
      omg.status.clear{ pane_id = "pane-1" }
    end
  end,
}

omg.tab.menu{
  items = {
    { id = "show_ports", title = "Show Ports", action = "show_ports", icon = "network" },
  },
}

omg.action{
  name = "check_render_count",
  title = "Check Render Count",
  run = function()
    omg.inspector.refresh("ports")
    return { render_count = render_count }
  end,
}
"#,
            )
            .unwrap();

            // 1. Offline check passes with zero diagnostics
            let report = run_check(&CheckArgs {
                path: init_lua.clone(),
                resources_lua: None,
            })
            .await
            .unwrap();
            assert!(
                report.is_ok(),
                "unexpected check diagnostics: {:?}",
                report.diagnostics
            );

            // 2. Serve
            let listener = UnixListener::bind(&sock).unwrap();
            let serve_args = ServeArgs {
                socket: sock.clone(),
                config: init_lua.clone(),
                instance: "user".to_owned(),
                generation: 4,
                token: None,
                state_dir: None,
                resources_lua: None,
                plugin_dir: None,
            };
            let serve_handle = tokio::task::spawn_local(async move {
                run_serve_with_options(&serve_args, fast_peer_config(), false).await
            });

            let (stream, _) = listener.accept().await.unwrap();
            let (host, mut rx) = RpcPeer::from_stream(stream, fast_peer_config());

            // client.hello
            let hello = match rx.recv().await.unwrap() {
                IncomingMessage::Request(r) => r,
                other => panic!("expected hello, got {other:?}"),
            };
            assert_eq!(hello.method, method::CLIENT_HELLO);
            host.reply(
                hello.id,
                json!({
                    "protocol": 2,
                    "principal": { "kind": "user" },
                    "granted": ["events", "actions", "ui.prompt", "slots"],
                    "host": { "app_version": "0.27.0", "channel": "dev" },
                    "limits": { "max_frame_bytes": 1048576, "max_pending_events": 4096 }
                }),
            )
            .unwrap();

            // Startup sequence before client.ready: action.register, keymap.apply, slot.inspector.register, slot.tab.menu, client.ready
            let mut saw_inspector_register = false;
            let mut saw_tab_menu = false;
            let mut saw_ready = false;
            while !saw_ready {
                let req = match rx.recv().await.unwrap() {
                    IncomingMessage::Request(r) => r,
                    other => panic!("expected startup request, got {other:?}"),
                };
                match req.method.as_str() {
                    method::ACTION_REGISTER | method::KEYMAP_APPLY => {
                        host.reply(req.id, json!({ "ok": true })).unwrap();
                    }
                    method::SLOT_INSPECTOR_REGISTER => {
                        assert!(
                            !saw_ready,
                            "slot.inspector.register must arrive before client.ready"
                        );
                        let p = req.params.unwrap();
                        assert_eq!(p["id"], "ports");
                        assert_eq!(p["title"], "Ports");
                        assert_eq!(p["icon"], "network");
                        assert_eq!(p["generation"], 4);
                        saw_inspector_register = true;
                        host.reply(req.id, json!({ "ok": true })).unwrap();
                    }
                    method::SLOT_TAB_MENU => {
                        assert!(!saw_ready, "slot.tab.menu must arrive before client.ready");
                        let p = req.params.unwrap();
                        assert_eq!(p["generation"], 4);
                        assert_eq!(p["items"][0]["id"], "show_ports");
                        saw_tab_menu = true;
                        host.reply(req.id, json!({ "ok": true })).unwrap();
                    }
                    method::CLIENT_READY => {
                        assert_eq!(req.params.unwrap()["generation"], 4);
                        saw_ready = true;
                        host.reply(req.id, json!({ "ok": true })).unwrap();
                    }
                    other => panic!("unexpected startup method: {other}"),
                }
            }
            assert!(saw_inspector_register);
            assert!(saw_tab_menu);

            // 3. Lazy check: before visibility=true, render_count must be 0 even after refresh()
            let count_before = host
                .call(
                    method::ACTION_INVOKE,
                    Some(json!({ "name": "check_render_count" })),
                )
                .await
                .unwrap();
            assert_eq!(count_before["render_count"], 0);

            // 4. Send slot.inspector.visibility { visible: true } -> triggers render() -> slot.inspector.update (rev 1)
            host.notify(
                method::SLOT_INSPECTOR_VISIBILITY,
                Some(json!({
                    "pane_id": "ports",
                    "tab_id": "tab-1",
                    "visible": true,
                    "ctx": { "tab_id": "tab-1" }
                })),
            )
            .unwrap();

            let upd1 = match tokio::time::timeout(Duration::from_secs(2), rx.recv())
                .await
                .unwrap()
                .unwrap()
            {
                IncomingMessage::Request(r) => r,
                other => panic!("expected slot.inspector.update, got {other:?}"),
            };
            assert_eq!(upd1.method, method::SLOT_INSPECTOR_UPDATE);
            let u1p = upd1.params.unwrap();
            assert_eq!(u1p["pane_id"], "ports");
            assert_eq!(u1p["tab_id"], "tab-1");
            assert_eq!(u1p["revision"], 1);
            assert_eq!(u1p["content"]["kind"], "section");
            assert_eq!(u1p["content"]["title"], "Ports (1)");
            assert_eq!(u1p["content"]["children"][0]["kind"], "list");
            assert_eq!(
                u1p["content"]["children"][0]["items"][0]["subtitle"],
                "tab-1"
            );
            assert_eq!(
                u1p["content"]["children"][0]["items"][0]["actions"][0]["id"],
                "open"
            );
            assert_eq!(
                u1p["content"]["children"][0]["items"][0]["actions"][1]["role"],
                "destructive"
            );
            host.reply(upd1.id, json!({ "ok": true })).unwrap();

            // 5. Send hanging slot.inspector.action -> aborted by CPU budget without wedging runtime
            host.notify(
                method::SLOT_INSPECTOR_ACTION,
                Some(json!({
                    "pane_id": "ports",
                    "tab_id": "tab-1",
                    "action": "hang"
                })),
            )
            .unwrap();

            // 6. Send slot.inspector.action "kill" -> drives tab.decorate, status.set, quick_input.insert, quick_input.toggle, inspector.update (rev 2)
            host.notify(
                method::SLOT_INSPECTOR_ACTION,
                Some(json!({
                    "pane_id": "ports",
                    "tab_id": "tab-1",
                    "action": "kill",
                    "item_id": "3000",
                    "payload": { "force": true }
                })),
            )
            .unwrap();

            let mut saw_tab_dec = false;
            let mut saw_status_set = false;
            let mut saw_qi_insert = false;
            let mut saw_qi_toggle = false;
            let mut saw_upd2 = false;

            for _ in 0..5 {
                let req = match tokio::time::timeout(Duration::from_secs(2), rx.recv())
                    .await
                    .unwrap()
                    .unwrap()
                {
                    IncomingMessage::Request(r) => r,
                    other => panic!("expected request from on_action, got {other:?}"),
                };
                match req.method.as_str() {
                    method::SLOT_TAB_DECORATE => {
                        let p = req.params.unwrap();
                        assert_eq!(p["tab_id"], "tab-1");
                        assert_eq!(p["revision"], 1);
                        assert_eq!(p["ttl_ms"], 15_000);
                        assert_eq!(p["icon"], "bolt");
                        assert_eq!(p["badge"], "3000");
                        assert_eq!(p["subtitle"], "forced");
                        saw_tab_dec = true;
                        host.reply(req.id, json!({ "ok": true })).unwrap();
                    }
                    method::SLOT_STATUS_SET => {
                        let p = req.params.unwrap();
                        assert_eq!(p["pane_id"], "pane-1");
                        assert_eq!(p["state"], "working");
                        assert_eq!(p["message"], "Killing 3000");
                        assert_eq!(p["ttl_ms"], 10_000);
                        saw_status_set = true;
                        host.reply(req.id, json!({ "ok": true })).unwrap();
                    }
                    method::QUICK_INPUT_INSERT => {
                        let p = req.params.unwrap();
                        assert_eq!(p["text"], "lsof -i :3000");
                        assert_eq!(p["pane_id"], "pane-1");
                        saw_qi_insert = true;
                        host.reply(req.id, json!({ "ok": true })).unwrap();
                    }
                    method::ACTION_INVOKE => {
                        let p = req.params.unwrap();
                        assert_eq!(p["name"], "quick_input.toggle");
                        saw_qi_toggle = true;
                        host.reply(req.id, json!({ "ok": true })).unwrap();
                    }
                    method::SLOT_INSPECTOR_UPDATE => {
                        let p = req.params.unwrap();
                        assert_eq!(p["pane_id"], "ports");
                        assert_eq!(p["tab_id"], "tab-1");
                        assert_eq!(p["revision"], 2);
                        assert_eq!(p["content"]["title"], "Ports (2)");
                        saw_upd2 = true;
                        host.reply(req.id, json!({ "ok": true })).unwrap();
                    }
                    other => panic!("unexpected method from on_action: {other}"),
                }
            }
            assert!(saw_tab_dec && saw_status_set && saw_qi_insert && saw_qi_toggle && saw_upd2);

            // 7. Send clear_all action -> tab.clear + status.clear
            host.notify(
                method::SLOT_INSPECTOR_ACTION,
                Some(json!({
                    "pane_id": "ports",
                    "tab_id": "tab-1",
                    "action": "clear_all"
                })),
            )
            .unwrap();
            let mut saw_tab_clear = false;
            let mut saw_status_clear = false;
            for _ in 0..2 {
                let req = match tokio::time::timeout(Duration::from_secs(2), rx.recv())
                    .await
                    .unwrap()
                    .unwrap()
                {
                    IncomingMessage::Request(r) => r,
                    other => panic!("expected clear request, got {other:?}"),
                };
                match req.method.as_str() {
                    method::SLOT_TAB_CLEAR => {
                        assert_eq!(req.params.unwrap()["tab_id"], "tab-1");
                        saw_tab_clear = true;
                        host.reply(req.id, json!({ "ok": true })).unwrap();
                    }
                    method::SLOT_STATUS_CLEAR => {
                        assert_eq!(req.params.unwrap()["pane_id"], "pane-1");
                        saw_status_clear = true;
                        host.reply(req.id, json!({ "ok": true })).unwrap();
                    }
                    other => panic!("unexpected clear method: {other}"),
                }
            }
            assert!(saw_tab_clear && saw_status_clear);

            // 8. Send visibility=false -> subsequent refresh() must NOT call render()
            host.notify(
                method::SLOT_INSPECTOR_VISIBILITY,
                Some(json!({
                    "pane_id": "ports",
                    "tab_id": "tab-1",
                    "visible": false
                })),
            )
            .unwrap();
            let count_after = host
                .call(
                    method::ACTION_INVOKE,
                    Some(json!({ "name": "check_render_count" })),
                )
                .await
                .unwrap();
            assert_eq!(count_after["render_count"], 2);

            host.close();
            drop(host);
            drop(rx);
            let res = tokio::time::timeout(Duration::from_secs(3), serve_handle)
                .await
                .unwrap()
                .unwrap();
            assert!(res.is_ok(), "serve should exit cleanly: {res:?}");

            let _ = fs::remove_dir_all(&dir);
        })
        .await;
}

#[tokio::test]
async fn e2e_phase4_offline_check_layout_layer_and_session_validation() {
    let local = tokio::task::LocalSet::new();
    local
        .run_until(async {
            let dir = temp_test_dir("phase4_check");

            // Valid script should produce zero diagnostics
            let valid_lua = dir.join("valid.lua");
            fs::write(
                &valid_lua,
                r#"
local term = omg.layout.block{
  flavor = "omg.terminal",
  options = { session = "persistent", cwd = "/tmp" },
  label = "scratch",
}
local widget = omg.layout.block{
  flavor = "omg.widget",
  options = { content = omg.ui.text("status") },
  label = "info",
}
local tree = omg.layout.horizontal(0.6, term, widget)
assert(tree.kind == "horizontal")
assert(tree.first.flavor == "omg.terminal")
assert(tree.second.flavor == "omg.widget")

local ok_open = omg.layer.open{
  key = "scratch",
  bounds = { 0.1, 0.1, 0.8, 0.7 },
  layout = tree,
  persist = true,
  on_close = "detach",
  escape = "default",
  outside_click = "ignore",
}
assert(ok_open == true)

assert(omg.layer.toggle{
  key = "scratch",
  bounds = { 0.1, 0.1, 0.8, 0.7 },
  layout = term,
  on_close = "detach",
} == true)
assert(omg.layer.update{ key = "scratch", bounds = { 0.05, 0.05, 0.9, 0.9 } } == true)
assert(omg.layer.raise{ key = "scratch" } == true)
assert(omg.layer.lower{ key = "scratch" } == true)
assert(omg.layer.focus{ key = "scratch", block_id = "b1" } == true)
local listed = omg.layer.list()
assert(type(listed.layers) == "table")
assert(omg.layer.close{ key = "scratch" } == true)

local sessions = omg.session.list()
assert(type(sessions.sessions) == "table")
assert(omg.session.attach{ session_id = "sess-1", target = "layer", bounds = { 0.1, 0.1, 0.8, 0.8 } } == true)
assert(omg.session.terminate{ session_id = "sess-1", force = true } == true)
"#,
            )
            .unwrap();

            let report = run_check(&CheckArgs {
                path: valid_lua,
                resources_lua: None,
            })
            .await
            .unwrap();
            assert!(
                report.is_ok(),
                "expected no diagnostics, got: {:?}",
                report.diagnostics
            );

            // Invalid script should collect diagnostics for every violated constraint
            let invalid_lua = dir.join("invalid.lua");
            fs::write(
                &invalid_lua,
                r#"
-- 1. Unknown flavor
local b_bad, e1 = omg.layout.block{ flavor = "omg.unknown" }
assert(not b_bad and e1)

-- 2. Invalid split ratio
local leaf = omg.layout.block{ flavor = "omg.widget" }
local h_bad, e2 = omg.layout.horizontal(1.0, leaf, leaf)
assert(not h_bad and e2)

-- 3. > 8 blocks in BlockTreeNode
local p2 = omg.layout.horizontal(0.5, leaf, leaf)
local p4 = omg.layout.vertical(0.5, p2, p2)
local p8 = omg.layout.horizontal(0.5, p4, p4)
assert(p8 ~= nil)
local p9, e3 = omg.layout.vertical(0.5, p8, leaf)
assert(not p9 and e3)

-- 4. Bounds out of [0, 1]
local o1, e4 = omg.layer.open{ bounds = { 0.5, 0.1, 0.6, 0.5 }, layout = leaf }
assert(not o1 and e4)

-- 5. persist = true with local exec terminal block
local local_term = omg.layout.block{ flavor = "omg.terminal", options = { cwd = "/tmp" } }
local o2, e5 = omg.layer.open{ bounds = { 0.1, 0.1, 0.8, 0.7 }, layout = local_term, persist = true }
assert(not o2 and e5)

-- 6. on_close = "detach" with local exec terminal block
local o3, e6 = omg.layer.open{ bounds = { 0.1, 0.1, 0.8, 0.7 }, layout = local_term, on_close = "detach" }
assert(not o3 and e6)

-- 7. toggle missing key
local o4, e7 = omg.layer.toggle{ bounds = { 0.1, 0.1, 0.8, 0.7 }, layout = leaf }
assert(not o4 and e7)

-- 8. session.attach invalid target
local s1, e8 = omg.session.attach{ session_id = "s1", target = "window" }
assert(not s1 and e8)

-- 9. session.terminate empty session_id
local s2, e9 = omg.session.terminate{ session_id = "" }
assert(not s2 and e9)
"#,
            )
            .unwrap();

            let bad_report = run_check(&CheckArgs {
                path: invalid_lua,
                resources_lua: None,
            })
            .await
            .unwrap();
            assert!(
                bad_report.diagnostics.len() >= 9,
                "expected at least 9 diagnostics, got {}: {:?}",
                bad_report.diagnostics.len(),
                bad_report.diagnostics
            );

            let _ = fs::remove_dir_all(&dir);
        })
        .await;
}

#[tokio::test]
async fn e2e_phase4_layer_and_session_rpc_round_trip() {
    let local = tokio::task::LocalSet::new();
    local
        .run_until(async {
            let dir = temp_test_dir("phase4_rpc");
            let sock = dir.join("v1.sock");
            let state_dir = dir.join("state");
            let init_lua = dir.join("init.lua");

            fs::write(
                &init_lua,
                r#"
-- Calling omg.layer.open during init.lua load must fail with invalid_context
local load_ok, load_err = omg.layer.open{
  bounds = { 0.1, 0.1, 0.8, 0.7 },
  layout = omg.layout.block{ flavor = "omg.widget" },
}
assert(not load_ok and load_err.code == "invalid_context")

omg.action{
  name = "exercise_phase4",
  title = "Exercise Phase 4",
  run = function(ctx)
    local tree = omg.layout.horizontal(
      0.6,
      omg.layout.block{
        flavor = "omg.terminal",
        options = { session = "persistent", cwd = "/tmp" },
        label = "term",
      },
      omg.layout.vertical(
        0.5,
        omg.layout.block{ flavor = "omg.editor", options = { path = "/tmp/a.rs" } },
        omg.layout.block{ flavor = "omg.widget", options = { content = omg.ui.text("hi") } }
      )
    )

    local opened = omg.layer.open{
      key = "scratch",
      bounds = { 0.1, 0.1, 0.8, 0.7 },
      layout = tree,
      persist = true,
      on_close = "detach",
    }
    local updated = omg.layer.update{
      layer_id = opened.id,
      bounds = { 0.05, 0.05, 0.9, 0.9 },
    }
    local raised = omg.layer.raise{ layer_id = opened.id }
    local lowered = omg.layer.lower{ layer_id = opened.id }
    local focused = omg.layer.focus{ layer_id = opened.id, block_id = "blk-1" }
    local listed = omg.layer.list{ tab_id = "tab-1" }

    -- Toggle while open -> closes existing layer
    local toggled_close = omg.layer.toggle{
      key = "scratch",
      tab_id = "tab-1",
      bounds = { 0.1, 0.1, 0.8, 0.7 },
      layout = omg.layout.block{ flavor = "omg.widget" },
    }
    -- Toggle while closed -> opens new layer
    local toggled_open = omg.layer.toggle{
      key = "scratch",
      tab_id = "tab-1",
      bounds = { 0.1, 0.1, 0.8, 0.7 },
      layout = omg.layout.block{ flavor = "omg.widget" },
    }
    local closed = omg.layer.close{ layer_id = toggled_open.id }

    local sessions = omg.session.list{ include_detached = true }
    local attached = omg.session.attach{
      session_id = "sess-42",
      target = "layer",
      bounds = { 0.1, 0.1, 0.8, 0.7 },
      key = "reattached",
    }
    local terminated = omg.session.terminate{ session_id = "sess-42", force = false }

    return {
      opened_id = opened.id,
      updated_w = updated.bounds[3],
      raised_z = raised.z_index,
      lowered_z = lowered.z_index,
      focused = focused.is_focused,
      listed_count = #listed.layers,
      toggled_closed = toggled_close.closed,
      toggled_opened_id = toggled_open.id,
      final_closed = closed.closed,
      session_count = #sessions.sessions,
      attached_id = attached.id,
      terminated = terminated.terminated,
    }
  end,
}
"#,
            )
            .unwrap();

            let listener = UnixListener::bind(&sock).unwrap();
            let serve_args = ServeArgs {
                socket: sock.clone(),
                token: None,
                instance: "user".to_owned(),
                config: init_lua,
                generation: 1,
                state_dir: Some(state_dir),
                resources_lua: None,
                plugin_dir: None,
            };
            let serve_handle = tokio::task::spawn_local(async move {
                run_serve_with_options(&serve_args, fast_peer_config(), false).await
            });

            let (stream, _) = listener.accept().await.unwrap();
            let (host, mut rx) = RpcPeer::from_stream(stream, fast_peer_config());

            // Drive handshake + ready + Phase 4 RPC handler on mock host
            let host_clone = host.clone();
            let driver = tokio::task::spawn_local(async move {
                let mut layer_is_open = false;
                let mut open_count = 0usize;
                let mut saw_methods = Vec::<String>::new();

                while let Some(msg) = rx.recv().await {
                    if let IncomingMessage::Request(req) = msg {
                        saw_methods.push(req.method.clone());
                        match req.method.as_str() {
                            method::CLIENT_HELLO => {
                                host_clone
                                    .reply(
                                        req.id,
                                        json!({
                                            "protocol": 2,
                                            "principal": { "kind": "user" },
                                            "granted": ["events", "actions", "ui.prompt", "slots", "layer", "topology.write"],
                                            "host": { "app_version": "0.27.0", "channel": "dev" },
                                            "limits": { "max_frame_bytes": 1048576, "max_pending_events": 4096 }
                                        }),
                                    )
                                    .unwrap();
                            }
                            method::ACTION_REGISTER | method::KEYMAP_APPLY | method::CLIENT_READY => {
                                host_clone
                                    .reply(req.id, json!({ "ok": true }))
                                    .unwrap();
                            }
                            method::LAYER_OPEN => {
                                open_count += 1;
                                layer_is_open = true;
                                let p = req.params.unwrap();
                                assert_eq!(p["bounds"], json!([0.1, 0.1, 0.8, 0.7]));
                                let id = format!("layer-{open_count}");
                                host_clone
                                    .reply(
                                        req.id,
                                        json!({
                                            "id": id,
                                            "tab_id": "tab-1",
                                            "key": p["key"],
                                            "owner": "user",
                                            "bounds": p["bounds"],
                                            "z_index": 0,
                                            "is_focused": true,
                                            "modal": false,
                                            "escape": "default",
                                            "outside_click": "default",
                                            "on_close": "detach",
                                            "persist": true,
                                            "blocks": []
                                        }),
                                    )
                                    .unwrap();
                            }
                            method::LAYER_UPDATE => {
                                let p = req.params.unwrap();
                                assert_eq!(p["bounds"], json!([0.05, 0.05, 0.9, 0.9]));
                                host_clone
                                    .reply(
                                        req.id,
                                        json!({
                                            "id": p["layer_id"],
                                            "tab_id": "tab-1",
                                            "key": "scratch",
                                            "bounds": p["bounds"],
                                            "z_index": 0,
                                            "is_focused": true,
                                            "modal": false,
                                            "escape": "default",
                                            "outside_click": "default",
                                            "on_close": "detach",
                                            "persist": true,
                                            "blocks": []
                                        }),
                                    )
                                    .unwrap();
                            }
                            method::LAYER_RAISE => {
                                let p = req.params.unwrap();
                                host_clone
                                    .reply(
                                        req.id,
                                        json!({
                                            "id": p["layer_id"],
                                            "tab_id": "tab-1",
                                            "bounds": [0.05, 0.05, 0.9, 0.9],
                                            "z_index": 2,
                                            "is_focused": true,
                                            "modal": false,
                                            "escape": "default",
                                            "outside_click": "default",
                                            "on_close": "detach",
                                            "persist": true,
                                            "blocks": []
                                        }),
                                    )
                                    .unwrap();
                            }
                            method::LAYER_LOWER => {
                                let p = req.params.unwrap();
                                host_clone
                                    .reply(
                                        req.id,
                                        json!({
                                            "id": p["layer_id"],
                                            "tab_id": "tab-1",
                                            "bounds": [0.05, 0.05, 0.9, 0.9],
                                            "z_index": 0,
                                            "is_focused": true,
                                            "modal": false,
                                            "escape": "default",
                                            "outside_click": "default",
                                            "on_close": "detach",
                                            "persist": true,
                                            "blocks": []
                                        }),
                                    )
                                    .unwrap();
                            }
                            method::LAYER_FOCUS => {
                                let p = req.params.unwrap();
                                assert_eq!(p["block_id"], "blk-1");
                                host_clone
                                    .reply(
                                        req.id,
                                        json!({
                                            "id": p["layer_id"],
                                            "tab_id": "tab-1",
                                            "bounds": [0.05, 0.05, 0.9, 0.9],
                                            "z_index": 0,
                                            "is_focused": true,
                                            "modal": false,
                                            "escape": "default",
                                            "outside_click": "default",
                                            "on_close": "detach",
                                            "persist": true,
                                            "blocks": []
                                        }),
                                    )
                                    .unwrap();
                            }
                            method::LAYER_LIST => {
                                let layers = if layer_is_open {
                                    json!([{
                                        "id": format!("layer-{open_count}"),
                                        "tab_id": "tab-1",
                                        "key": "scratch",
                                        "bounds": [0.05, 0.05, 0.9, 0.9],
                                        "z_index": 0,
                                        "is_focused": true,
                                        "modal": false,
                                        "escape": "default",
                                        "outside_click": "default",
                                        "on_close": "detach",
                                        "persist": true,
                                        "blocks": []
                                    }])
                                } else {
                                    json!([])
                                };
                                host_clone
                                    .reply(req.id, json!({ "layers": layers }))
                                    .unwrap();
                            }
                            method::LAYER_CLOSE => {
                                layer_is_open = false;
                                let p = req.params.unwrap();
                                host_clone
                                    .reply(
                                        req.id,
                                        json!({ "closed": true, "layer_id": p["layer_id"] }),
                                    )
                                    .unwrap();
                            }
                            method::SESSION_LIST => {
                                host_clone
                                    .reply(
                                        req.id,
                                        json!({
                                            "sessions": [{
                                                "id": "sess-42",
                                                "state": "running",
                                                "attached": false
                                            }]
                                        }),
                                    )
                                    .unwrap();
                            }
                            method::SESSION_ATTACH => {
                                let p = req.params.unwrap();
                                assert_eq!(p["session_id"], "sess-42");
                                assert_eq!(p["target"], "layer");
                                host_clone
                                    .reply(
                                        req.id,
                                        json!({
                                            "id": "sess-42",
                                            "state": "running",
                                            "attached": true,
                                            "layer_id": "layer-99"
                                        }),
                                    )
                                    .unwrap();
                            }
                            method::SESSION_TERMINATE => {
                                let p = req.params.unwrap();
                                assert_eq!(p["session_id"], "sess-42");
                                host_clone
                                    .reply(
                                        req.id,
                                        json!({ "terminated": true, "session_id": "sess-42" }),
                                    )
                                    .unwrap();
                            }
                            other => panic!("unexpected RPC method: {other}"),
                        }
                    }
                }
                saw_methods
            });

            // Wait briefly for client.ready to complete
            tokio::time::sleep(Duration::from_millis(120)).await;

            let res = host
                .call(
                    method::ACTION_INVOKE,
                    Some(json!({
                        "name": "exercise_phase4",
                        "ctx": { "origin": "key", "tab_id": "tab-1" }
                    })),
                )
                .await
                .unwrap();

            assert_eq!(res["opened_id"], "layer-1");
            assert_eq!(res["updated_w"], 0.9);
            assert_eq!(res["raised_z"], 2);
            assert_eq!(res["lowered_z"], 0);
            assert_eq!(res["focused"], true);
            assert_eq!(res["listed_count"], 1);
            assert_eq!(res["toggled_closed"], true);
            assert_eq!(res["toggled_opened_id"], "layer-2");
            assert_eq!(res["final_closed"], true);
            assert_eq!(res["session_count"], 1);
            assert_eq!(res["attached_id"], "sess-42");
            assert_eq!(res["terminated"], true);

            host.close();
            drop(host);
            let saw = driver.await.unwrap();
            assert!(saw.contains(&method::LAYER_OPEN.to_owned()));
            assert!(saw.contains(&method::LAYER_CLOSE.to_owned()));
            assert!(saw.contains(&method::LAYER_UPDATE.to_owned()));
            assert!(saw.contains(&method::LAYER_RAISE.to_owned()));
            assert!(saw.contains(&method::LAYER_LOWER.to_owned()));
            assert!(saw.contains(&method::LAYER_FOCUS.to_owned()));
            assert!(saw.contains(&method::LAYER_LIST.to_owned()));
            assert!(saw.contains(&method::SESSION_LIST.to_owned()));
            assert!(saw.contains(&method::SESSION_ATTACH.to_owned()));
            assert!(saw.contains(&method::SESSION_TERMINATE.to_owned()));

            let serve_res = tokio::time::timeout(Duration::from_secs(3), serve_handle)
                .await
                .unwrap()
                .unwrap();
            assert!(serve_res.is_ok(), "serve should exit cleanly: {serve_res:?}");

            let _ = fs::remove_dir_all(&dir);
        })
        .await;
}

#[tokio::test]
async fn phase5_check_validates_block_apis_offline() {
    let local = tokio::task::LocalSet::new();
    local
        .run_until(async {
            let dir = temp_test_dir("p5_check");

            // Valid script exercising all omg.block.* APIs offline
            let good_path = dir.join("good_blocks.lua");
            fs::write(
                &good_path,
                r#"
local listed = omg.block.list()
assert(type(listed) == "table" and type(listed.blocks) == "table")
local filtered = omg.block.list{ tab_id = "tab-1", container_kind = "base", flavor = "omg.terminal" }
assert(type(filtered.blocks) == "table")
assert(omg.block.describe("pane-1") == true)
assert(omg.block.describe{ block_id = "pane-1" } == true)
assert(omg.block.call("pane-1", "read", { scope = "viewport" }) == true)
assert(omg.block.call{ block_id = "pane-1", method = "title" } == true)
assert(omg.block.move{ block_id = "pane-1", target_pane_id = "pane-2", direction = "right" } == true)
assert(omg.block.float("pane-1") == true)
assert(omg.block.float{ block_id = "pane-1", bounds = { 0.1, 0.1, 0.8, 0.7 }, key = "floated" } == true)
assert(omg.block.dock("pane-1") == true)
assert(omg.block.dock{ block_id = "pane-1", tab_id = "tab-1", target_pane_id = "pane-2", direction = "down", focus = false } == true)
"#,
            )
            .unwrap();

            let good_report = run_check(&CheckArgs {
                path: good_path,
                resources_lua: None,
            })
            .await
            .unwrap();
            assert!(
                good_report.is_ok(),
                "expected no diagnostics for valid block script, got: {:?}",
                good_report.diagnostics
            );

            // Invalid script catching validation errors via check diagnostics
            let bad_path = dir.join("bad_blocks.lua");
            fs::write(
                &bad_path,
                r#"
omg.block.list{ container_kind = "dock" }
omg.block.list{ flavor = "omg.unknown" }
omg.block.describe("")
omg.block.call("pane-1", "")
omg.block.move{ block_id = "pane-1" }
omg.block.move{ block_id = "pane-1", target_pane_id = "p2", target_layer_id = "l1" }
omg.block.float{ block_id = "pane-1", bounds = { 0.7, 0.1, 0.5, 0.5 } }
omg.block.dock{ block_id = "pane-1", direction = "diagonal" }
"#,
            )
            .unwrap();

            let bad_report = run_check(&CheckArgs {
                path: bad_path,
                resources_lua: None,
            })
            .await
            .unwrap();
            assert!(
                !bad_report.is_ok(),
                "expected diagnostics for invalid block calls"
            );
            assert_eq!(
                bad_report.diagnostics.len(),
                8,
                "expected 8 diagnostics, got: {:?}",
                bad_report.diagnostics
            );

            let _ = fs::remove_dir_all(&dir);
        })
        .await;
}

#[tokio::test]
async fn phase5_blocks_e2e_rpc_round_trip() {
    let local = tokio::task::LocalSet::new();
    local
        .run_until(async {
            let dir = temp_test_dir("p5_e2e");
            let sock = dir.join("control.sock");
            let state_dir = dir.join("state");
            let init_lua = dir.join("init.lua");

            fs::write(
                &init_lua,
                r#"
-- Calling omg.block.* during init.lua load must fail with invalid_context
local load_ok, load_err = omg.block.list()
assert(not load_ok and load_err.code == "invalid_context")

omg.action{
  name = "exercise_phase5",
  title = "Exercise Phase 5",
  run = function(ctx)
    local listed = omg.block.list{ tab_id = ctx.tab_id, container_kind = "base" }
    local described = omg.block.describe("pane-1")
    local called = omg.block.call("pane-1", "read", { scope = "viewport" })
    local called_tbl = omg.block.call{ block_id = "pane-1", method = "title" }
    local moved = omg.block.move{
      block_id = "pane-1",
      target_pane_id = "pane-2",
      direction = "right",
      focus = true,
    }
    local floated = omg.block.float{
      block_id = "pane-1",
      bounds = { 0.1, 0.1, 0.8, 0.7 },
      key = "floated-pane-1",
      escape = "ignore",
    }
    local docked = omg.block.dock{
      block_id = "pane-1",
      tab_id = "tab-1",
      target_pane_id = "pane-2",
      direction = "down",
      focus = false,
    }
    return {
      listed_count = #listed.blocks,
      described_flavor = described.flavor,
      called_text = called.result.text,
      called_title = called_tbl.result.title,
      moved_kind = moved.container.kind,
      floated_layer_id = floated.layer.id,
      floated_block_kind = floated.block.container.kind,
      docked_kind = docked.container.kind,
    }
  end,
}
"#,
            )
            .unwrap();

            let listener = UnixListener::bind(&sock).unwrap();
            let serve_args = ServeArgs {
                socket: sock.clone(),
                token: None,
                instance: "user".to_owned(),
                config: init_lua,
                generation: 1,
                state_dir: Some(state_dir),
                resources_lua: None,
                plugin_dir: None,
            };
            let serve_handle = tokio::task::spawn_local(async move {
                run_serve_with_options(&serve_args, fast_peer_config(), false).await
            });

            let (stream, _) = listener.accept().await.unwrap();
            let (host, mut rx) = RpcPeer::from_stream(stream, fast_peer_config());
            let host_clone = host.clone();

            let driver = tokio::task::spawn_local(async move {
                let mut saw_methods = Vec::new();
                while let Some(msg) = rx.recv().await {
                    if let IncomingMessage::Request(req) = msg {
                        saw_methods.push(req.method.clone());
                        match req.method.as_str() {
                            method::CLIENT_HELLO => {
                                host_clone
                                    .reply(
                                        req.id,
                                        json!({
                                            "protocol": 2,
                                            "principal": { "kind": "user" },
                                            "granted": [
                                                "events", "actions", "ui.prompt", "slots",
                                                "layer", "topology.write", "pane.read", "pane.write"
                                            ],
                                            "host": { "app_version": "0.28.0", "channel": "dev" },
                                            "limits": { "max_frame_bytes": 1048576, "max_pending_events": 4096 }
                                        }),
                                    )
                                    .unwrap();
                            }
                            method::ACTION_REGISTER
                            | method::KEYMAP_APPLY
                            | method::CLIENT_READY
                            | method::CLIENT_BYE => {
                                host_clone
                                    .reply(req.id, json!({ "ok": true }))
                                    .unwrap();
                            }
                            method::BLOCK_LIST => {
                                let p = req.params.unwrap();
                                assert_eq!(p["tab_id"], "tab-1");
                                assert_eq!(p["container_kind"], "base");
                                host_clone
                                    .reply(
                                        req.id,
                                        json!({
                                            "blocks": [
                                                {
                                                    "id": "pane-1",
                                                    "flavor": "omg.terminal",
                                                    "container": { "kind": "base", "tab_id": "tab-1" },
                                                    "label": "shell",
                                                    "is_focused": true,
                                                    "content": { "pane_id": "pane-1", "cwd": "/tmp" }
                                                }
                                            ]
                                        }),
                                    )
                                    .unwrap();
                            }
                            method::BLOCK_DESCRIBE => {
                                let p = req.params.unwrap();
                                assert_eq!(p["block_id"], "pane-1");
                                host_clone
                                    .reply(
                                        req.id,
                                        json!({
                                            "id": "pane-1",
                                            "flavor": "omg.terminal",
                                            "container": { "kind": "base", "tab_id": "tab-1" },
                                            "is_focused": true,
                                            "content": { "pane_id": "pane-1" }
                                        }),
                                    )
                                    .unwrap();
                            }
                            method::BLOCK_CALL => {
                                let p = req.params.unwrap();
                                assert_eq!(p["block_id"], "pane-1");
                                match p["method"].as_str().unwrap() {
                                    "read" => {
                                        assert_eq!(p["params"]["scope"], "viewport");
                                        host_clone
                                            .reply(
                                                req.id,
                                                json!({
                                                    "block_id": "pane-1",
                                                    "method": "read",
                                                    "result": { "text": "hello world" }
                                                }),
                                            )
                                            .unwrap();
                                    }
                                    "title" => {
                                        host_clone
                                            .reply(
                                                req.id,
                                                json!({
                                                    "block_id": "pane-1",
                                                    "method": "title",
                                                    "result": { "title": "zsh" }
                                                }),
                                            )
                                            .unwrap();
                                    }
                                    other => panic!("unexpected block.call sub-method: {other}"),
                                }
                            }
                            method::BLOCK_MOVE => {
                                let p = req.params.unwrap();
                                assert_eq!(p["block_id"], "pane-1");
                                assert_eq!(p["target_pane_id"], "pane-2");
                                assert_eq!(p["direction"], "right");
                                host_clone
                                    .reply(
                                        req.id,
                                        json!({
                                            "id": "pane-1",
                                            "flavor": "omg.terminal",
                                            "container": { "kind": "base", "tab_id": "tab-1" },
                                            "is_focused": true,
                                            "content": { "pane_id": "pane-1" }
                                        }),
                                    )
                                    .unwrap();
                            }
                            method::BLOCK_FLOAT => {
                                let p = req.params.unwrap();
                                assert_eq!(p["block_id"], "pane-1");
                                assert_eq!(p["bounds"], json!([0.1, 0.1, 0.8, 0.7]));
                                assert_eq!(p["key"], "floated-pane-1");
                                assert_eq!(p["escape"], "ignore");
                                host_clone
                                    .reply(
                                        req.id,
                                        json!({
                                            "block": {
                                                "id": "pane-1",
                                                "flavor": "omg.terminal",
                                                "container": {
                                                    "kind": "layer",
                                                    "tab_id": "tab-1",
                                                    "layer_id": "layer-float-1",
                                                    "layer_key": "floated-pane-1"
                                                },
                                                "is_focused": true,
                                                "content": { "pane_id": "pane-1" }
                                            },
                                            "layer": {
                                                "id": "layer-float-1",
                                                "tab_id": "tab-1",
                                                "key": "floated-pane-1",
                                                "bounds": [0.1, 0.1, 0.8, 0.7],
                                                "z_index": 0,
                                                "is_focused": true,
                                                "modal": false,
                                                "escape": "ignore",
                                                "outside_click": "default",
                                                "on_close": "terminate",
                                                "persist": false,
                                                "blocks": [
                                                    {
                                                        "id": "pane-1",
                                                        "flavor": "omg.terminal",
                                                        "pane_id": "pane-1"
                                                    }
                                                ]
                                            }
                                        }),
                                    )
                                    .unwrap();
                            }
                            method::BLOCK_DOCK => {
                                let p = req.params.unwrap();
                                assert_eq!(p["block_id"], "pane-1");
                                assert_eq!(p["tab_id"], "tab-1");
                                assert_eq!(p["target_pane_id"], "pane-2");
                                assert_eq!(p["direction"], "down");
                                assert_eq!(p["focus"], false);
                                host_clone
                                    .reply(
                                        req.id,
                                        json!({
                                            "id": "pane-1",
                                            "flavor": "omg.terminal",
                                            "container": { "kind": "base", "tab_id": "tab-1" },
                                            "is_focused": false,
                                            "content": { "pane_id": "pane-1" }
                                        }),
                                    )
                                    .unwrap();
                            }
                            other => panic!("unexpected RPC method: {other}"),
                        }
                    }
                }
                saw_methods
            });

            tokio::time::sleep(Duration::from_millis(120)).await;

            let res = host
                .call(
                    method::ACTION_INVOKE,
                    Some(json!({
                        "name": "exercise_phase5",
                        "ctx": { "origin": "key", "tab_id": "tab-1" }
                    })),
                )
                .await
                .unwrap();

            assert_eq!(res["listed_count"], 1);
            assert_eq!(res["described_flavor"], "omg.terminal");
            assert_eq!(res["called_text"], "hello world");
            assert_eq!(res["called_title"], "zsh");
            assert_eq!(res["moved_kind"], "base");
            assert_eq!(res["floated_layer_id"], "layer-float-1");
            assert_eq!(res["floated_block_kind"], "layer");
            assert_eq!(res["docked_kind"], "base");

            host.close();
            drop(host);
            let saw = driver.await.unwrap();
            assert!(saw.contains(&method::BLOCK_LIST.to_owned()));
            assert!(saw.contains(&method::BLOCK_DESCRIBE.to_owned()));
            assert!(saw.contains(&method::BLOCK_CALL.to_owned()));
            assert!(saw.contains(&method::BLOCK_MOVE.to_owned()));
            assert!(saw.contains(&method::BLOCK_FLOAT.to_owned()));
            assert!(saw.contains(&method::BLOCK_DOCK.to_owned()));

            let serve_res = tokio::time::timeout(Duration::from_secs(3), serve_handle)
                .await
                .unwrap()
                .unwrap();
            assert!(serve_res.is_ok(), "serve should exit cleanly: {serve_res:?}");

            let _ = fs::remove_dir_all(&dir);
        })
        .await;
}

#[tokio::test]
async fn e2e_phase6_plugin_sandbox_restricted_capabilities_and_isolation() {
    use std::os::unix::fs::PermissionsExt;

    let local = tokio::task::LocalSet::new();
    local
        .run_until(async {
            let dir = temp_test_dir("phase6_plugin_sandbox");
            let sock = dir.join("v1.sock");
            let state_dir = dir.join("state");
            let plugin_dir = dir.join("plugins/com.example.ports");
            let res_lua = dir.join("resources_lua");
            let outside_dir = dir.join("outside");
            fs::create_dir_all(plugin_dir.join("lib")).unwrap();
            fs::create_dir_all(&res_lua).unwrap();
            fs::create_dir_all(&outside_dir).unwrap();

            fs::write(plugin_dir.join("lib/util.lua"), "return { v = 'util_ok' }").unwrap();
            fs::write(res_lua.join("sdk.lua"), "return { v = 'sdk_ok' }").unwrap();
            fs::write(outside_dir.join("secret.lua"), "return { v = 'leaked' }").unwrap();
            std::os::unix::fs::symlink(
                outside_dir.join("secret.lua"),
                plugin_dir.join("bad_link.lua"),
            )
            .unwrap();

            let init_lua = plugin_dir.join("init.lua");
            fs::write(
                &init_lua,
                r#"
local util = require("lib.util")
local sdk = require("sdk")

-- Traversal and escaping symlink must fail
local ok_trav = pcall(require, "../outside/secret")
assert(not ok_trav, "traversal require must be blocked")
local ok_sym = pcall(require, "bad_link")
assert(not ok_sym, "escaping symlink require must be blocked")

-- Dangerous stdlib globals must be absent
assert(io == nil and debug == nil and dofile == nil and loadfile == nil)
assert(package.loadlib == nil and package.cpath == "")
assert(os.getenv == nil and os.remove == nil and os.execute == nil and os.exit == nil)
assert(type(os.time()) == "number")

-- Plugins cannot directly bind or unbind keys
local bind_ok, bind_err = omg.bind("cmd+shift+k", "pane.zoom")
assert(bind_ok == nil and bind_err.code == "capability_denied")
local unbind_ok, unbind_err = omg.unbind("cmd+shift+k")
assert(unbind_ok == nil and unbind_err.code == "capability_denied")

-- Unprefixed action gets auto-prefixed with `com.example.ports.`
omg.action{
  name = "inspect",
  title = "Inspect Ports",
  run = function(ctx)
    local exec_res, exec_err = omg.exec({ "/bin/echo", "blocked" })
    local start_res, start_err = omg.exec.start({ "/bin/echo", "blocked" })
    omg.state.set("last_util", util.v)
    return {
      util = util.v,
      sdk = sdk.v,
      exec_denied = (exec_res == nil and exec_err ~= nil and exec_err.code == "capability_denied"),
      start_denied = (start_res == nil and start_err ~= nil and start_err.code == "capability_denied"),
      state_val = omg.state.get("last_util"),
    }
  end,
}

-- Already-prefixed action must not be double-prefixed
omg.action{
  name = "com.example.ports.status",
  title = "Ports Status",
  run = function()
    return { status = "ok" }
  end,
}
"#,
            )
            .unwrap();

            let listener = UnixListener::bind(&sock).unwrap();
            let serve_args = ServeArgs {
                socket: sock.clone(),
                config: init_lua,
                instance: "plugin:com.example.ports".to_owned(),
                generation: 2,
                token: Some("plugin-tok-1".to_owned()),
                state_dir: Some(state_dir.clone()),
                resources_lua: Some(res_lua),
                plugin_dir: Some(plugin_dir),
            };
            let serve_handle = tokio::task::spawn_local(async move {
                run_serve_with_options(&serve_args, fast_peer_config(), false).await
            });

            let (stream, _) = listener.accept().await.unwrap();
            let (host, mut rx) = RpcPeer::from_stream(stream, fast_peer_config());

            // 1. client.hello -> reply with plugin principal & restricted capabilities (NO process.exec)
            let hello = match rx.recv().await.unwrap() {
                IncomingMessage::Request(r) => r,
                other => panic!("expected hello, got {other:?}"),
            };
            assert_eq!(hello.method, method::CLIENT_HELLO);
            let hp = hello.params.unwrap();
            assert_eq!(hp["client"]["instance"], "plugin:com.example.ports");
            assert_eq!(hp["token"], "plugin-tok-1");
            host.reply(
                hello.id,
                json!({
                    "protocol": 2,
                    "principal": { "kind": "plugin", "id": "com.example.ports" },
                    "granted": ["events", "actions", "slots"],
                    "host": { "app_version": "0.30.0", "channel": "dev" },
                    "limits": { "max_frame_bytes": 1048576, "max_pending_events": 4096 }
                }),
            )
            .unwrap();

            // 2. Collect action.register + client.ready; verify NO keymap.apply
            let mut registered_actions = Vec::new();
            let mut saw_keymap_apply = false;
            let mut saw_ready = false;
            while !saw_ready {
                let req = match rx.recv().await.unwrap() {
                    IncomingMessage::Request(r) => r,
                    other => panic!("expected request during startup, got {other:?}"),
                };
                match req.method.as_str() {
                    "action.register" => {
                        let name = req.params.as_ref().unwrap()["name"]
                            .as_str()
                            .unwrap()
                            .to_owned();
                        registered_actions.push(name);
                        host.reply(req.id, json!({ "ok": true })).unwrap();
                    }
                    method::KEYMAP_APPLY => {
                        saw_keymap_apply = true;
                        host.reply(req.id, json!({ "ok": true })).unwrap();
                    }
                    method::CLIENT_READY => {
                        saw_ready = true;
                        assert_eq!(req.params.as_ref().unwrap()["generation"], 2);
                        host.reply(req.id, json!({ "ok": true })).unwrap();
                    }
                    other => panic!("unexpected startup RPC `{other}`"),
                }
            }

            assert!(!saw_keymap_apply, "plugin must not send keymap.apply");
            assert_eq!(
                registered_actions,
                vec!["com.example.ports.inspect", "com.example.ports.status"]
            );

            // 3. Invoke com.example.ports.inspect
            let res = host
                .call(
                    "action.invoke",
                    Some(json!({
                        "name": "com.example.ports.inspect",
                        "ctx": { "origin": "palette" }
                    })),
                )
                .await
                .unwrap();

            assert_eq!(res["util"], "util_ok");
            assert_eq!(res["sdk"], "sdk_ok");
            assert_eq!(res["exec_denied"], true);
            assert_eq!(res["start_denied"], true);
            assert_eq!(res["state_val"], "util_ok");

            // 4. Verify plugin state file isolation & 0600 permissions
            let state_file = state_dir.join("plugin_com.example.ports.json");
            assert!(state_file.exists(), "expected {}", state_file.display());
            let mode = fs::metadata(&state_file).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
            let state_json: Value =
                serde_json::from_str(&fs::read_to_string(&state_file).unwrap()).unwrap();
            assert_eq!(state_json["last_util"], "util_ok");

            host.close();
            drop(host);
            let serve_res = tokio::time::timeout(Duration::from_secs(3), serve_handle)
                .await
                .unwrap()
                .unwrap();
            assert!(serve_res.is_ok(), "serve should exit cleanly: {serve_res:?}");

            let _ = fs::remove_dir_all(&dir);
        })
        .await;
}

#[tokio::test]
async fn e2e_phase6_plugin_with_process_exec_grant_can_exec() {
    let local = tokio::task::LocalSet::new();
    local
        .run_until(async {
            let dir = temp_test_dir("phase6_plugin_exec");
            let sock = dir.join("v1.sock");
            let plugin_dir = dir.join("plugins/com.example.runner");
            fs::create_dir_all(&plugin_dir).unwrap();

            let init_lua = plugin_dir.join("init.lua");
            fs::write(
                &init_lua,
                r#"
omg.action{
  name = "run_echo",
  title = "Run Echo",
  run = function()
    local r1 = omg.exec({ "/bin/echo", "from_plugin" })
    local h = omg.exec.start({ "/bin/echo", "from_start" })
    local r2 = h:wait()
    return {
      ok1 = r1.ok,
      out1 = r1.stdout:gsub("%s+$", ""),
      ok2 = r2.ok,
      out2 = r2.stdout:gsub("%s+$", ""),
    }
  end,
}
"#,
            )
            .unwrap();

            let listener = UnixListener::bind(&sock).unwrap();
            let serve_args = ServeArgs {
                socket: sock.clone(),
                config: init_lua,
                instance: "plugin:com.example.runner".to_owned(),
                generation: 1,
                token: Some("plugin-tok-exec".to_owned()),
                state_dir: None,
                resources_lua: None,
                plugin_dir: Some(plugin_dir),
            };
            let serve_handle = tokio::task::spawn_local(async move {
                run_serve_with_options(&serve_args, fast_peer_config(), false).await
            });

            let (stream, _) = listener.accept().await.unwrap();
            let (host, mut rx) = RpcPeer::from_stream(stream, fast_peer_config());

            let hello = match rx.recv().await.unwrap() {
                IncomingMessage::Request(r) => r,
                other => panic!("expected hello, got {other:?}"),
            };
            host.reply(
                hello.id,
                json!({
                    "protocol": 2,
                    "principal": { "kind": "plugin", "id": "com.example.runner" },
                    "granted": ["actions", "process.exec"],
                    "host": { "app_version": "0.30.0", "channel": "dev" },
                    "limits": { "max_frame_bytes": 1048576, "max_pending_events": 4096 }
                }),
            )
            .unwrap();

            loop {
                let req = match rx.recv().await.unwrap() {
                    IncomingMessage::Request(r) => r,
                    other => panic!("expected startup request, got {other:?}"),
                };
                let is_ready = req.method == method::CLIENT_READY;
                host.reply(req.id, json!({ "ok": true })).unwrap();
                if is_ready {
                    break;
                }
            }

            let res = host
                .call(
                    "action.invoke",
                    Some(json!({
                        "name": "com.example.runner.run_echo",
                        "ctx": { "origin": "palette" }
                    })),
                )
                .await
                .unwrap();

            assert_eq!(res["ok1"], true);
            assert_eq!(res["out1"], "from_plugin");
            assert_eq!(res["ok2"], true);
            assert_eq!(res["out2"], "from_start");

            host.close();
            drop(host);
            let serve_res = tokio::time::timeout(Duration::from_secs(3), serve_handle)
                .await
                .unwrap()
                .unwrap();
            assert!(
                serve_res.is_ok(),
                "serve should exit cleanly: {serve_res:?}"
            );

            let _ = fs::remove_dir_all(&dir);
        })
        .await;
}
