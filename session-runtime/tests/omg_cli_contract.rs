//! Unit and end-to-end JSON-RPC 2.0 v1 contract tests for the standalone `omg` CLI.
use std::{
    io::{BufRead, BufReader, Write},
    os::unix::net::UnixListener,
    path::{Path, PathBuf},
    process::{Command, Output},
    sync::{Arc, Mutex},
    thread,
};

use omg_session_runtime::omg_cli::{
    commands::{parse_global_flags, GlobalContext},
    format::parse_duration_ms,
    protocol::{error_code, RpcRequest},
    transport::{
        bundle_identifier_for_channel, channel_for_bundle_identifier, compute_init_lua_path,
        compute_socket_path, config_directory_name, normalize_channel, support_directory_name,
        MAX_SUN_PATH_BYTES,
    },
    EXIT_ERR, EXIT_OK, EXIT_TIMEOUT, EXIT_UNAVAILABLE, EXIT_USAGE,
};
use serde_json::{json, Value};

fn omg_bin() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_omg"))
}

struct MockControlServer {
    socket_path: PathBuf,
    recorded: Arc<Mutex<Vec<RpcRequest>>>,
    _dir: PathBuf,
}

impl MockControlServer {
    fn start<F>(name: &str, handler: F) -> Self
    where
        F: Fn(&RpcRequest, &mut std::os::unix::net::UnixStream) + Send + Sync + 'static,
    {
        let nonce = omg_session_runtime::record::nonce().unwrap_or_else(|_| "0".into());
        let short_nonce = &nonce[..8.min(nonce.len())];
        let dir = PathBuf::from(format!(
            "/tmp/omg-t-{name}-{}-{short_nonce}",
            std::process::id(),
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let socket_path = dir.join("v1.sock");
        let listener = UnixListener::bind(&socket_path).unwrap();
        let recorded = Arc::new(Mutex::new(Vec::new()));
        let recorded_clone = Arc::clone(&recorded);
        let handler = Arc::new(handler);

        thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(stream) = stream else { break };
                let recorded_req = Arc::clone(&recorded_clone);
                let handler_fn = Arc::clone(&handler);
                thread::spawn(move || {
                    let mut writer = stream.try_clone().unwrap();
                    let mut reader = BufReader::new(stream);
                    let mut line = String::new();
                    if reader.read_line(&mut line).ok().unwrap_or(0) == 0 {
                        return;
                    }
                    let req: RpcRequest = serde_json::from_str(line.trim()).unwrap();
                    recorded_req.lock().unwrap().push(req.clone());
                    handler_fn(&req, &mut writer);
                });
            }
        });

        Self {
            socket_path,
            recorded,
            _dir: dir,
        }
    }

    fn run_omg(&self, args: &[&str], extra_env: &[(&str, &str)]) -> Output {
        let mut cmd = Command::new(omg_bin());
        cmd.env("OMG_CONTROL_SOCKET", &self.socket_path)
            .env_remove("OMG_PANE_ID")
            .env_remove("OMG_SESSION_ID")
            .env_remove("OH_MY_GHOSTTY_SESSION")
            .args(args);
        for (k, v) in extra_env {
            cmd.env(k, v);
        }
        cmd.output().unwrap()
    }

    fn requests(&self) -> Vec<RpcRequest> {
        self.recorded.lock().unwrap().clone()
    }
}

impl Drop for MockControlServer {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self._dir);
    }
}

fn write_result(stream: &mut std::os::unix::net::UnixStream, req: &RpcRequest, result: Value) {
    let resp = json!({
        "jsonrpc": "2.0",
        "id": req.id,
        "result": result,
    });
    let mut line = serde_json::to_vec(&resp).unwrap();
    line.push(b'\n');
    stream.write_all(&line).unwrap();
}

fn write_error(
    stream: &mut std::os::unix::net::UnixStream,
    req: &RpcRequest,
    code: i64,
    message: &str,
    data: Option<Value>,
) {
    let mut err = json!({ "code": code, "message": message });
    if let Some(d) = data {
        err["data"] = d;
    }
    let resp = json!({
        "jsonrpc": "2.0",
        "id": req.id,
        "error": err,
    });
    let mut line = serde_json::to_vec(&resp).unwrap();
    line.push(b'\n');
    stream.write_all(&line).unwrap();
}

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

