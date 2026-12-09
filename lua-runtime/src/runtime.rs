use std::cell::RefCell;
use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::rc::Rc;

use control_protocol::{
    capability, error_code, method, CancelParams, ClientByeParams, ClientHelloParams, ClientInfo,
    ClientReadyParams, ClientWelcomeResult, EventNotificationParams, EventsOverflowParams,
    EventsSnapshotParams, EventsSubscribeParams, EventsSubscribeResult, EventsUnsubscribeParams,
    KeybindingInvokeParams, ProtocolRange, RpcError, RpcId, RpcRequest, SlotInspectorActionParams,
    SlotInspectorVisibilityParams, ALL_CAPABILITIES, PROTOCOL_VERSION_V2,
};
use mlua::{Lua, LuaSerdeExt, MultiValue, Value};
use serde_json::{json, Value as JsonValue};
use tokio::sync::mpsc;

use crate::api::{
    register_omg_api, Diagnostic, LoadPhase, RuntimeMode, RuntimeState, LOCAL_TOPIC_CONFIG_READY,
    LOCAL_TOPIC_EVENTS_RESYNCED,
};
use crate::cli::{CheckArgs, RunArgs, ServeArgs};
use crate::sandbox::{
    attach_cpu_hook_to_thread, configure_sandbox, run_lua_func_async, BudgetedAsyncFuture,
    ExecContext, InstanceKind, TaskHandle, TaskKind,
};
use crate::slots::{dispatch_inspector_action, dispatch_inspector_visibility};
use crate::state::StateStore;
use crate::transport::{
    current_ppid, spawn_parent_exit_watch, IncomingMessage, PeerConfig, RpcPeer,
};

pub const OMG_LUA_VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Debug, Default)]
struct SubscriptionTracker {
    subscription_id: Option<String>,
    subscribed_topics: Vec<String>,
    last_seq: Option<u64>,
}

#[derive(Debug, Clone)]
pub struct CheckReport {
    pub diagnostics: Vec<Diagnostic>,
}

impl CheckReport {
    pub fn is_ok(&self) -> bool {
        self.diagnostics.is_empty()
    }
}

/// Offline syntax and API validation (`omg-lua check <path>`).
pub async fn run_check(args: &CheckArgs) -> Result<CheckReport, String> {
    let source = fs::read_to_string(&args.path)
        .map_err(|e| format!("{}:0: failed to read file: {e}", args.path.display()))?;

    let lua = Lua::new();
    let exec_ctx = ExecContext::new();
    let config_dir = args.path.parent();
    configure_sandbox(
        &lua,
        InstanceKind::User,
        config_dir,
        args.resources_lua.as_deref(),
        exec_ctx.clone(),
    )
    .map_err(|e| format!("sandbox init failed: {e}"))?;

    let state = RuntimeState::new(
        RuntimeMode::Check,
        "user".to_owned(),
        None,
        exec_ctx.clone(),
        StateStore::in_memory(),
        None,
    );
    register_omg_api(&lua, state.clone()).map_err(|e| format!("api init failed: {e}"))?;

    let chunk_name = format!("@{}", args.path.display());
    let func = match lua.load(&source).set_name(&chunk_name).into_function() {
        Ok(f) => f,
        Err(err) => {
            return Ok(CheckReport {
                diagnostics: vec![Diagnostic {
                    location: format_lua_error_location(&args.path, &err),
                    message: err.to_string(),
                }],
            });
        }
    };

    let task = exec_ctx.new_task(TaskKind::Load);
    let thread = lua
        .create_thread(func)
        .map_err(|e| format!("thread init failed: {e}"))?;
    attach_cpu_hook_to_thread(&thread, exec_ctx.clone());
    let async_thread = thread.into_async::<Value>(MultiValue::new());

    let exec_res = BudgetedAsyncFuture::new(exec_ctx, task.clone(), async_thread).await;
    task.mark_finished();

    let mut diagnostics = state.diagnostics.borrow().clone();
    if let Err(err) = exec_res {
        diagnostics.push(Diagnostic {
            location: format_lua_error_location(&args.path, &err),
            message: err.to_string(),
        });
    }

    Ok(CheckReport { diagnostics })
}

/// Long-lived managed Lua runtime (`omg-lua serve ...`).
pub async fn run_serve(args: &ServeArgs) -> Result<(), String> {
    run_serve_with_options(args, PeerConfig::default(), true).await
}

