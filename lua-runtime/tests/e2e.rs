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