#[test]
fn socket_path_and_channel_mappings_match_swift_contract() {
    assert_eq!(normalize_channel(None), "release");
    assert_eq!(normalize_channel(Some("unknown")), "release");
    assert_eq!(normalize_channel(Some("debug")), "debug");
    assert_eq!(
        normalize_channel(Some("debug-workspace")),
        "debug-workspace"
    );
    assert_eq!(normalize_channel(Some("debug-pty")), "debug-pty");

    assert_eq!(support_directory_name("release"), "OMG");
    assert_eq!(support_directory_name("debug"), "OMG Dev");
    assert_eq!(
        support_directory_name("debug-workspace"),
        "OMG Dev Workspace"
    );
    assert_eq!(support_directory_name("debug-pty"), "OMG Dev PTY");

    assert_eq!(bundle_identifier_for_channel("release"), "com.jischeng.omg");
    assert_eq!(
        bundle_identifier_for_channel("debug"),
        "com.jischeng.omg.debug"
    );
    assert_eq!(
        channel_for_bundle_identifier("com.jischeng.omg.debug.workspace"),
        Some("debug-workspace")
    );

    let short = compute_socket_path(
        "debug",
        Path::new("/Users/a/Library/Application Support"),
        501,
    );
    assert_eq!(
        short,
        PathBuf::from("/Users/a/Library/Application Support/OMG Dev/control/v1.sock")
    );
    assert!(short.to_string_lossy().len() <= MAX_SUN_PATH_BYTES);

    let long_base = PathBuf::from(format!(
        "/Users/{}/Library/Application Support",
        "x".repeat(90)
    ));
    let fallback = compute_socket_path("debug-pty", &long_base, 501);
    assert_eq!(
        fallback,
        PathBuf::from("/tmp/omg-control-501-debug-pty/v1.sock")
    );
}

#[test]
fn duration_parser_handles_units_and_rejects_invalid() {
    assert_eq!(parse_duration_ms("500ms").unwrap(), 500);
    assert_eq!(parse_duration_ms("10s").unwrap(), 10_000);
    assert_eq!(parse_duration_ms("1.5s").unwrap(), 1_500);
    assert_eq!(parse_duration_ms("2m").unwrap(), 120_000);
    assert_eq!(parse_duration_ms("1h").unwrap(), 3_600_000);
    assert_eq!(parse_duration_ms("30").unwrap(), 30_000);
    assert!(parse_duration_ms("").is_err());
    assert!(parse_duration_ms("-5s").is_err());
    assert!(parse_duration_ms("abc").is_err());
}

#[test]
fn global_flags_extract_before_double_dash_only() {
    let mut ctx = GlobalContext::from_env();
    let args: Vec<String> = [
        "--json",
        "--channel=debug",
        "--no-launch",
        "run",
        "--",
        "echo",
        "--json",
        "--socket",
        "foo",
    ]
    .iter()
    .map(|s| (*s).to_owned())
    .collect();
    let rest = parse_global_flags(&args, &mut ctx).unwrap();
    assert!(ctx.json);
    assert!(ctx.client.no_launch);
    assert_eq!(ctx.client.channel_override.as_deref(), Some("debug"));
    assert_eq!(rest, vec!["run", "--", "echo", "--json", "--socket", "foo"]);
}

// ---------------------------------------------------------------------------
// End-to-end JSON-RPC 2.0 contract tests
// ---------------------------------------------------------------------------