/// Configurable entry point for `serve` (used by tests for fast ping/parent-watch control).
pub async fn run_serve_with_options(
    args: &ServeArgs,
    peer_config: PeerConfig,
    watch_parent: bool,
) -> Result<(), String> {
    let source = fs::read_to_string(&args.config)
        .map_err(|e| format!("{}:0: failed to read config: {e}", args.config.display()))?;

    let (peer, mut incoming_rx) = RpcPeer::connect(&args.socket, peer_config).await?;

    // 1. Handshake: client.hello
    // Request all known v2 capabilities; the host computes the authoritative intersection
    // (requested ∩ manifest ∩ user_approved) and returns it in `welcome.granted`.
    let capabilities: Vec<String> = ALL_CAPABILITIES.iter().map(|c| (*c).to_owned()).collect();

    let hello_params = ClientHelloParams {
        protocol: ProtocolRange {
            min: PROTOCOL_VERSION_V2,
            max: PROTOCOL_VERSION_V2,
        },
        client: ClientInfo {
            kind: "lua".to_owned(),
            name: "omg-lua".to_owned(),
            version: OMG_LUA_VERSION.to_owned(),
            instance: Some(args.instance.clone()),
        },
        token: args.token.clone(),
        capabilities,
        features: vec!["server_requests".to_owned(), "cancel".to_owned()],
    };
    let hello_val = serde_json::to_value(hello_params)
        .map_err(|e| format!("failed to encode client.hello: {e}"))?;
    let hello_resp = peer
        .call(method::CLIENT_HELLO, Some(hello_val))
        .await
        .map_err(|e| format!("client.hello failed ({}): {}", e.code, e.message))?;
    let welcome: ClientWelcomeResult = serde_json::from_value(hello_resp)
        .map_err(|e| format!("invalid client.hello response: {e}"))?;

    // 2. Initialize Lua sandbox + state + omg.* API
    let lua = Lua::new();
    let exec_ctx = ExecContext::new();
    let effective_instance = if welcome.principal.kind == "plugin" {
        match &welcome.principal.id {
            Some(pid) if !pid.is_empty() => format!("plugin:{pid}"),
            _ => args.instance.clone(),
        }
    } else {
        args.instance.clone()
    };
    let instance_kind = if welcome.principal.kind == "plugin" {
        InstanceKind::Plugin
    } else {
        InstanceKind::from_instance_str(&effective_instance)
    };
    let sandbox_dir = match instance_kind {
        InstanceKind::Plugin => args.plugin_dir.as_deref().or_else(|| args.config.parent()),
        InstanceKind::User => args.config.parent(),
    };
    configure_sandbox(
        &lua,
        instance_kind,
        sandbox_dir,
        args.resources_lua.as_deref(),
        exec_ctx.clone(),
    )
    .map_err(|e| format!("sandbox init failed: {e}"))?;

    let state_store = StateStore::open(args.state_dir.as_deref(), &effective_instance)?;
    let (events_dirty_tx, mut events_dirty_rx) = mpsc::unbounded_channel::<()>();
    let state = RuntimeState::new(
        RuntimeMode::Serve,
        effective_instance,
        Some(peer.clone()),
        exec_ctx.clone(),
        state_store,
        Some(events_dirty_tx),
    );
    state.set_granted_capabilities(welcome.granted);
    register_omg_api(&lua, state.clone()).map_err(|e| format!("api init failed: {e}"))?;

    // 3. Load init.lua
    let chunk_name = format!("@{}", args.config.display());
    let func = lua
        .load(&source)
        .set_name(&chunk_name)
        .into_function()
        .map_err(|e| format!("{}: {e}", format_lua_error_location(&args.config, &e)))?;

    let load_task = exec_ctx.new_task(TaskKind::Load);
    let thread = lua
        .create_thread(func)
        .map_err(|e| format!("failed to create load thread: {e}"))?;
    attach_cpu_hook_to_thread(&thread, exec_ctx.clone());
    let async_thread = thread.into_async::<Value>(MultiValue::new());
    let load_res =
        BudgetedAsyncFuture::new(exec_ctx.clone(), load_task.clone(), async_thread).await;
    load_task.mark_finished();
    if let Err(err) = load_res {
        state.stop_all_timers();
        return Err(format!(
            "{}: {err}",
            format_lua_error_location(&args.config, &err)
        ));
    }

    // 4. Register all actions via action.register
    let action_names: Vec<String> = state.action_order.borrow().clone();
    for name in action_names {
        let spec_opt = state.actions.borrow().get(&name).map(|a| a.spec.clone());
        if let Some(spec) = spec_opt {
            let mut params = serde_json::to_value(&spec)
                .map_err(|e| format!("failed to serialize action `{name}`: {e}"))?;
            if let Some(obj) = params.as_object_mut() {
                obj.insert("generation".to_owned(), json!(args.generation));
            }
            if let Err(err) = peer.call("action.register", Some(params)).await {
                if err.code == error_code::UNAVAILABLE {
                    return Err(format!("action.register failed: {}", err.message));
                }
                eprintln!(
                    "[omg-lua:{}][warn] failed to register action `{name}`: {}",
                    args.instance, err.message
                );
            }
        }
    }

    // 4b. Apply keymap (bindings, unbinds, modes) before client.ready
    if instance_kind == InstanceKind::User {
        let keymap_params = serde_json::to_value(state.keymap.snapshot(args.generation))
            .map_err(|e| format!("failed to encode keymap.apply: {e}"))?;
        if let Err(err) = peer.call(method::KEYMAP_APPLY, Some(keymap_params)).await {
            if err.code == error_code::UNAVAILABLE || err.code == error_code::GENERATION_CONFLICT {
                return Err(format!(
                    "keymap.apply failed ({}): {}",
                    err.code, err.message
                ));
            }
            eprintln!(
                "[omg-lua:{}][warn] keymap.apply failed ({}): {}",
                args.instance, err.code, err.message
            );
        }
    }

    // 4c. Register Inspector panes and staged tab menu before client.ready
    for pane_spec in state.slots.inspector_register_specs(args.generation) {
        let pane_id = pane_spec.id.clone();
        let params = serde_json::to_value(&pane_spec)
            .map_err(|e| format!("failed to encode slot.inspector.register `{pane_id}`: {e}"))?;
        if let Err(err) = peer
            .call(method::SLOT_INSPECTOR_REGISTER, Some(params))
            .await
        {
            if err.code == error_code::UNAVAILABLE || err.code == error_code::GENERATION_CONFLICT {
                return Err(format!(
                    "slot.inspector.register `{pane_id}` failed ({}): {}",
                    err.code, err.message
                ));
            }
            eprintln!(
                "[omg-lua:{}][warn] failed to register inspector pane `{pane_id}`: {}",
                args.instance, err.message
            );
        }
    }

    if let Some(menu_params) = state.slots.take_staged_tab_menu(args.generation) {
        let params = serde_json::to_value(&menu_params)
            .map_err(|e| format!("failed to encode slot.tab.menu: {e}"))?;
        if let Err(err) = peer.call(method::SLOT_TAB_MENU, Some(params)).await {
            if err.code == error_code::UNAVAILABLE || err.code == error_code::GENERATION_CONFLICT {
                return Err(format!(
                    "slot.tab.menu failed ({}): {}",
                    err.code, err.message
                ));
            }
            eprintln!(
                "[omg-lua:{}][warn] slot.tab.menu failed ({}): {}",
                args.instance, err.code, err.message
            );
        }
    }

    // 5. Send client.ready { generation }
    let ready_val = serde_json::to_value(ClientReadyParams {
        generation: args.generation,
    })
    .map_err(|e| format!("failed to encode client.ready: {e}"))?;
    peer.call(method::CLIENT_READY, Some(ready_val))
        .await
        .map_err(|e| format!("client.ready failed ({}): {}", e.code, e.message))?;

    state.phase.set(LoadPhase::Ready);

    // 6. Subscribe merged omg.on topics
    let sub_tracker = Rc::new(RefCell::new(SubscriptionTracker::default()));
    sync_event_subscription(&peer, &state, &sub_tracker).await;

    // 7. Fire local config.ready handlers
    dispatch_local_event(
        &lua,
        &state,
        LOCAL_TOPIC_CONFIG_READY,
        json!({ "generation": args.generation }),
    );

    // 8. Main event loop
    let active_actions: Rc<RefCell<HashMap<RpcId, Rc<TaskHandle>>>> =
        Rc::new(RefCell::new(HashMap::new()));
    let mut parent_exit_rx = if watch_parent {
        Some(spawn_parent_exit_watch(current_ppid()))
    } else {
        None
    };

    let mut sigterm = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        .map_err(|e| format!("failed to register SIGTERM handler: {e}"))?;
    let mut sigint = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt())
        .map_err(|e| format!("failed to register SIGINT handler: {e}"))?;

    loop {
        tokio::select! {
            msg = incoming_rx.recv() => {
                match msg {
                    Some(IncomingMessage::Request(req)) => {
                        handle_server_request(&lua, &peer, &state, &active_actions, req);
                    }
                    Some(IncomingMessage::Notification(notif)) => {
                        handle_server_notification(
                            &lua,
                            &peer,
                            &state,
                            &active_actions,
                            &sub_tracker,
                            notif,
                        );
                    }
                    Some(IncomingMessage::Disconnected(_)) | None => {
                        break;
                    }
                }
            }
            Some(()) = events_dirty_rx.recv() => {
                sync_event_subscription(&peer, &state, &sub_tracker).await;
            }
            _ = sigterm.recv() => {
                let bye = serde_json::to_value(ClientByeParams {
                    reason: Some("sigterm".to_owned()),
                }).ok();
                let _ = peer.notify(method::CLIENT_BYE, bye);
                break;
            }
            _ = sigint.recv() => {
                let bye = serde_json::to_value(ClientByeParams {
                    reason: Some("sigint".to_owned()),
                }).ok();
                let _ = peer.notify(method::CLIENT_BYE, bye);
                break;
            }
            _ = async {
                if let Some(rx) = parent_exit_rx.as_mut() {
                    let _ = rx.await;
                } else {
                    std::future::pending::<()>().await;
                }
            } => {
                break;
            }
        }
    }

    // Cleanup all running tasks & timers
    for (_, task) in active_actions.borrow_mut().drain() {
        task.cancel("runtime_shutdown");
    }
    state.stop_all_timers();
    Ok(())
}

