use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use control_protocol::method;
use lua_runtime::cli::{CheckArgs, RunArgs, ServeArgs};
use lua_runtime::runtime::{run_check, run_script, run_serve_with_options};
use lua_runtime::sandbox::{configure_sandbox, ExecContext, InstanceKind};
use lua_runtime::state::StateStore;
use lua_runtime::transport::{IncomingMessage, PeerConfig, RpcPeer};
use mlua::Lua;
use serde_json::{json, Value};
use tokio::net::UnixListener;

static TEST_COUNTER: AtomicU64 = AtomicU64::new(1);

fn temp_test_dir(prefix: &str) -> PathBuf {
    let n = TEST_COUNTER.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("omg-lua-rex-{prefix}-{}-{n}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn repo_lua_resources_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("lua")
}

fn fast_peer_config() -> PeerConfig {
    PeerConfig {
        ping_interval: Duration::from_secs(60),
        ping_timeout: Duration::from_secs(60),
    }
}

/// Verifies `require("omg.compat.rex")` works both via `--resources-lua` (taking precedence
/// over embedded) and via the embedded fallback when `--resources-lua` is omitted, for both
/// `User` and `Plugin` sandboxes.
#[tokio::test]
async fn rex_loads_from_resources_lua_and_embedded_fallback_in_user_and_plugin() {
    let dir = temp_test_dir("loading");

    // 1. User sandbox without --resources-lua -> embedded fallback
    let init_embedded = dir.join("init_embedded.lua");
    fs::write(
        &init_embedded,
        r#"
        local r = require("omg.compat.rex")
        assert(r ~= nil and r == rex and _G.rex == r)
        assert(type(rex._action_map) == "table")
        assert(rex._action_map["client.tab.new"] == "tab.new")
        "#,
    )
    .unwrap();
    let report = run_check(&CheckArgs {
        path: init_embedded,
        resources_lua: None,
    })
    .await
    .unwrap();
    assert!(
        report.is_ok(),
        "unexpected diagnostics: {:?}",
        report.diagnostics
    );

    // 2. User sandbox with custom --resources-lua -> disk file takes precedence over embedded
    let custom_res = dir.join("custom_res");
    fs::create_dir_all(custom_res.join("omg/compat")).unwrap();
    fs::write(
        custom_res.join("omg/compat/rex.lua"),
        r#"local m = { _loaded_from = "disk_override" }; _G.rex = m; return m"#,
    )
    .unwrap();
    let init_disk = dir.join("init_disk.lua");
    fs::write(
        &init_disk,
        r#"
        local r = require("omg.compat.rex")
        assert(r._loaded_from == "disk_override")
        "#,
    )
    .unwrap();
    let report = run_check(&CheckArgs {
        path: init_disk,
        resources_lua: Some(custom_res),
    })
    .await
    .unwrap();
    assert!(
        report.is_ok(),
        "unexpected diagnostics: {:?}",
        report.diagnostics
    );

    // 3. User sandbox with real repo lua-runtime/lua as --resources-lua
    let init_repo_res = dir.join("init_repo_res.lua");
    fs::write(
        &init_repo_res,
        r#"
        local r = require("omg.compat.rex")
        assert(r == rex and rex._action_map["client.mode.enter"] == "mode.enter")
        "#,
    )
    .unwrap();
    let report = run_check(&CheckArgs {
        path: init_repo_res,
        resources_lua: Some(repo_lua_resources_dir()),
    })
    .await
    .unwrap();
    assert!(
        report.is_ok(),
        "unexpected diagnostics: {:?}",
        report.diagnostics
    );

    // 4. Plugin sandbox without --resources-lua -> embedded fallback works inside strict sandbox
    let lua = Lua::new();
    let ctx = ExecContext::new();
    configure_sandbox(&lua, InstanceKind::Plugin, Some(&dir), None, ctx.clone()).unwrap();
    let state = lua_runtime::api::RuntimeState::new(
        lua_runtime::api::RuntimeMode::Check,
        "plugin:com.example.rex_compat".to_owned(),
        None,
        ctx,
        StateStore::in_memory(),
        None,
    );
    lua_runtime::api::register_omg_api(&lua, state).unwrap();
    lua.load(
        r#"
        local r = require("omg.compat.rex")
        assert(r == rex and type(rex.layout.block) == "function")
        local b = rex.layout.block{ flavor = "com.superlogical.terminal.shell" }
        assert(b.flavor == "omg.terminal")
        "#,
    )
    .exec()
    .unwrap();

    let _ = fs::remove_dir_all(&dir);
}

/// Tests `rex.bind`, `rex.unbind`, `rex.mode`, `rex.bindings`, `rex.modes`, `rex._action_map`,
/// unmapped-action warning at load time, `rex.layout.*`, `rex.json.*`, `rex.log`, `rex.set`,
/// and every explicit unsupported stub in Section 14.
#[tokio::test]
async fn rex_keymap_layout_settings_and_unsupported_stubs() {
    let dir = temp_test_dir("unit");
    let init_lua = dir.join("init.lua");
    fs::write(
        &init_lua,
        r#"
        require("omg.compat.rex")

        -- 1. Action map & bind/unbind/modes/bindings
        assert(rex._action_map["client.tab.new"] == "tab.new")
        assert(rex._action_map["client.tab.close"] == "tab.close")
        assert(rex._action_map["client.tab.next"] == "tab.next")
        assert(rex._action_map["client.tab.previous"] == "tab.previous")
        assert(rex._action_map["client.tab.goto"] == "tab.goto")
        assert(rex._action_map["pane.split"] == "pane.split")
        assert(rex._action_map["pane.close"] == "pane.close")
        assert(rex._action_map["pane.zoom"] == "pane.zoom")
        assert(rex._action_map["client.mode.enter"] == "mode.enter")
        assert(rex._action_map["client.mode.exit"] == "mode.exit")

        assert(rex.mode("resize", { exclusive = true }))
        assert(rex.bind("cmd+t", "client.tab.new"))
        assert(rex.bind("cmd+w", "client.tab.close"))
        assert(rex.bind("cmd+shift+]", "client.tab.next"))
        assert(rex.bind("cmd+shift+[", "client.tab.previous"))
        assert(rex.bind("cmd+1", "client.tab.goto", { index = 1 }))
        assert(rex.bind("ctrl+b>%", "pane.split", { direction = "right" }))
        assert(rex.bind("ctrl+b>x", "pane.close"))
        assert(rex.bind("ctrl+b>z", "pane.zoom"))
        assert(rex.bind("ctrl+b>r", "client.mode.enter", { name = "resize" }))
        assert(rex.bind("resize/escape", "client.mode.exit"))
        assert(rex.bind("cmd+k", function(ctx) return true end, { passthrough = true }))
        assert(rex.unbind("cmd+9"))

        -- Registered custom action should NOT emit an unmapped-action warning
        local warn_before_custom = #rex._warnings
        assert(rex.action{
          name = "my_custom_action",
          title = "My Custom Action",
          run = function() end,
        })
        assert(rex.bind("cmd+shift+m", "my_custom_action"))
        assert(#rex._warnings == warn_before_custom, "registered action must not warn")

        -- Positional shorthand rex.action(name, fn)
        assert(rex.action("quick_fn", function() end))
        assert(rex.bind("cmd+shift+q", "quick_fn"))
        assert(#rex._warnings == warn_before_custom, "shorthand registered action must not warn")

        -- Unmapped Rex action MUST warn at load time and pass through
        assert(rex.bind("cmd+shift+u", "client.some_unmapped_rex_action"))
        assert(#rex._warnings == warn_before_custom + 1, "expected unmapped action warning")
        assert(rex._warnings[#rex._warnings]:find("client.some_unmapped_rex_action", 1, true) ~= nil)

        local bs = rex.bindings()
        assert(#bs == 14, "expected 14 bindings, got " .. tostring(#bs))
        assert(bs[1].action == "tab.new")
        assert(bs[2].action == "tab.close")
        assert(bs[3].action == "tab.next")
        assert(bs[4].action == "tab.previous")
        assert(bs[5].action == "tab.goto")
        assert(bs[6].action == "pane.split")
        assert(bs[7].action == "pane.close")
        assert(bs[8].action == "pane.zoom")
        assert(bs[9].action == "mode.enter")
        assert(bs[10].action == "mode.exit")
        assert(bs[11].callback_id ~= nil and bs[11].passthrough == true)
        assert(bs[14].action == "client.some_unmapped_rex_action")

        local ms = rex.modes()
        assert(#ms == 1 and ms[1].name == "resize" and ms[1].exclusive == true)

        -- 2. Layout builders: com.superlogical.terminal.shell -> omg.terminal
        local shell_block = rex.layout.block{
          flavor = "com.superlogical.terminal.shell",
          cwd = "/tmp",
          command = { "zsh" },
          label = "main",
        }
        assert(shell_block.kind == "block")
        assert(shell_block.flavor == "omg.terminal")
        assert(shell_block.options.cwd == "/tmp")
        assert(shell_block.label == "main")

        local pos_block = rex.layout.block("com.superlogical.terminal.shell", { cwd = "/var" }, "logs")
        assert(pos_block.flavor == "omg.terminal" and pos_block.options.cwd == "/var")

        local hsplit = rex.layout.horizontal(0.6, shell_block, pos_block)
        assert(hsplit.kind == "horizontal" and hsplit.ratio == 0.6)
        local vsplit = rex.layout.vertical(0.4, hsplit, shell_block)
        assert(vsplit.kind == "vertical" and vsplit.ratio == 0.4)

        -- 3. Icon mapping helper & fallback
        assert(rex._map_icon("folder") == "folder")
        assert(rex._map_icon("git") == "arrow.triangle.branch")
        assert(rex._map_icon("search") == "magnifyingglass")
        assert(rex._map_icon("totally_unknown_rex_icon") == rex._default_icon)
        assert(rex._map_icon(nil) == nil)

        -- 4. JSON & Log
        local enc = rex.json.encode({ ok = true, n = 42 })
        local dec = rex.json.decode(enc)
        assert(dec.ok == true and dec.n == 42)
        rex.log("hello from rex.log")
        rex.log.debug("d")
        rex.log.info("i")
        rex.log.warn("w")
        rex.log.error("e")

        -- 5. rex.set (best-effort mapped vs resume.* vs unmapped)
        local ok_mapped, mapped_key = rex.set("font.size", 14)
        assert(ok_mapped == true and mapped_key == "font-size")
        assert(rex._settings_overrides["font-size"] == 14)

        local ok_resume, err_resume = rex.set("resume.auto", true)
        assert(ok_resume == nil and err_resume ~= nil and err_resume.code == "unsupported")

        local ok_unknown, err_unknown = rex.set("nonexistent.option", 1)
        assert(ok_unknown == false and err_unknown ~= nil and err_unknown.code == "unsupported")

        -- 6. Explicit unsupported stubs
        local unsupported_calls = {
          { "rex.exec.session", function() return rex.exec.session("s1", { "ls" }) end },
          { "rex.host", function() return rex.host("prod") end },
          { "rex.host.connect", function() return rex.host.connect("prod") end },
          { "rex.server", function() return rex.server("prod") end },
          { "rex.server.status", function() return rex.server.status() end },
          { "rex.servers", function() return rex.servers() end },
          { "rex.call", function() return rex.call("private.method", {}) end },
          { "rex.match", function() return rex.match("foo") end },
          { "rex.match.any", function() return rex.match.any({ "vim" }) end },
          { "rex.match.command", function() return rex.match.command("ssh") end },
          { "rex.session.own_block", function() return rex.session.own_block("b1") end },
          { "rex.session.list_clients", function() return rex.session.list_clients() end },
          { "rex.block.call(unknown)", function() return rex.block.call("b1", "nonexistent_op") end },
        }
        for _, tc in ipairs(unsupported_calls) do
          local res, err = tc[2]()
          assert(res == nil, tc[1] .. " must return nil")
          assert(err ~= nil, tc[1] .. " must return error table")
          assert(err.code == "unsupported", tc[1] .. " expected code=unsupported, got " .. tostring(err.code))
          assert(err.status == "unsupported", tc[1] .. " expected status=unsupported, got " .. tostring(err.status))
          assert(tostring(err):find("not supported", 1, true) ~= nil, tc[1] .. " tostring: " .. tostring(err))
        end
        "#,
    )
    .unwrap();

    let report = run_check(&CheckArgs {
        path: init_lua,
        resources_lua: Some(repo_lua_resources_dir()),
    })
    .await
    .unwrap();
    assert!(
        report.is_ok(),
        "unexpected diagnostics: {:?}",
        report.diagnostics
    );

    let _ = fs::remove_dir_all(&dir);
}

/// Tests `rex.exec`, `rex.exec.start`, `rex.after`, `rex.every`, `rex.sleep`, `rex.stop`
/// in real execution via `omg-lua run`.
#[tokio::test]
async fn rex_exec_and_timers_run_end_to_end() {
    let local = tokio::task::LocalSet::new();
    local
        .run_until(async {
            let dir = temp_test_dir("exec_timers");
            let script = dir.join("script.lua");
            let out_file = dir.join("result.json");

            fs::write(
                &script,
                format!(
                    r#"
                    require("omg.compat.rex")

                    -- rex.exec
                    local r = rex.exec({{ "/bin/echo", "rex-sync" }})
                    assert(r and r.ok and r.stdout:gsub("%s+$", "") == "rex-sync")

                    -- rex.exec.start
                    local h = rex.exec.start({{ "/bin/echo", "rex-async" }})
                    assert(h and h:pid() > 0)
                    local hr = h:wait()
                    assert(hr and hr.ok and hr.stdout:gsub("%s+$", "") == "rex-async")

                    -- rex.sleep
                    assert(rex.sleep(10) == true)

                    -- rex.after + rex.every + rex.stop
                    local after_fired = false
                    local ticks = 0
                    local every_id
                    every_id = rex.every(15, function()
                      ticks = ticks + 1
                      if ticks >= 2 then
                        rex.stop(every_id)
                      end
                    end)

                    rex.after(5, function()
                      after_fired = true
                    end)

                    rex.after(80, function()
                      rex.stop(every_id)
                      local f = io.open({:?}, "w")
                      f:write(rex.json.encode({{
                        sync = r.stdout:gsub("%s+$", ""),
                        async = hr.stdout:gsub("%s+$", ""),
                        after_fired = after_fired,
                        ticks = ticks,
                      }}))
                      f:close()
                    end)
                    "#,
                    out_file.display().to_string()
                ),
            )
            .unwrap();

            run_script(&RunArgs {
                script,
                action: None,
                socket: None,
                state_dir: Some(dir.join("state")),
                resources_lua: Some(repo_lua_resources_dir()),
                script_args: Vec::new(),
            })
            .await
            .unwrap();

            let raw = fs::read_to_string(&out_file).unwrap();
            let parsed: Value = serde_json::from_str(&raw).unwrap();
            assert_eq!(parsed["sync"], "rex-sync");
            assert_eq!(parsed["async"], "rex-async");
            assert_eq!(parsed["after_fired"], true);
            assert!(parsed["ticks"].as_u64().unwrap() >= 2);

            let _ = fs::remove_dir_all(&dir);
        })
        .await;
}

/// End-to-end `serve` test exercising a Rex-doc-style config fixture and EVERY RPC-backed
/// compatibility API:
/// - `rex.ui.pick` (icon mapping + unknown icon fallback) & `rex.ui.input`
/// - `rex.on` & `rex.wait` (matching event + timeout)
/// - `rex.session.*` (`new_window`, `new_split`, `new_layer`, `resize_layer`, `raise_layer`,
///   `lower_layer`, `close_layer`, `focus_next`, `focus_previous`, `focus_direction`,
///   `zoom_block`, `swap_blocks`, `move_block`, `float_block`, `detach_block`,
///   `set_session_label`, `set_window_label`, `set_block_label`)
/// - `rex.block` handle & `rex.block.call` (`format`, `write`, `input`, `title`, `pwd`,
///   `process`, `size`, and unknown -> unsupported)
/// - `rex.invoke`, `rex.client.perform`, `rex.client.queue`
/// - `rex.mode.enter` / `rex.mode.exit`
#[tokio::test]
async fn e2e_rex_compat_full_matrix_and_rex_config_fixture() {
    let local = tokio::task::LocalSet::new();
    local
        .run_until(async {
            let dir = temp_test_dir("e2e");
            let sock = dir.join("v1.sock");
            let state_dir = dir.join("state");
            let init_lua = dir.join("init.lua");

            // Rex-doc-style example config fixture
            fs::write(
                &init_lua,
                r#"
                require("omg.compat.rex")

                local leader = "ctrl+space>"

                -- Rex-style keybindings & resize mode
                rex.bind(leader .. "c", "client.tab.new")
                rex.bind(leader .. "z", "pane.zoom")
                rex.mode("resize", { exclusive = true })
                rex.bind(leader .. "r", "client.mode.enter", { name = "resize" })
                rex.bind("resize/escape", "client.mode.exit")

                -- Event listener in init.lua (superset over Rex)
                local seen_title = nil
                rex.on("pane.title_changed", function(ctx, ev)
                  seen_title = ev.title
                end)

                -- Action 1: Rex-doc-style project launcher using ui.pick (with icons),
                -- ui.input, layout builders, and session.new_window + new_layer
                rex.action{
                  name = "rex_workflow",
                  title = "Rex Project Workflow",
                  run = function(ctx)
                    local picked = rex.ui.pick{
                      title = "Pick Project",
                      icon = "folder",
                      items = {
                        { id = "repo_a", label = "Repo A", icon = "git" },
                        { id = "repo_b", label = "Repo B", icon = "mystery_icon" },
                        { id = "repo_c", title = "Repo C" },
                      },
                    }
                    local note = rex.ui.input{
                      title = "Session Note",
                      icon = "edit",
                      placeholder = "note",
                    }

                    local layout = rex.layout.horizontal(
                      0.6,
                      rex.layout.block{ flavor = "com.superlogical.terminal.shell", cwd = "/tmp/a" },
                      rex.layout.block{ flavor = "com.superlogical.terminal.shell", command = { "lazygit" } }
                    )
                    local win = rex.session.new_window{ layout = layout }
                    local spl = rex.session.new_split{ direction = "down" }

                    local layer, layer_err = rex.session.new_layer{
                      key = "scratch",
                      bounds = { 0.1, 0.1, 0.8, 0.7 },
                      layout = rex.layout.block{
                        flavor = "com.superlogical.terminal.shell",
                        options = { session = "omgd" },
                      },
                    }
                    assert(layer ~= nil, tostring(layer_err))
                    local resized = rex.session.resize_layer("layer-1", { 0.05, 0.05, 0.9, 0.8 })
                    local raised = rex.session.raise_layer("layer-1")
                    local lowered = rex.session.lower_layer("layer-1")
                    local closed = rex.session.close_layer("layer-1")

                    return {
                      picked = picked.value,
                      note = note.value,
                      win_tab = win.tab_id,
                      split_pane = spl.pane_id,
                      layer_id = layer.layer_id,
                      resized = resized.ok,
                      raised = raised.ok,
                      lowered = lowered.ok,
                      closed = closed.ok,
                    }
                  end,
                }

                -- Action 2: Session focus/zoom/swap/move/float/detach/labels + block.call + client.perform/queue + mode
                rex.action{
                  name = "rex_session_and_blocks",
                  title = "Rex Session & Blocks",
                  run = function()
                    rex.session.focus_next()
                    rex.session.focus_previous()
                    rex.session.focus_direction("left")
                    rex.session.zoom_block("b1")
                    rex.session.swap_blocks("b1", "b2")
                    rex.session.move_block("b1", { target_tab_id = "t2" })
                    rex.session.float_block("b1", { bounds = { 0.1, 0.1, 0.8, 0.8 } })
                    rex.session.detach_block("b1")
                    rex.session.detach_block({ layer_id = "layer-2" })
                    rex.session.set_session_label("ws-1", "Main Workspace")
                    rex.session.set_window_label("tab-1", "Build Tab")
                    rex.session.set_block_label("b1", "Compiler")

                    local blk = rex.block("b1")
                    local fmt = blk:format()
                    local wr = blk:write("echo hi\n")
                    local inp = blk:input("ls\n")
                    local ttl = blk:title()
                    local pwd = blk:pwd()
                    local proc = blk:process()
                    local sz = blk:size()
                    local bad_res, bad_err = blk:call("unsupported_method")
                    assert(bad_res == nil and bad_err.code == "unsupported")

                    rex.invoke("client.tab.next")
                    rex.client.perform("pane.zoom")
                    rex.mode.enter("resize")
                    rex.mode.exit()
                    local q_ok = rex.client.queue("client.tab.previous")
                    assert(q_ok == true)

                    return {
                      fmt = fmt.result,
                      wr = wr.result,
                      inp = inp.result,
                      ttl = ttl.result,
                      pwd = pwd.result,
                      proc = proc.result,
                      sz = sz.result,
                    }
                  end,
                }

                -- Action 3: rex.wait (match + timeout) and rex.on verification
                rex.action{
                  name = "rex_wait_action",
                  title = "Rex Wait Action",
                  run = function()
                    local ev = rex.wait("pane.command_finished", {
                      timeout_ms = 2000,
                      filter = function(e) return e.exit_code == 7 end,
                    })
                    local _, timeout_err = rex.wait("pane.bell", { timeout_ms = 40 })
                    return {
                      exit_code = ev and ev.exit_code,
                      pane_id = ev and ev.pane_id,
                      timeout_code = timeout_err and timeout_err.code,
                      seen_title = seen_title,
                    }
                  end,
                }
                "#,
            )
            .unwrap();

            let listener = UnixListener::bind(&sock).unwrap();
            let serve_args = ServeArgs {
                socket: sock.clone(),
                config: init_lua.clone(),
                instance: "user".to_owned(),
                generation: 1,
                token: Some("tok-rex".to_owned()),
                state_dir: Some(state_dir),
                resources_lua: Some(repo_lua_resources_dir()),
                plugin_dir: None,
            };

            let serve_handle = tokio::task::spawn_local(async move {
                run_serve_with_options(&serve_args, fast_peer_config(), false).await
            });

            let (stream, _) = listener.accept().await.unwrap();
            let (host, mut rx) = RpcPeer::from_stream(stream, fast_peer_config());

            // 1. Handshake & startup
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
                    "granted": ["events", "actions", "ui.prompt", "slots", "layer", "topology.write", "pane.read", "pane.write", "process.exec"],
                    "host": { "app_version": "0.30.0", "channel": "dev" },
                    "limits": { "max_frame_bytes": 1048576, "max_pending_events": 4096 }
                }),
            )
            .unwrap();

            let mut keymap_applied = None;
            let mut saw_sub = false;
            while !saw_sub {
                let req = match rx.recv().await.unwrap() {
                    IncomingMessage::Request(r) => r,
                    other => panic!("expected startup req, got {other:?}"),
                };
                match req.method.as_str() {
                    method::ACTION_REGISTER | method::CLIENT_READY => {
                        host.reply(req.id, json!({ "ok": true })).unwrap();
                    }
                    method::KEYMAP_APPLY => {
                        keymap_applied = req.params;
                        host.reply(req.id, json!({ "ok": true })).unwrap();
                    }
                    method::EVENTS_SUBSCRIBE => {
                        saw_sub = true;
                        host.reply(req.id, json!({ "subscription": "sub-1", "seq": 1 }))
                            .unwrap();
                    }
                    other => panic!("unexpected startup method: {other}"),
                }
            }

            let km = keymap_applied.unwrap();
            let bindings = km["bindings"].as_array().unwrap();
            assert_eq!(bindings[0]["action"], "tab.new");
            assert_eq!(bindings[1]["action"], "pane.zoom");
            assert_eq!(bindings[2]["action"], "mode.enter");
            assert_eq!(bindings[3]["action"], "mode.exit");

            // 2. Invoke `rex_workflow` and verify exact translated RPC calls
            let (_id1, rx1) = host
                .start_call(
                    method::ACTION_INVOKE,
                    Some(json!({ "name": "rex_workflow", "ctx": { "origin": "palette" } })),
                )
                .unwrap();

            let expected_workflow_methods = [
                method::UI_PICK,
                method::UI_INPUT,
                method::TAB_NEW,
                method::PANE_SPLIT,
                method::LAYER_OPEN,
                method::LAYER_UPDATE,
                method::LAYER_RAISE,
                method::LAYER_LOWER,
                method::LAYER_CLOSE,
            ];
            for expected in expected_workflow_methods {
                let req = match rx.recv().await.unwrap() {
                    IncomingMessage::Request(r) => r,
                    other => panic!("expected {expected}, got {other:?}"),
                };
                assert_eq!(req.method, expected);
                let p = req.params.unwrap_or_else(|| json!({}));
                match expected {
                    method::UI_PICK => {
                        assert_eq!(p["icon"], "folder");
                        let items = p["items"].as_array().unwrap();
                        assert_eq!(items[0]["title"], "Repo A");
                        assert_eq!(items[0]["icon"], "arrow.triangle.branch");
                        // Unknown icon falls back to default icon ("circle")
                        assert_eq!(items[1]["icon"], "circle");
                        // Omitted icon stays absent/null
                        assert!(items[2].get("icon").is_none() || items[2]["icon"].is_null());
                        host.reply(req.id, json!({ "status": "ok", "value": "repo_a" }))
                            .unwrap();
                    }
                    method::UI_INPUT => {
                        assert_eq!(p["icon"], "pencil");
                        host.reply(req.id, json!({ "status": "ok", "value": "working" }))
                            .unwrap();
                    }
                    method::TAB_NEW => {
                        assert_eq!(p["layout"]["kind"], "horizontal");
                        assert_eq!(p["layout"]["first"]["flavor"], "omg.terminal");
                        assert_eq!(p["layout"]["second"]["flavor"], "omg.terminal");
                        host.reply(req.id, json!({ "tab_id": "tab-99" })).unwrap();
                    }
                    method::PANE_SPLIT => {
                        assert_eq!(p["direction"], "down");
                        host.reply(req.id, json!({ "pane_id": "pane-77" })).unwrap();
                    }
                    method::LAYER_OPEN => {
                        assert_eq!(p["bounds"], json!([0.1, 0.1, 0.8, 0.7]));
                        assert_eq!(p["layout"]["flavor"], "omg.terminal");
                        assert_eq!(p["key"], "scratch");
                        host.reply(req.id, json!({ "layer_id": "layer-1" })).unwrap();
                    }
                    method::LAYER_UPDATE => {
                        assert_eq!(p["layer_id"], "layer-1");
                        assert_eq!(p["bounds"], json!([0.05, 0.05, 0.9, 0.8]));
                        host.reply(req.id, json!({ "ok": true })).unwrap();
                    }
                    method::LAYER_RAISE | method::LAYER_LOWER | method::LAYER_CLOSE => {
                        assert_eq!(p["layer_id"], "layer-1");
                        host.reply(req.id, json!({ "ok": true })).unwrap();
                    }
                    _ => unreachable!(),
                }
            }
            let res1 = rx1.await.unwrap().unwrap();
            assert_eq!(res1["picked"], "repo_a");
            assert_eq!(res1["note"], "working");
            assert_eq!(res1["win_tab"], "tab-99");
            assert_eq!(res1["split_pane"], "pane-77");
            assert_eq!(res1["layer_id"], "layer-1");
            assert_eq!(res1["closed"], true);

            // 3. Invoke `rex_session_and_blocks` and verify every RPC
            let (_id2, rx2) = host
                .start_call(
                    method::ACTION_INVOKE,
                    Some(json!({ "name": "rex_session_and_blocks", "ctx": { "origin": "cli" } })),
                )
                .unwrap();

            let mut recorded_calls: Vec<(String, Value)> = Vec::new();
            // 12 session ops + 7 block.call ops + 4 invoke/mode ops = 23 synchronous calls,
            // plus 1 queued client.queue -> action.invoke(tab.previous)
            for _ in 0..23 {
                let req = match rx.recv().await.unwrap() {
                    IncomingMessage::Request(r) => r,
                    other => panic!("expected session/block req, got {other:?}"),
                };
                let p = req.params.clone().unwrap_or_else(|| json!({}));
                let reply = if req.method == method::BLOCK_CALL {
                    let m = p["method"].as_str().unwrap_or("");
                    json!({ "block_id": p["block_id"], "method": m, "result": format!("res:{m}") })
                } else {
                    json!({ "ok": true })
                };
                recorded_calls.push((req.method.clone(), p));
                host.reply(req.id, reply).unwrap();
            }

            let res2 = rx2.await.unwrap().unwrap();
            assert_eq!(res2["fmt"], "res:read");
            assert_eq!(res2["wr"], "res:send");
            assert_eq!(res2["inp"], "res:send");
            assert_eq!(res2["ttl"], "res:title");
            assert_eq!(res2["pwd"], "res:pwd");
            assert_eq!(res2["proc"], "res:process");
            assert_eq!(res2["sz"], "res:size");

            // Verify key translations in recorded_calls
            assert_eq!(recorded_calls[0].0, method::PANE_FOCUS);
            assert_eq!(recorded_calls[0].1["direction"], "next");
            assert_eq!(recorded_calls[1].0, method::PANE_FOCUS);
            assert_eq!(recorded_calls[1].1["direction"], "previous");
            assert_eq!(recorded_calls[2].0, method::PANE_FOCUS);
            assert_eq!(recorded_calls[2].1["direction"], "left");
            assert_eq!(recorded_calls[3].0, method::PANE_ZOOM);
            assert_eq!(recorded_calls[3].1["pane_id"], "b1");
            assert_eq!(recorded_calls[4].0, method::PANE_SWAP);
            assert_eq!(recorded_calls[4].1["pane_id"], "b1");
            assert_eq!(recorded_calls[4].1["target_pane_id"], "b2");
            assert_eq!(recorded_calls[5].0, method::BLOCK_MOVE);
            assert_eq!(recorded_calls[5].1["target_tab_id"], "t2");
            assert_eq!(recorded_calls[6].0, method::BLOCK_FLOAT);
            assert_eq!(recorded_calls[7].0, "session.detach");
            assert_eq!(recorded_calls[8].0, method::LAYER_CLOSE);
            assert_eq!(recorded_calls[8].1["on_close"], "detach");
            assert_eq!(recorded_calls[9].0, "workspace.rename");
            assert_eq!(recorded_calls[9].1["name"], "Main Workspace");
            assert_eq!(recorded_calls[10].0, "tab.rename");
            assert_eq!(recorded_calls[10].1["title"], "Build Tab");
            assert_eq!(recorded_calls[11].0, "block.set_label");
            assert_eq!(recorded_calls[11].1["label"], "Compiler");
            // Block calls: format->read, write->send, input->send
            assert_eq!(recorded_calls[12].1["method"], "read");
            assert_eq!(recorded_calls[13].1["method"], "send");
            assert_eq!(recorded_calls[13].1["params"]["text"], "echo hi\n");
            assert_eq!(recorded_calls[14].1["method"], "send");
            assert_eq!(recorded_calls[14].1["params"]["text"], "ls\n");
            // rex.invoke + rex.client.perform + rex.mode.enter/exit
            assert_eq!(recorded_calls[19].0, method::ACTION_INVOKE);
            assert_eq!(recorded_calls[19].1["name"], "tab.next");
            assert_eq!(recorded_calls[20].0, method::ACTION_INVOKE);
            assert_eq!(recorded_calls[20].1["name"], "pane.zoom");
            assert_eq!(recorded_calls[21].0, method::MODE_ENTER);
            assert_eq!(recorded_calls[21].1["name"], "resize");
            assert_eq!(recorded_calls[22].0, method::MODE_EXIT);

            // Expect the queued `rex.client.queue("client.tab.previous")` call
            let queued_req = match rx.recv().await.unwrap() {
                IncomingMessage::Request(r) => r,
                other => panic!("expected queued action.invoke, got {other:?}"),
            };
            assert_eq!(queued_req.method, method::ACTION_INVOKE);
            assert_eq!(queued_req.params.unwrap()["name"], "tab.previous");
            host.reply(queued_req.id, json!({ "ok": true })).unwrap();

            // 4. Send `pane.title_changed` for `rex.on`, then invoke `rex_wait_action`
            host.notify(
                method::EVENT,
                Some(json!({
                    "subscription": "sub-1",
                    "seq": 2,
                    "topic": "pane.title_changed",
                    "ts_ms": 100,
                    "data": { "pane_id": "p1", "title": "vim README.md" }
                })),
            )
            .unwrap();

            let (_id3, mut rx3) = host
                .start_call(
                    method::ACTION_INVOKE,
                    Some(json!({ "name": "rex_wait_action", "ctx": { "origin": "cli" } })),
                )
                .unwrap();

            // Handle dynamic subscription updates from rex.wait while sending events
            let mut sent_cmd_events = false;
            let res3 = loop {
                tokio::select! {
                    r = &mut rx3 => break r.unwrap().unwrap(),
                    msg = rx.recv() => {
                        if let Some(IncomingMessage::Request(req)) = msg {
                            match req.method.as_str() {
                                method::EVENTS_UNSUBSCRIBE => {
                                    host.reply(req.id, json!({ "ok": true })).unwrap();
                                }
                                method::EVENTS_SUBSCRIBE => {
                                    let p = req.params.unwrap();
                                    let topics = p["topics"].as_array().unwrap();
                                    host.reply(req.id, json!({ "subscription": "sub-2", "seq": 10 })).unwrap();
                                    if !sent_cmd_events && topics.iter().any(|t| t == "pane.command_finished") {
                                        sent_cmd_events = true;
                                        // Non-matching event (exit_code = 0) should be skipped by filter
                                        host.notify(
                                            method::EVENT,
                                            Some(json!({
                                                "subscription": "sub-2",
                                                "seq": 11,
                                                "topic": "pane.command_finished",
                                                "ts_ms": 200,
                                                "data": { "pane_id": "p1", "exit_code": 0 }
                                            })),
                                        )
                                        .unwrap();
                                        // Matching event (exit_code = 7)
                                        host.notify(
                                            method::EVENT,
                                            Some(json!({
                                                "subscription": "sub-2",
                                                "seq": 12,
                                                "topic": "pane.command_finished",
                                                "ts_ms": 201,
                                                "data": { "pane_id": "p2", "exit_code": 7 }
                                            })),
                                        )
                                        .unwrap();
                                    }
                                }
                                other => panic!("unexpected request during rex.wait: {other}"),
                            }
                        }
                    }
                }
            };

            assert_eq!(res3["exit_code"], 7);
            assert_eq!(res3["pane_id"], "p2");
            assert_eq!(res3["timeout_code"], "timeout");
            assert_eq!(res3["seen_title"], "vim README.md");

            drop(host);
            drop(rx);
            let _ = tokio::time::timeout(Duration::from_secs(2), serve_handle).await;
            let _ = fs::remove_dir_all(&dir);
        })
        .await;
}