#[test]
fn contract_workspace_window_tab_pane_and_quick_terminal() {
    let srv = MockControlServer::start("core-rpc", |req, stream| match req.method.as_str() {
        "workspace.list" => write_result(
            stream,
            req,
            json!({
                "workspaces": [{
                    "id": "ws-1", "name": "Main", "is_active": true, "window_count": 1, "tab_count": 2
                }]
            }),
        ),
        "workspace.switch" => write_result(
            stream,
            req,
            json!({ "workspace": { "id": "ws-2", "name": "Work", "is_active": true, "window_count": 1, "tab_count": 1 } }),
        ),
        "window.list" => write_result(
            stream,
            req,
            json!({
                "windows": [{
                    "id": "win-1", "title": "OMG", "workspace_id": "ws-1", "workspace_name": "Main",
                    "is_focused": true, "is_fullscreen": false, "is_parked": false, "tab_count": 1, "active_tab_id": "tab-1"
                }]
            }),
        ),
        "tab.list" => write_result(
            stream,
            req,
            json!({
                "tabs": [{
                    "id": "tab-1", "window_id": "win-1", "workspace_id": "ws-1", "workspace_name": "Main",
                    "title": "zsh", "index": 0, "is_selected": true, "is_focused": true, "is_parked": false,
                    "pane_count": 1, "active_pane_id": "pane-1"
                }]
            }),
        ),
        "pane.split" => write_result(
            stream,
            req,
            json!({
                "pane": {
                    "id": "pane-2", "tab_id": "tab-1", "window_id": "win-1", "workspace_id": "ws-1",
                    "workspace_name": "Main", "title": "cmd", "cwd": "/tmp", "is_focused": false,
                    "is_zoomed": false, "is_readonly": false, "is_parked": false,
                    "process_exited": false, "blocks_programmatic_input": false, "cols": 80, "rows": 24
                },
                "tab_id": "tab-1",
                "window_id": "win-1"
            }),
        ),
        "pane.read" => write_result(
            stream,
            req,
            json!({
                "pane_id": "pane-2", "scope": "scrollback", "text": "hello world\n",
                "truncated": false, "cols": 80, "rows": 24
            }),
        ),
        "quick_terminal.toggle" => write_result(stream, req, json!({ "visible": true })),
        "doctor" => write_result(
            stream,
            req,
            json!({
                "ok": true, "protocol_version": 1, "channel": "debug", "app_version": "0.9.0",
                "ghostty_version": "1.3.0", "build_mode": ".fast", "pid": 1234,
                "socket_path": "/tmp/v1.sock", "workspace_count": 1, "window_count": 1,
                "tab_count": 2, "pane_count": 3, "active_connections": 1
            }),
        ),
        other => write_error(stream, req, error_code::METHOD_NOT_FOUND, other, None),
    });

    // workspace list (human)
    let out = srv.run_omg(&["workspace", "list"], &[]);
    assert_eq!(out.status.code(), Some(EXIT_OK));
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(stdout.contains("ws-1") && stdout.contains("Main"));

    // pane split with OMG_SESSION_ID fallback anchor, --focus=false, --ratio, --env, -- <cmd>
    let out = srv.run_omg(
        &[
            "pane",
            "split",
            "--direction",
            "right",
            "--ratio",
            "0.4",
            "--focus=false",
            "--cwd",
            "/tmp",
            "--env",
            "FOO=bar",
            "--",
            "echo",
            "hi",
        ],
        &[
            ("OMG_SESSION_ID", "sess-anchor-1"),
            ("OH_MY_GHOSTTY_SESSION", "tab-anchor-1"),
        ],
    );
    assert_eq!(out.status.code(), Some(EXIT_OK));
    assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "pane-2");

    // pane read
    let out = srv.run_omg(
        &[
            "pane",
            "read",
            "--pane",
            "pane-2",
            "--scope",
            "scrollback",
            "--lines",
            "50",
        ],
        &[],
    );
    assert_eq!(out.status.code(), Some(EXIT_OK));
    assert_eq!(String::from_utf8_lossy(&out.stdout), "hello world\n");

    // quick-terminal toggle --json
    let out = srv.run_omg(&["--json", "quick-terminal", "toggle"], &[]);
    assert_eq!(out.status.code(), Some(EXIT_OK));
    let v: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(v["visible"], json!(true));

    // doctor --json
    let out = srv.run_omg(&["doctor", "--json"], &[]);
    assert_eq!(out.status.code(), Some(EXIT_OK));
    let v: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(v["protocol_version"], json!(1));

    // Verify recorded pane.split request payload matches Swift schema #7
    let reqs = srv.requests();
    let split_req = reqs.iter().find(|r| r.method == "pane.split").unwrap();
    let p = split_req.params.as_ref().unwrap();
    assert_eq!(p["direction"], json!("right"));
    assert_eq!(p["ratio"], json!(0.4));
    assert_eq!(p["focus"], json!(false));
    assert_eq!(p["cwd"], json!("/tmp"));
    assert_eq!(p["command"], json!(["echo", "hi"]));
    assert_eq!(p["env"]["FOO"], json!("bar"));
    assert_eq!(p["env"]["PWD"], json!("/tmp"));
    assert!(p["env"]["PATH"].is_string());
    assert_eq!(p["caller_pane"], json!("sess-anchor-1"));
    assert_eq!(p["caller_tab"], json!("tab-anchor-1"));
}

#[test]
fn contract_run_wait_exit_codes_timeout_and_closed_pane() {
    let srv = MockControlServer::start("run-wait", |req, stream| match req.method.as_str() {
        "run" => {
            let p = req.params.as_ref().unwrap();
            let cmd = p["command"][0].as_str().unwrap_or("");
            match cmd {
                "exit42" => write_result(
                    stream,
                    req,
                    json!({
                        "pane_id": "p-42", "tab_id": "t-1", "reason": "exited",
                        "exit_code": 42, "output": "boom\n", "truncated": false
                    }),
                ),
                "killed" => write_result(
                    stream,
                    req,
                    json!({
                        "pane_id": "p-9", "tab_id": "t-1", "reason": "exited",
                        "signal": 9
                    }),
                ),
                "closed" => write_result(
                    stream,
                    req,
                    json!({
                        "pane_id": "p-closed", "tab_id": "t-1", "reason": "closed"
                    }),
                ),
                "slow" => write_error(
                    stream,
                    req,
                    error_code::TIMEOUT,
                    "timed out waiting for pane",
                    Some(json!({ "pane_id": "p-slow" })),
                ),
                _ => write_result(
                    stream,
                    req,
                    json!({ "pane": { "id": "p-ok", "tab_id": "t-1", "title": "ok", "is_focused": true, "is_zoomed": false, "is_readonly": false, "is_parked": false, "process_exited": false, "blocks_programmatic_input": false }, "tab_id": "t-1" }),
                ),
            }
        }
        "pane.send" => write_error(
            stream,
            req,
            error_code::BLOCKED,
            "pane blocks programmatic input (password prompt)",
            None,
        ),
        _ => write_error(stream, req, error_code::METHOD_NOT_FOUND, "unknown", None),
    });

    // Real exit code 42 + --output
    let out = srv.run_omg(
        &[
            "run",
            "--split",
            "down",
            "--wait",
            "--output",
            "--timeout",
            "5s",
            "--keep-open",
            "--",
            "exit42",
        ],
        &[],
    );
    assert_eq!(out.status.code(), Some(42));
    assert_eq!(String::from_utf8_lossy(&out.stdout), "boom\n");

    // Signal 9 -> 128 + 9 = 137
    let out = srv.run_omg(&["run", "--tab", "--wait", "--", "killed"], &[]);
    assert_eq!(out.status.code(), Some(137));

    // Manual close -> exit 1 + stderr notice
    let out = srv.run_omg(&["run", "--wait", "--", "closed"], &[]);
    assert_eq!(out.status.code(), Some(EXIT_ERR));
    assert!(String::from_utf8_lossy(&out.stderr).contains("closed"));

    // Timeout -> exit 124
    let out = srv.run_omg(&["run", "--wait", "--timeout", "100ms", "--", "slow"], &[]);
    assert_eq!(out.status.code(), Some(EXIT_TIMEOUT));

    // Blocked password pane -> exit 1
    let out = srv.run_omg(&["pane", "send", "--pane", "p-1", "secret", "--enter"], &[]);
    assert_eq!(out.status.code(), Some(EXIT_ERR));
    assert!(String::from_utf8_lossy(&out.stderr).contains("password"));
}