/// One-shot script or single-action execution (`omg-lua run <script> ...`).
pub async fn run_script(args: &RunArgs) -> Result<(), String> {
    let source = fs::read_to_string(&args.script)
        .map_err(|e| format!("{}:0: failed to read script: {e}", args.script.display()))?;

    let socket_path = args
        .socket
        .clone()
        .or_else(|| std::env::var_os("OMG_CONTROL_SOCKET").map(std::path::PathBuf::from));

    let (peer_opt, incoming_rx_opt) = if let Some(sock) = socket_path {
        let (peer, rx) = RpcPeer::connect(&sock, PeerConfig::default()).await?;
        // Connect as `user`, do NOT send `client.ready`.
        let hello_params = ClientHelloParams {
            protocol: ProtocolRange {
                min: PROTOCOL_VERSION_V2,
                max: PROTOCOL_VERSION_V2,
            },
            client: ClientInfo {
                kind: "lua".to_owned(),
                name: "omg-lua".to_owned(),
                version: OMG_LUA_VERSION.to_owned(),
                instance: Some("user".to_owned()),
            },
            token: None,
            capabilities: vec![
                capability::EVENTS.to_owned(),
                capability::ACTIONS.to_owned(),
                capability::SLOTS.to_owned(),
                capability::LAYER.to_owned(),
                capability::TOPOLOGY_WRITE.to_owned(),
                capability::PANE_READ.to_owned(),
                capability::PANE_WRITE.to_owned(),
                capability::PROCESS_EXEC.to_owned(),
            ],
            features: vec!["cancel".to_owned()],
        };
        let hello_val = serde_json::to_value(hello_params)
            .map_err(|e| format!("failed to encode client.hello: {e}"))?;
        peer.call(method::CLIENT_HELLO, Some(hello_val))
            .await
            .map_err(|e| format!("client.hello failed ({}): {}", e.code, e.message))?;
        (Some(peer), Some(rx))
    } else {
        (None, None)
    };

    let lua = Lua::new();
    let exec_ctx = ExecContext::new();
    configure_sandbox(
        &lua,
        InstanceKind::User,
        args.script.parent(),
        args.resources_lua.as_deref(),
        exec_ctx.clone(),
    )
    .map_err(|e| format!("sandbox init failed: {e}"))?;

    // Expose `arg` table
    let arg_tbl = lua
        .create_table()
        .map_err(|e| format!("failed to create arg table: {e}"))?;
    let _ = arg_tbl.set(0, args.script.display().to_string());
    for (idx, a) in args.script_args.iter().enumerate() {
        let _ = arg_tbl.set(idx + 1, a.as_str());
    }
    lua.globals()
        .set("arg", arg_tbl)
        .map_err(|e| format!("failed to set arg global: {e}"))?;

    let state_store = StateStore::open(args.state_dir.as_deref(), "user")?;
    let (events_dirty_tx, mut events_dirty_rx) = mpsc::unbounded_channel::<()>();
    let state = RuntimeState::new(
        RuntimeMode::Run,
        "user".to_owned(),
        peer_opt.clone(),
        exec_ctx.clone(),
        state_store,
        Some(events_dirty_tx),
    );
    register_omg_api(&lua, state.clone()).map_err(|e| format!("api init failed: {e}"))?;

    // Pump incoming events in background if connected
    let sub_tracker = Rc::new(RefCell::new(SubscriptionTracker::default()));
    let active_actions: Rc<RefCell<HashMap<RpcId, Rc<TaskHandle>>>> =
        Rc::new(RefCell::new(HashMap::new()));

    let pump_handle = if let (Some(peer), Some(mut rx)) = (peer_opt.clone(), incoming_rx_opt) {
        let lua_p = lua.clone();
        let state_p = state.clone();
        let active_p = active_actions.clone();
        let tracker_p = sub_tracker.clone();
        Some(tokio::task::spawn_local(async move {
            loop {
                tokio::select! {
                    msg = rx.recv() => {
                        match msg {
                            Some(IncomingMessage::Notification(notif)) => {
                                handle_server_notification(
                                    &lua_p,
                                    &peer,
                                    &state_p,
                                    &active_p,
                                    &tracker_p,
                                    notif,
                                );
                            }
                            Some(IncomingMessage::Request(req)) => {
                                let _ = peer.reply_error(
                                    Some(req.id),
                                    RpcError::method_not_found(&req.method),
                                );
                            }
                            Some(IncomingMessage::Disconnected(_)) | None => break,
                        }
                    }
                    Some(()) = events_dirty_rx.recv() => {
                        sync_event_subscription(&peer, &state_p, &tracker_p).await;
                    }
                }
            }
        }))
    } else {
        None
    };

    // Execute top-level script
    let chunk_name = format!("@{}", args.script.display());
    let func = lua
        .load(&source)
        .set_name(&chunk_name)
        .into_function()
        .map_err(|e| format!("{}: {e}", format_lua_error_location(&args.script, &e)))?;

    let task = exec_ctx.new_task(TaskKind::RunScript);
    let thread = lua
        .create_thread(func)
        .map_err(|e| format!("failed to create script thread: {e}"))?;
    attach_cpu_hook_to_thread(&thread, exec_ctx.clone());
    let async_thread = thread.into_async::<Value>(MultiValue::new());
    let script_res = BudgetedAsyncFuture::new(exec_ctx.clone(), task.clone(), async_thread).await;
    task.mark_finished();
    if let Err(err) = script_res {
        state.stop_all_timers();
        if let Some(h) = pump_handle {
            h.abort();
        }
        return Err(format!(
            "{}: {err}",
            format_lua_error_location(&args.script, &err)
        ));
    }

    // If `--action <name>` was requested, invoke it directly
    if let Some(action_name) = &args.action {
        let run_key_opt = state
            .actions
            .borrow()
            .get(action_name)
            .map(|a| a.run_key.clone());
        let Some(run_key) = run_key_opt else {
            state.stop_all_timers();
            if let Some(h) = pump_handle {
                h.abort();
            }
            return Err(format!(
                "action `{action_name}` not found in {}",
                args.script.display()
            ));
        };

        let ctx_tbl = lua
            .create_table()
            .map_err(|e| format!("failed to create ctx: {e}"))?;
        let _ = ctx_tbl.set("origin", "cli");
        let args_tbl = lua
            .create_table()
            .map_err(|e| format!("failed to create args: {e}"))?;
        for (idx, a) in args.script_args.iter().enumerate() {
            let _ = args_tbl.set(idx + 1, a.as_str());
        }
        let mut call_args = MultiValue::new();
        call_args.push_back(Value::Table(ctx_tbl));
        call_args.push_back(Value::Table(args_tbl));

        let act_task = exec_ctx.new_task(TaskKind::RunScript);
        let act_res = run_lua_func_async(&lua, &exec_ctx, &act_task, &run_key, call_args).await;
        act_task.mark_finished();
        if let Err(err) = act_res {
            state.stop_all_timers();
            if let Some(h) = pump_handle {
                h.abort();
            }
            return Err(format!("action `{action_name}` failed: {err}"));
        }
    }

    // Sync any events registered during top-level execution
    if let Some(peer) = &peer_opt {
        sync_event_subscription(peer, &state, &sub_tracker).await;
    }

    // Wait for all active tasks (e.g. timers) to complete
    while state.active_tasks.get() > 0 {
        state.active_tasks_notify.notified().await;
    }

    if let Some(peer) = &peer_opt {
        let bye = serde_json::to_value(ClientByeParams {
            reason: Some("completed".to_owned()),
        })
        .ok();
        let _ = peer.notify(method::CLIENT_BYE, bye);
    }
    if let Some(h) = pump_handle {
        h.abort();
    }

    Ok(())
}

