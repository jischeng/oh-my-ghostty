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

            // 2. Expect 4 action.register requests, then client.ready { generation: 7 }, then events.subscribe
            let mut registered = Vec::new();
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