#[test]
fn contract_pane_events_streams_ndjson_notifications() {
    let srv = MockControlServer::start("events", |req, stream| {
        assert_eq!(req.method, "pane.events");
        write_result(stream, req, json!({ "subscribed": true }));
        let ev1 = json!({
            "jsonrpc": "2.0",
            "method": "pane.event",
            "params": { "event": "title_changed", "pane_id": "p-1", "timestamp_ms": 1000, "title": "vim" }
        });
        let ev2 = json!({
            "jsonrpc": "2.0",
            "method": "pane.event",
            "params": { "event": "child_exited", "pane_id": "p-1", "timestamp_ms": 2000, "exit_code": 0 }
        });
        for ev in [ev1, ev2] {
            let mut line = serde_json::to_vec(&ev).unwrap();
            line.push(b'\n');
            stream.write_all(&line).unwrap();
        }
    });

    let out = srv.run_omg(&["pane", "events", "--pane", "p-1", "--json"], &[]);
    assert_eq!(out.status.code(), Some(EXIT_OK));
    let lines: Vec<Value> = String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(lines.len(), 2);
    assert_eq!(lines[0]["event"], json!("title_changed"));
    assert_eq!(lines[1]["event"], json!("child_exited"));
    assert_eq!(lines[1]["exit_code"], json!(0));
}

#[test]
fn contract_edit_view_batch_and_compat_aliases() {
    let srv = MockControlServer::start("open", |req, stream| {
        let p = req.params.as_ref().unwrap();
        write_result(
            stream,
            req,
            json!({ "status": "opened", "path": p["path"] }),
        );
    });

    let out = srv.run_omg(
        &["edit", "--split=right", "--wait", "a.rs:10", "b.rs"],
        &[("OMG_PANE_ID", "pane-99")],
    );
    assert_eq!(out.status.code(), Some(EXIT_OK));

    let out = srv.run_omg(&["+view", "--tab", "https://example.com"], &[]);
    assert_eq!(out.status.code(), Some(EXIT_OK));

    let reqs = srv.requests();
    assert_eq!(reqs.len(), 3);
    assert!(reqs
        .iter()
        .any(|r| r.method == "editor.open" && r.params.as_ref().unwrap()["path"] == "a.rs:10"));
    assert!(reqs
        .iter()
        .any(|r| r.method == "editor.open" && r.params.as_ref().unwrap()["path"] == "b.rs"));
    assert!(reqs.iter().any(|r| r.method == "viewer.open"
        && r.params.as_ref().unwrap()["path"] == "https://example.com"));
}

#[test]
fn exit_codes_for_unavailable_usage_install_cli_and_in_process_modules() {
    // Unavailable socket -> exit 69
    let out = Command::new(omg_bin())
        .args([
            "--socket",
            "/tmp/omg-definitely-missing-v1.sock",
            "--no-launch",
            "workspace",
            "list",
        ])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(EXIT_UNAVAILABLE));

    // Usage error -> exit 2
    let out = Command::new(omg_bin())
        .args(["pane", "split", "--direction", "diagonal"])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(EXIT_USAGE));

    // version --json -> exit 0
    let out = Command::new(omg_bin())
        .args(["version", "--json"])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(EXIT_OK));
    let v: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(v["control_protocol"], json!(1));

    // install-cli --dir <tmp> + --uninstall
    let tmp = std::env::temp_dir().join(format!("omg-install-cli-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp);
    let out = Command::new(omg_bin())
        .args(["install-cli", "--dir", tmp.to_str().unwrap(), "--json"])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(EXIT_OK));
    assert!(tmp
        .join("omg")
        .symlink_metadata()
        .unwrap()
        .file_type()
        .is_symlink());

    let out = Command::new(omg_bin())
        .args([
            "install-cli",
            "--dir",
            tmp.to_str().unwrap(),
            "--uninstall",
            "--json",
        ])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(EXIT_OK));
    assert!(tmp.join("omg").symlink_metadata().is_err());
    let _ = std::fs::remove_dir_all(&tmp);

    // In-process session & mobile modules work directly without double-exec
    let out = Command::new(omg_bin())
        .args(["session", "--help"])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(EXIT_OK));
    let out = Command::new(omg_bin())
        .args(["mobile", "--help"])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(EXIT_OK));
}