fn handle_server_request(
    lua: &Lua,
    peer: &RpcPeer,
    state: &Rc<RuntimeState>,
    active_actions: &Rc<RefCell<HashMap<RpcId, Rc<TaskHandle>>>>,
    req: RpcRequest,
) {
    if req.method != "action.invoke" {
        let _ = peer.reply_error(Some(req.id), RpcError::method_not_found(&req.method));
        return;
    }

    let params = req.params.unwrap_or_else(|| json!({}));
    let Some(name) = params.get("name").and_then(|v| v.as_str()) else {
        let _ = peer.reply_error(
            Some(req.id),
            RpcError::invalid_params("action.invoke requires string `name`"),
        );
        return;
    };

    let run_key_opt = state.actions.borrow().get(name).map(|a| a.run_key.clone());
    let Some(run_key) = run_key_opt else {
        let _ = peer.reply_error(
            Some(req.id),
            RpcError::new(error_code::NOT_FOUND, format!("unknown action `{name}`")),
        );
        return;
    };

    let req_id = req.id;
    let task = state.exec_ctx.new_task(TaskKind::Action);
    active_actions
        .borrow_mut()
        .insert(req_id.clone(), task.clone());

    let budget = state.exec_ctx.action_wall_budget.get();
    crate::sandbox::spawn_budget_watchdog(task.clone(), budget);

    let lua_c = lua.clone();
    let peer_c = peer.clone();
    let state_c = state.clone();
    let active_c = active_actions.clone();
    let ctx_json = params
        .get("ctx")
        .cloned()
        .unwrap_or_else(|| json!({ "origin": "palette" }));
    let args_json = params.get("args").cloned().unwrap_or(JsonValue::Null);

    state.inc_active_tasks();
    tokio::task::spawn_local(async move {
        let ctx_val = lua_c.to_value(&ctx_json).unwrap_or(Value::Nil);
        let args_val = lua_c.to_value(&args_json).unwrap_or(Value::Nil);
        let mut call_args = MultiValue::new();
        call_args.push_back(ctx_val);
        call_args.push_back(args_val);

        let res = run_lua_func_async(&lua_c, &state_c.exec_ctx, &task, &run_key, call_args).await;
        task.mark_finished();
        active_c.borrow_mut().remove(&req_id);
        state_c.dec_active_tasks();

        if task.is_cancelled() {
            if let Some(in_flight_id) = task.take_in_flight_rpc() {
                peer_c.cancel_outbound(in_flight_id);
            }
            let reason = task
                .cancel_reason()
                .unwrap_or_else(|| "cancelled".to_owned());
            if reason == "host_cancel" {
                let _ = peer_c.reply_error(Some(req_id), RpcError::cancelled("action cancelled"));
            } else {
                let _ = peer_c.reply_error(
                    Some(req_id),
                    RpcError::new(error_code::TIMEOUT, format!("action aborted: {reason}")),
                );
            }
            return;
        }

        match res {
            Ok(Value::Nil) => {
                let _ = peer_c.reply(req_id, json!({ "ok": true }));
            }
            Ok(val) => {
                let json_res = lua_c
                    .from_value::<JsonValue>(val)
                    .unwrap_or_else(|_| json!({ "ok": true }));
                let _ = peer_c.reply(req_id, json_res);
            }
            Err(err) => {
                let _ = peer_c.reply_error(
                    Some(req_id),
                    RpcError::new(error_code::OPERATION_FAILED, err.to_string()),
                );
            }
        }
    });
}