#[test]
fn config_path_matches_channel_isolated_settings_directories() {
    assert_eq!(config_directory_name("release"), "oh-my-ghostty");
    assert_eq!(config_directory_name("debug"), "oh-my-ghostty-dev");
    assert_eq!(
        config_directory_name("debug-workspace"),
        "oh-my-ghostty-dev-workspace"
    );
    assert_eq!(config_directory_name("debug-pty"), "oh-my-ghostty-dev-pty");

    let home = Path::new("/Users/tester");
    assert_eq!(
        compute_init_lua_path("release", home),
        PathBuf::from("/Users/tester/.config/oh-my-ghostty/init.lua")
    );
    assert_eq!(
        compute_init_lua_path("debug", home),
        PathBuf::from("/Users/tester/.config/oh-my-ghostty-dev/init.lua")
    );
    assert_eq!(
        compute_init_lua_path("debug-workspace", home),
        PathBuf::from("/Users/tester/.config/oh-my-ghostty-dev-workspace/init.lua")
    );
    assert_eq!(
        compute_init_lua_path("debug-pty", home),
        PathBuf::from("/Users/tester/.config/oh-my-ghostty-dev-pty/init.lua")
    );

    let out = Command::new(omg_bin())
        .env("HOME", "/Users/tester")
        .args(["--channel", "debug", "config", "path"])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(EXIT_OK));
    assert_eq!(
        String::from_utf8_lossy(&out.stdout).trim(),
        "/Users/tester/.config/oh-my-ghostty-dev/init.lua"
    );

    let out = Command::new(omg_bin())
        .env("HOME", "/Users/tester")
        .args(["--channel", "debug-pty", "--json", "config", "path"])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(EXIT_OK));
    let v: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(v["channel"], json!("debug-pty"));
    assert_eq!(
        v["path"],
        json!("/Users/tester/.config/oh-my-ghostty-dev-pty/init.lua")
    );
}