fn handle_server_notification(
    lua: &Lua,
    peer: &RpcPeer,
    state: &Rc<RuntimeState>,
    active_actions: &Rc<RefCell<HashMap<RpcId, Rc<TaskHandle>>>>,
    sub_tracker: &Rc<RefCell<SubscriptionTracker>>,
    notif: control_protocol::RpcNotification,
) {
    match notif.method.as_str() {
        method::CANCEL => {
            if let Some(params) = notif.params {
                if let Ok(cancel) = serde_json::from_value::<CancelParams>(params) {
                    if let Some(task) = active_actions.borrow().get(&cancel.id).cloned() {
                        if let Some(in_flight_id) = task.take_in_flight_rpc() {
                            peer.cancel_outbound(in_flight_id);
                        }
                        task.cancel("host_cancel");
                    }
                }
            }
        }
        method::EVENT => {
            if let Some(params) = notif.params {
                if let Ok(ev) = serde_json::from_value::<EventNotificationParams>(params) {
                    let gap_detected = {
                        let mut tracker = sub_tracker.borrow_mut();
                        let gap = match tracker.last_seq {
                            Some(last) if ev.seq > last + 1 => Some((last + 1, ev.seq)),
                            _ => None,
                        };
                        tracker.last_seq = Some(ev.seq);
                        gap
                    };

                    if let Some((expected_seq, received_seq)) = gap_detected {
                        trigger_resync(
                            lua.clone(),
                            peer.clone(),
                            state.clone(),
                            sub_tracker.clone(),
                            ev.subscription.clone(),
                            json!({
                                "reason": "seq_gap",
                                "expected_seq": expected_seq,
                                "received_seq": received_seq,
                            }),
                        );
                    }

                    dispatch_remote_event(lua, state, ev);
                }
            }
        }
        method::EVENTS_OVERFLOW => {
            if let Some(params) = notif.params {
                if let Ok(ov) = serde_json::from_value::<EventsOverflowParams>(params) {
                    trigger_resync(
                        lua.clone(),
                        peer.clone(),
                        state.clone(),
                        sub_tracker.clone(),
                        ov.subscription,
                        json!({
                            "reason": "overflow",
                            "dropped": ov.dropped,
                            "last_seq": ov.last_seq,
                        }),
                    );
                }
            }
        }
        method::KEYBINDING_INVOKE => {
            if let Some(params) = notif.params {
                if let Ok(inv) = serde_json::from_value::<KeybindingInvokeParams>(params) {
                    dispatch_keybinding_invoke(lua, peer, state, inv);
                }
            }
        }
        method::SLOT_INSPECTOR_VISIBILITY => {
            if let Some(params) = notif.params {
                if let Ok(vis) = serde_json::from_value::<SlotInspectorVisibilityParams>(params) {
                    dispatch_inspector_visibility(lua, peer, state, vis);
                }
            }
        }
        method::SLOT_INSPECTOR_ACTION => {
            if let Some(params) = notif.params {
                if let Ok(act) = serde_json::from_value::<SlotInspectorActionParams>(params) {
                    dispatch_inspector_action(lua, peer, state, act);
                }
            }
        }
        _ => {}
    }
}

fn dispatch_keybinding_invoke(
    lua: &Lua,
    peer: &RpcPeer,
    state: &Rc<RuntimeState>,
    inv: KeybindingInvokeParams,
) {
    let Some(cb_key) = state.keymap.get_callback(&inv.callback_id) else {
        eprintln!(
            "[omg-lua:{}][warn] keybinding.invoke unknown callback_id `{}`",
            state.instance, inv.callback_id
        );
        return;
    };

    let task = state.exec_ctx.new_task(TaskKind::Action);
    let budget = state.exec_ctx.action_wall_budget.get();
    crate::sandbox::spawn_budget_watchdog(task.clone(), budget);

    let lua_c = lua.clone();
    let peer_c = peer.clone();
    let state_c = state.clone();
    let mut ctx_json = inv.ctx.unwrap_or_else(|| json!({ "origin": "key" }));
    if let (Some(key_str), Some(obj)) = (&inv.key, ctx_json.as_object_mut()) {
        obj.entry("key".to_owned())
            .or_insert_with(|| JsonValue::String(key_str.clone()));
        obj.entry("origin".to_owned())
            .or_insert_with(|| JsonValue::String("key".to_owned()));
    }
    let callback_id = inv.callback_id;

    state.inc_active_tasks();
    tokio::task::spawn_local(async move {
        let ctx_val = lua_c.to_value(&ctx_json).unwrap_or(Value::Nil);
        let mut call_args = MultiValue::new();
        call_args.push_back(ctx_val);

        let res = run_lua_func_async(&lua_c, &state_c.exec_ctx, &task, &cb_key, call_args).await;
        task.mark_finished();
        if task.is_cancelled() {
            if let Some(in_flight_id) = task.take_in_flight_rpc() {
                peer_c.cancel_outbound(in_flight_id);
            }
            let reason = task
                .cancel_reason()
                .unwrap_or_else(|| "cancelled".to_owned());
            eprintln!(
                "[omg-lua:{}][warn] keybinding callback `{callback_id}` aborted: {reason}",
                state_c.instance
            );
        } else if let Err(err) = res {
            eprintln!(
                "[omg-lua:{}][error] keybinding callback `{callback_id}` failed: {err}",
                state_c.instance
            );
        }
        state_c.dec_active_tasks();
    });
}