#[test]
fn contract_config_check_reload_status_and_do() {
    use std::os::unix::fs::PermissionsExt;

    let tmp = std::env::temp_dir().join(format!("omg-lua-cli-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir_all(&tmp).unwrap();

    // Fake omg-lua binary that echoes its argv and supports failing on "bad.lua".
    let fake_lua = tmp.join("omg-lua");
    std::fs::write(
        &fake_lua,
        "#!/bin/sh\n\
         if [ \"$1\" = \"check\" ] && echo \"$2\" | grep -q 'bad.lua'; then\n\
           echo 'bad.lua:3: syntax error' >&2\n\
           exit 1\n\
         fi\n\
         printf 'ARGS:'\n\
         for a in \"$@\"; do printf ' [%s]' \"$a\"; done\n\
         printf '\\n'\n",
    )
    .unwrap();
    let mut perms = std::fs::metadata(&fake_lua).unwrap().permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&fake_lua, perms).unwrap();

    let srv = MockControlServer::start("config-rpc", |req, stream| match req.method.as_str() {
        "config.reload" => write_result(stream, req, json!({ "ok": true, "generation": 4 })),
        "config.status" => write_result(
            stream,
            req,
            json!({
                "state": "running",
                "generation": 4,
                "config_path": "/Users/tester/.config/oh-my-ghostty/init.lua",
                "last_error": null
            }),
        ),
        "api.list" => write_result(
            stream,
            req,
            json!({
                "protocol": 2,
                "methods": [
                    { "name": "config.reload", "family": "config", "capability": null, "summary": "Reload Lua config", "cancellable": false }
                ],
                "events": [],
                "capabilities": []
            }),
        ),
        "keymap.check" => write_result(
            stream,
            req,
            json!({
                "ok": true,
                "conflicts": [],
                "unknown_actions": [],
                "warnings": []
            }),
        ),
        other => write_error(stream, req, -32601, &format!("unexpected {other}"), None),
    });

    // Offline `omg config check` (ok)
    let good_cfg = tmp.join("init.lua");
    std::fs::write(&good_cfg, "return {}\n").unwrap();
    let out = srv.run_omg(
        &["--json", "config", "check", good_cfg.to_str().unwrap()],
        &[("OMG_LUA_BIN", fake_lua.to_str().unwrap())],
    );
    assert_eq!(out.status.code(), Some(EXIT_OK));
    let v: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(v["ok"], json!(true));
    assert!(v["stdout"]
        .as_str()
        .unwrap()
        .contains(&format!("[check] [{}]", good_cfg.display())));

    // Offline `omg config check` (error)
    let bad_cfg = tmp.join("bad.lua");
    std::fs::write(&bad_cfg, "broken(\n").unwrap();
    let out = srv.run_omg(
        &["config", "check", bad_cfg.to_str().unwrap()],
        &[("OMG_LUA_BIN", fake_lua.to_str().unwrap())],
    );
    assert_eq!(out.status.code(), Some(EXIT_ERR));
    assert!(String::from_utf8_lossy(&out.stderr).contains("bad.lua:3: syntax error"));

    // Live `omg config check --live`
    let out = srv.run_omg(
        &[
            "--json",
            "config",
            "check",
            good_cfg.to_str().unwrap(),
            "--live",
        ],
        &[("OMG_LUA_BIN", fake_lua.to_str().unwrap())],
    );
    assert_eq!(out.status.code(), Some(EXIT_OK));
    let v: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(v["ok"], json!(true));
    assert_eq!(v["live"]["config_status"]["generation"], json!(4));
    assert_eq!(v["live"]["api_method_count"], json!(1));
    assert_eq!(v["live"]["keymap_check"]["ok"], json!(true));

    // `omg config reload`
    let out = srv.run_omg(&["config", "reload"], &[]);
    assert_eq!(out.status.code(), Some(EXIT_OK));
    assert!(String::from_utf8_lossy(&out.stdout).contains("reloaded (generation 4)"));

    // `omg config status --json`
    let out = srv.run_omg(&["--json", "config", "status"], &[]);
    assert_eq!(out.status.code(), Some(EXIT_OK));
    let v: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(v["state"], json!("running"));
    assert_eq!(v["generation"], json!(4));

    // `omg do <script> --action <name> arg1 arg2`
    let out = srv.run_omg(
        &["do", "script.lua", "--action", "deploy", "prod", "--dry"],
        &[("OMG_LUA_BIN", fake_lua.to_str().unwrap())],
    );
    assert_eq!(out.status.code(), Some(EXIT_OK));
    let stdout = String::from_utf8_lossy(&out.stdout);
    let expected = format!(
        "ARGS: [run] [script.lua] [--action] [deploy] [--socket] [{}] [--] [prod] [--dry]",
        srv.socket_path.display()
    );
    assert_eq!(stdout.trim(), expected);

    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn contract_api_list_describe_and_call() {
    let srv = MockControlServer::start("api-rpc", |req, stream| match req.method.as_str() {
        "api.list" => write_result(
            stream,
            req,
            json!({
                "protocol": 2,
                "methods": [
                    { "name": "pane.list", "family": "pane", "capability": null, "summary": "List panes", "cancellable": false }
                ],
                "events": [],
                "capabilities": []
            }),
        ),
        "api.describe" => write_result(
            stream,
            req,
            json!({
                "kind": "method",
                "method": { "name": "pane.list", "family": "pane", "capability": null, "summary": "List panes", "cancellable": false }
            }),
        ),
        "ping" => write_result(stream, req, json!({ "ok": true, "echo": req.params })),
        other => write_error(stream, req, -32601, &format!("unexpected {other}"), None),
    });

    let out = srv.run_omg(&["api", "list", "--family", "pane"], &[]);
    assert_eq!(out.status.code(), Some(EXIT_OK));
    assert!(String::from_utf8_lossy(&out.stdout).contains("pane.list\tpane\t-\tList panes"));

    let out = srv.run_omg(&["api", "describe", "pane.list"], &[]);
    assert_eq!(out.status.code(), Some(EXIT_OK));
    let v: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(v["kind"], json!("method"));
    assert_eq!(v["method"]["name"], json!("pane.list"));

    let out = srv.run_omg(&["api", "call", "ping", r#"{"hello":"world"}"#], &[]);
    assert_eq!(out.status.code(), Some(EXIT_OK));
    let v: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(v["ok"], json!(true));
    assert_eq!(v["echo"], json!({ "hello": "world" }));

    // Invalid JSON params -> EXIT_USAGE
    let out = srv.run_omg(&["api", "call", "ping", "{bad-json"], &[]);
    assert_eq!(out.status.code(), Some(EXIT_USAGE));

    let reqs = srv.requests();
    assert_eq!(reqs.len(), 3);
    assert_eq!(reqs[0].method, "api.list");
    assert_eq!(reqs[0].params, Some(json!({ "family": "pane" })));
    assert_eq!(reqs[1].method, "api.describe");
    assert_eq!(reqs[1].params, Some(json!({ "name": "pane.list" })));
    assert_eq!(reqs[2].method, "ping");
}

#[test]
fn contract_v2_events_handshakes_subscribes_and_streams() {
    let nonce = omg_session_runtime::record::nonce().unwrap_or_else(|_| "0".into());
    let short_nonce = &nonce[..8.min(nonce.len())];
    let dir = PathBuf::from(format!(
        "/tmp/omg-t-v2ev-{}-{short_nonce}",
        std::process::id()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let socket_path = dir.join("v1.sock");
    let listener = UnixListener::bind(&socket_path).unwrap();

    let recorded: Arc<Mutex<Vec<RpcRequest>>> = Arc::new(Mutex::new(Vec::new()));
    let recorded_srv = Arc::clone(&recorded);

    let handle = thread::spawn(move || {
        let (stream, _) = listener.accept().unwrap();
        let mut writer = stream.try_clone().unwrap();
        let mut reader = BufReader::new(stream);

        // 1. Expect client.hello
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        let hello: RpcRequest = serde_json::from_str(line.trim()).unwrap();
        recorded_srv.lock().unwrap().push(hello.clone());
        write_result(
            &mut writer,
            &hello,
            json!({
                "protocol": 2,
                "principal": { "kind": "user" },
                "granted": ["events"],
                "host": { "app_version": "0.27.0", "channel": "release" },
                "limits": { "max_frame_bytes": 1048576, "max_pending_events": 4096 }
            }),
        );

        // 2. Expect events.subscribe
        line.clear();
        reader.read_line(&mut line).unwrap();
        let sub: RpcRequest = serde_json::from_str(line.trim()).unwrap();
        recorded_srv.lock().unwrap().push(sub.clone());
        write_result(
            &mut writer,
            &sub,
            json!({ "subscription": "s1", "seq": 10 }),
        );

        // 3. Emit one event notification and one overflow notification, then close.
        let ev = json!({
            "jsonrpc": "2.0",
            "method": "event",
            "params": {
                "subscription": "s1",
                "seq": 11,
                "topic": "pane.title_changed",
                "ts_ms": 1765278000000u64,
                "data": { "pane_id": "p1", "title": "vim" }
            }
        });
        writer
            .write_all(format!("{}\n", serde_json::to_string(&ev).unwrap()).as_bytes())
            .unwrap();

        let overflow = json!({
            "jsonrpc": "2.0",
            "method": "events.overflow",
            "params": {
                "subscription": "s1",
                "dropped": 3,
                "last_seq": 14
            }
        });
        writer
            .write_all(format!("{}\n", serde_json::to_string(&overflow).unwrap()).as_bytes())
            .unwrap();
    });

    let out = Command::new(omg_bin())
        .env("OMG_CONTROL_SOCKET", &socket_path)
        .args([
            "events",
            "--topic",
            "pane.title_changed",
            "--topic",
            "config.reloaded",
        ])
        .output()
        .unwrap();
    handle.join().unwrap();
    let _ = std::fs::remove_dir_all(&dir);

    assert_eq!(out.status.code(), Some(EXIT_OK));
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(stdout.contains("1765278000000\t#11\tpane.title_changed\t"));
    assert!(stdout.contains("\"title\":\"vim\""));
    assert!(stdout.contains("overflow\tsubscription=s1\tdropped=3\tlast_seq=14"));

    let reqs = recorded.lock().unwrap();
    assert_eq!(reqs.len(), 2);
    assert_eq!(reqs[0].method, "client.hello");
    assert_eq!(
        reqs[0].params.as_ref().unwrap()["protocol"],
        json!({ "min": 2, "max": 2 })
    );
    assert_eq!(reqs[1].method, "events.subscribe");
    assert_eq!(
        reqs[1].params.as_ref().unwrap()["topics"],
        json!(["pane.title_changed", "config.reloaded"])
    );
}

#[test]
fn contract_keymap_and_config_check_live_conflicts() {
    let nonce = omg_session_runtime::record::nonce().unwrap_or_else(|_| "0".into());
    let short_nonce = &nonce[..8.min(nonce.len())];
    let tmp = PathBuf::from(format!(
        "/tmp/omg-t-km-{}-{short_nonce}",
        std::process::id()
    ));
    std::fs::create_dir_all(&tmp).unwrap();

    let fake_lua = tmp.join("fake-omg-lua.sh");
    std::fs::write(&fake_lua, "#!/bin/sh\nexit 0\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = std::fs::metadata(&fake_lua).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&fake_lua, perms).unwrap();
    }

    let good_cfg = tmp.join("init.lua");
    std::fs::write(&good_cfg, "return {}\n").unwrap();

    let srv = MockControlServer::start("keymap-rpc", |req, stream| match req.method.as_str() {
        "keymap.list" => write_result(
            stream,
            req,
            json!({
                "generation": 5,
                "active_modes": [],
                "bindings": [
                    {
                        "key": "cmd+t",
                        "action": "my_tab",
                        "when": "terminal_or_layer",
                        "passthrough": false,
                        "source": "init.lua:12",
                        "source_kind": "lua",
                        "tier": 2,
                        "shadowed": false
                    },
                    {
                        "key": "cmd+t",
                        "action": "new_tab",
                        "when": "terminal_or_layer",
                        "passthrough": false,
                        "source": "ghostty config",
                        "source_kind": "ghostty",
                        "tier": 4,
                        "shadowed": true
                    },
                    {
                        "key": "cmd+k",
                        "callback_id": "kb_1",
                        "when": "any",
                        "passthrough": true,
                        "source": "init.lua:20",
                        "source_kind": "lua",
                        "tier": 2,
                        "shadowed": false
                    }
                ],
                "modes": [
                    { "name": "resize", "exclusive": true, "source": "init.lua:4" }
                ]
            }),
        ),
        "keymap.check" => write_result(
            stream,
            req,
            json!({
                "ok": false,
                "conflicts": [
                    {
                        "key": "cmd+t",
                        "kind": "shadow",
                        "winner": { "source": "init.lua:12", "source_kind": "lua", "action": "my_tab" },
                        "shadowed": { "source": "ghostty config", "source_kind": "ghostty", "action": "new_tab" }
                    }
                ],
                "unknown_actions": [
                    {
                        "key": "cmd+shift+x",
                        "action": "does_not_exist",
                        "source": "init.lua:30"
                    }
                ],
                "warnings": []
            }),
        ),
        "config.status" => write_result(
            stream,
            req,
            json!({
                "state": "running",
                "generation": 5,
                "config_path": "/Users/tester/.config/oh-my-ghostty/init.lua",
                "last_error": null
            }),
        ),
        "api.list" => write_result(
            stream,
            req,
            json!({
                "protocol": 2,
                "methods": [{ "name": "keymap.list", "family": "keymap" }],
                "events": [],
                "capabilities": []
            }),
        ),
        other => write_error(stream, req, -32601, &format!("unexpected {other}"), None),
    });

    // 1. `omg keymap` human output shows merged bindings, sources, modes, conflicts, and unknown actions
    let out = srv.run_omg(&["keymap"], &[]);
    assert_eq!(out.status.code(), Some(EXIT_OK));
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(stdout.contains("cmd+t\tmy_tab\tterminal_or_layer\tinit.lua:12\tactive"));
    assert!(stdout.contains("cmd+t\tnew_tab\tterminal_or_layer\tghostty config\tshadowed"));
    assert!(stdout.contains("cmd+k\tlua:kb_1\tany\tinit.lua:20\tactive"));
    assert!(stdout.contains("resize\ttrue\tinit.lua:4"));
    assert!(stdout.contains("conflict: cmd+t (init.lua:12 shadows ghostty config)"));
    assert!(stderr.contains("unknown action: cmd+shift+x -> does_not_exist (init.lua:30)"));

    // 2. `omg --json keymap`
    let out = srv.run_omg(&["--json", "keymap"], &[]);
    assert_eq!(out.status.code(), Some(EXIT_OK));
    let v: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(v["generation"], json!(5));
    assert_eq!(v["bindings"].as_array().unwrap().len(), 3);
    assert_eq!(v["conflicts"].as_array().unwrap().len(), 1);
    assert_eq!(v["unknown_actions"].as_array().unwrap().len(), 1);

    // 3. `omg keymap list --mode resize`
    let out = srv.run_omg(&["--json", "keymap", "list", "--mode", "resize"], &[]);
    assert_eq!(out.status.code(), Some(EXIT_OK));

    // 4. `omg keymap check` exits non-zero when unknown_actions exist
    let out = srv.run_omg(&["keymap", "check"], &[]);
    assert_eq!(out.status.code(), Some(EXIT_ERR));
    assert!(String::from_utf8_lossy(&out.stdout)
        .contains("conflict: cmd+t (init.lua:12 shadows ghostty config)"));
    assert!(String::from_utf8_lossy(&out.stderr)
        .contains("unknown action: cmd+shift+x -> does_not_exist (init.lua:30)"));

    // 5. `omg config check --live` reports key conflicts and unknown actions and exits non-zero
    let out = srv.run_omg(
        &["config", "check", good_cfg.to_str().unwrap(), "--live"],
        &[("OMG_LUA_BIN", fake_lua.to_str().unwrap())],
    );
    assert_eq!(out.status.code(), Some(EXIT_ERR));
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(stdout.contains("conflicts=1 unknown_actions=1"));
    assert!(stdout.contains("conflict: cmd+t (init.lua:12 shadows ghostty config)"));
    assert!(stderr.contains("unknown action: cmd+shift+x -> does_not_exist (init.lua:30)"));

    // Verify `keymap.list` received `{ "mode": "resize" }`
    let reqs = srv.requests();
    assert!(reqs
        .iter()
        .any(|r| r.method == "keymap.list" && r.params == Some(json!({ "mode": "resize" }))));

    let _ = std::fs::remove_dir_all(&tmp);
}