fn trigger_resync(
    lua: Lua,
    peer: RpcPeer,
    state: Rc<RuntimeState>,
    sub_tracker: Rc<RefCell<SubscriptionTracker>>,
    subscription: String,
    meta: JsonValue,
) {
    tokio::task::spawn_local(async move {
        let params = serde_json::to_value(EventsSnapshotParams {
            subscription: Some(subscription.clone()),
            topics: None,
        })
        .ok();
        match peer.call(method::EVENTS_SNAPSHOT, params).await {
            Ok(snapshot) => {
                if let Some(seq) = snapshot.get("seq").and_then(|v| v.as_u64()) {
                    sub_tracker.borrow_mut().last_seq = Some(seq);
                }
                let mut payload = meta;
                if let Some(obj) = payload.as_object_mut() {
                    obj.insert("subscription".to_owned(), json!(subscription));
                    obj.insert("snapshot".to_owned(), snapshot);
                }
                dispatch_local_event(&lua, &state, LOCAL_TOPIC_EVENTS_RESYNCED, payload);
            }
            Err(err) => {
                eprintln!(
                    "[omg-lua:{}][warn] events.snapshot failed during resync: {}",
                    state.instance, err.message
                );
            }
        }
    });
}

async fn sync_event_subscription(
    peer: &RpcPeer,
    state: &Rc<RuntimeState>,
    tracker: &Rc<RefCell<SubscriptionTracker>>,
) {
    let desired = state.subscribed_remote_topics();
    let current_topics = tracker.borrow().subscribed_topics.clone();
    if desired == current_topics {
        return;
    }

    // Unsubscribe previous subscription if one exists
    let prev_sub = tracker.borrow_mut().subscription_id.take();
    if let Some(sub_id) = prev_sub {
        let params = serde_json::to_value(EventsUnsubscribeParams {
            subscription: sub_id,
        })
        .ok();
        let _ = peer.call(method::EVENTS_UNSUBSCRIBE, params).await;
    }

    if desired.is_empty() {
        let mut t = tracker.borrow_mut();
        t.subscribed_topics.clear();
        t.last_seq = None;
        return;
    }

    let params = serde_json::to_value(EventsSubscribeParams {
        topics: desired.clone(),
        filter: None,
        snapshot: false,
    })
    .ok();

    match peer.call(method::EVENTS_SUBSCRIBE, params).await {
        Ok(val) => {
            if let Ok(res) = serde_json::from_value::<EventsSubscribeResult>(val) {
                let mut t = tracker.borrow_mut();
                t.subscription_id = Some(res.subscription);
                t.subscribed_topics = desired;
                t.last_seq = Some(res.seq);
            }
        }
        Err(err) => {
            eprintln!(
                "[omg-lua:{}][warn] events.subscribe failed: {}",
                state.instance, err.message
            );
        }
    }
}

fn dispatch_local_event(lua: &Lua, state: &Rc<RuntimeState>, topic: &str, data: JsonValue) {
    let ev = EventNotificationParams {
        subscription: "local".to_owned(),
        seq: 0,
        topic: topic.to_owned(),
        ts_ms: 0,
        data,
    };
    dispatch_remote_event(lua, state, ev);
}

fn dispatch_remote_event(lua: &Lua, state: &Rc<RuntimeState>, ev: EventNotificationParams) {
    {
        let waiters = state.event_waiters.borrow();
        for w in waiters.iter() {
            if w.topic == ev.topic {
                let _ = w.tx.send(ev.clone());
            }
        }
    }

    let matching: Vec<mlua::RegistryKey> = state
        .event_handlers
        .borrow()
        .iter()
        .filter(|h| h.topic == ev.topic)
        .filter_map(|h| {
            let f: mlua::Function = lua.registry_value(&h.fn_key).ok()?;
            lua.create_registry_value(f).ok()
        })
        .collect();

    if matching.is_empty() {
        return;
    }

    for fn_key in matching {
        let lua_c = lua.clone();
        let state_c = state.clone();
        let ev_c = ev.clone();
        state.inc_active_tasks();
        tokio::task::spawn_local(async move {
            let task = state_c.exec_ctx.new_task(TaskKind::Event);
            let ctx_tbl = match build_event_ctx(&lua_c, &ev_c) {
                Ok(t) => t,
                Err(_) => {
                    let _ = lua_c.remove_registry_value(fn_key);
                    state_c.dec_active_tasks();
                    return;
                }
            };
            let ev_tbl = match build_event_table(&lua_c, &ev_c) {
                Ok(t) => t,
                Err(_) => {
                    let _ = lua_c.remove_registry_value(fn_key);
                    state_c.dec_active_tasks();
                    return;
                }
            };
            let mut args = MultiValue::new();
            args.push_back(Value::Table(ctx_tbl));
            args.push_back(Value::Table(ev_tbl));

            if let Err(err) =
                run_lua_func_async(&lua_c, &state_c.exec_ctx, &task, &fn_key, args).await
            {
                eprintln!(
                    "[omg-lua:{}][error] event `{}` handler failed: {err}",
                    state_c.instance, ev_c.topic
                );
            }
            task.mark_finished();
            let _ = lua_c.remove_registry_value(fn_key);
            state_c.dec_active_tasks();
        });
    }
}

fn build_event_ctx(lua: &Lua, ev: &EventNotificationParams) -> mlua::Result<mlua::Table> {
    let ctx = lua.create_table()?;
    ctx.set("origin", "event")?;
    if let Some(obj) = ev.data.as_object() {
        for field in [
            "workspace_id",
            "window_id",
            "tab_id",
            "pane_id",
            "block_id",
            "layer_id",
        ] {
            if let Some(v) = obj.get(field) {
                ctx.set(field, lua.to_value(v)?)?;
            }
        }
    }
    Ok(ctx)
}

pub(crate) fn build_event_table(
    lua: &Lua,
    ev: &EventNotificationParams,
) -> mlua::Result<mlua::Table> {
    let tbl = lua.create_table()?;
    // Direct payload fields on `ev`
    if let Some(obj) = ev.data.as_object() {
        for (k, v) in obj {
            tbl.set(k.as_str(), lua.to_value(v)?)?;
        }
    }
    // Always preserve ev.topic, ev.data, ev.seq, ev.ts_ms
    tbl.set("topic", ev.topic.as_str())?;
    tbl.set("data", lua.to_value(&ev.data)?)?;
    tbl.set("seq", ev.seq)?;
    tbl.set("ts_ms", ev.ts_ms)?;
    Ok(tbl)
}

fn format_lua_error_location(path: &Path, err: &mlua::Error) -> String {
    let text = err.to_string();
    let display = path.display().to_string();
    if let Some(pos) = text.find(&display) {
        let rest = &text[pos + display.len()..];
        if let Some(after_colon) = rest.strip_prefix(':') {
            let line_digits: String = after_colon
                .chars()
                .take_while(|c| c.is_ascii_digit())
                .collect();
            if !line_digits.is_empty() {
                return format!("{display}:{line_digits}");
            }
        }
    }
    format!("{display}:0")
}
