use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::time::Duration;

use control_protocol::constants::is_known_topic;
use control_protocol::{capability, EventNotificationParams, RpcError};
use mlua::{
    Function, Lua, LuaSerdeExt, MultiValue, RegistryKey, Table, UserData, UserDataMethods, Value,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value as JsonValue};
use tokio::sync::oneshot;

use crate::blocks::register_blocks_api;
use crate::exec::{
    send_signal_to_group, ExecOptions, SpawnedProcess, DEFAULT_EXEC_TIMEOUT,
    DEFAULT_MAX_OUTPUT_BYTES, HARD_MAX_OUTPUT_BYTES,
};
use crate::keymap::{register_keymap_api, KeymapState};
use crate::layers::register_layers_api;
use crate::sandbox::{
    run_lua_func_async, ExecContext, InstanceKind, TaskHandle, TaskKind, CANCELLED_ERROR_PREFIX,
};
use crate::slots::{register_slots_api, SlotsState};
use crate::state::StateStore;
use crate::transport::RpcPeer;

pub const LOCAL_TOPIC_CONFIG_READY: &str = "config.ready";
pub const LOCAL_TOPIC_EVENTS_RESYNCED: &str = "events.resynced";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RuntimeMode {
    Serve,
    Check,
    Run,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LoadPhase {
    Loading,
    Ready,
    RunScript,
    Check,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Diagnostic {
    pub location: String,
    pub message: String,
}

impl std::fmt::Display for Diagnostic {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.location, self.message)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ActionSpec {
    pub name: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub keywords: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub args: Option<JsonValue>,
    #[serde(default)]
    pub repeats: bool,
    #[serde(default = "default_true")]
    pub palette: bool,
}

fn default_true() -> bool {
    true
}

pub struct RegisteredAction {
    pub spec: ActionSpec,
    pub run_key: Rc<RegistryKey>,
}

pub struct EventHandler {
    pub id: u64,
    pub topic: String,
    pub fn_key: RegistryKey,
}

pub struct EventWaiter {
    pub id: u64,
    pub topic: String,
    pub tx: tokio::sync::mpsc::UnboundedSender<EventNotificationParams>,
}

pub struct RuntimeState {
    pub mode: RuntimeMode,
    pub instance: String,
    pub instance_kind: InstanceKind,
    pub granted_capabilities: RefCell<HashSet<String>>,
    pub phase: Cell<LoadPhase>,
    pub peer: Option<RpcPeer>,
    pub exec_ctx: Rc<ExecContext>,
    pub state_store: RefCell<StateStore>,
    pub actions: RefCell<HashMap<String, RegisteredAction>>,
    pub action_order: RefCell<Vec<String>>,
    pub keymap: KeymapState,
    pub slots: SlotsState,
    pub event_handlers: RefCell<Vec<EventHandler>>,
    pub event_waiters: RefCell<Vec<EventWaiter>>,
    next_event_id: Cell<u64>,
    pub timers: RefCell<HashMap<u64, oneshot::Sender<()>>>,
    next_timer_id: Cell<u64>,
    pub active_tasks: Cell<usize>,
    pub active_tasks_notify: tokio::sync::Notify,
    pub diagnostics: RefCell<Vec<Diagnostic>>,
    pub events_dirty_tx: Option<tokio::sync::mpsc::UnboundedSender<()>>,
}

impl RuntimeState {
    pub fn new(
        mode: RuntimeMode,
        instance: String,
        peer: Option<RpcPeer>,
        exec_ctx: Rc<ExecContext>,
        state_store: StateStore,
        events_dirty_tx: Option<tokio::sync::mpsc::UnboundedSender<()>>,
    ) -> Rc<Self> {
        let instance_kind = InstanceKind::from_instance_str(&instance);
        let initial_phase = match mode {
            RuntimeMode::Serve => LoadPhase::Loading,
            RuntimeMode::Check => LoadPhase::Check,
            RuntimeMode::Run => LoadPhase::RunScript,
        };
        Rc::new(Self {
            mode,
            instance,
            instance_kind,
            granted_capabilities: RefCell::new(HashSet::new()),
            phase: Cell::new(initial_phase),
            peer,
            exec_ctx,
            state_store: RefCell::new(state_store),
            actions: RefCell::new(HashMap::new()),
            action_order: RefCell::new(Vec::new()),
            keymap: KeymapState::new(),
            slots: SlotsState::new(),
            event_handlers: RefCell::new(Vec::new()),
            event_waiters: RefCell::new(Vec::new()),
            next_event_id: Cell::new(1),
            timers: RefCell::new(HashMap::new()),
            next_timer_id: Cell::new(1),
            active_tasks: Cell::new(0),
            active_tasks_notify: tokio::sync::Notify::new(),
            diagnostics: RefCell::new(Vec::new()),
            events_dirty_tx,
        })
    }

    pub fn set_granted_capabilities(&self, caps: impl IntoIterator<Item = String>) {
        let mut set = self.granted_capabilities.borrow_mut();
        set.clear();
        set.extend(caps);
    }

    pub fn has_capability(&self, cap: &str) -> bool {
        match self.instance_kind {
            InstanceKind::User => true,
            InstanceKind::Plugin => self.granted_capabilities.borrow().contains(cap),
        }
    }

    pub fn inc_active_tasks(&self) {
        self.active_tasks.set(self.active_tasks.get() + 1);
    }

    pub fn dec_active_tasks(&self) {
        let cur = self.active_tasks.get();
        if cur > 0 {
            self.active_tasks.set(cur - 1);
        }
        if self.active_tasks.get() == 0 {
            self.active_tasks_notify.notify_waiters();
        }
    }

    pub fn record_diagnostic(&self, location: String, message: String) {
        eprintln!("[omg-lua:{}][warn] {location}: {message}", self.instance);
        self.diagnostics
            .borrow_mut()
            .push(Diagnostic { location, message });
    }

    pub fn subscribed_remote_topics(&self) -> Vec<String> {
        let mut topics: Vec<String> = self
            .event_handlers
            .borrow()
            .iter()
            .map(|h| h.topic.clone())
            .chain(self.event_waiters.borrow().iter().map(|w| w.topic.clone()))
            .filter(|t| t != LOCAL_TOPIC_CONFIG_READY && t != LOCAL_TOPIC_EVENTS_RESYNCED)
            .collect();
        topics.sort();
        topics.dedup();
        topics
    }

    pub fn stop_all_timers(&self) {
        let mut timers = self.timers.borrow_mut();
        for (_, cancel_tx) in timers.drain() {
            let _ = cancel_tx.send(());
        }
    }
}

/// Returns `(nil, err_table)` where `err_table` has `{ code, message }` and `__tostring`.
pub fn make_lua_error(
    lua: &Lua,
    code: &str,
    message: impl Into<String>,
) -> mlua::Result<MultiValue> {
    let msg = message.into();
    let tbl = lua.create_table()?;
    tbl.set("code", code)?;
    tbl.set("message", msg)?;

    let mt = lua.create_table()?;
    mt.set(
        "__tostring",
        lua.create_function(|_, t: Table| -> mlua::Result<String> {
            t.get::<String>("message")
                .or_else(|_| Ok("unknown error".to_owned()))
        })?,
    )?;
    tbl.set_metatable(Some(mt));

    Ok(MultiValue::from_vec(vec![Value::Nil, Value::Table(tbl)]))
}

pub(crate) fn rpc_err_to_lua(lua: &Lua, err: &RpcError) -> mlua::Result<MultiValue> {
    make_lua_error(lua, &err.code.to_string(), err.message.clone())
}

pub(crate) fn caller_location(lua: &Lua) -> String {
    lua.inspect_stack(1)
        .map(|debug| {
            let source = debug
                .source()
                .source
                .map(|s| s.trim_start_matches('@').to_owned())
                .unwrap_or_else(|| "<lua>".to_owned());
            let line = debug.curr_line();
            format!("{source}:{line}")
        })
        .unwrap_or_else(|| "<lua>:0".to_owned())
}

fn is_valid_user_action_name(name: &str) -> bool {
    !name.is_empty()
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
}

/// Registers the full `omg` global namespace on `lua`.
pub fn register_omg_api(lua: &Lua, state: Rc<RuntimeState>) -> mlua::Result<()> {
    let omg = lua.create_table()?;

    register_action_api(lua, &omg, state.clone())?;
    register_keymap_api(lua, &omg, state.clone())?;
    register_events_api(lua, &omg, state.clone())?;
    register_ui_api(lua, &omg, state.clone())?;
    register_slots_api(lua, &omg, state.clone())?;
    register_layers_api(lua, &omg, state.clone())?;
    register_blocks_api(lua, &omg, state.clone())?;
    register_exec_api(lua, &omg, state.clone())?;
    register_timers_api(lua, &omg, state.clone())?;
    register_json_api(lua, &omg)?;
    register_log_api(lua, &omg, state.clone())?;
    register_state_api(lua, &omg, state.clone())?;
    register_call_and_settings_api(lua, &omg, state)?;

    lua.globals().set("omg", omg)?;
    Ok(())
}

fn register_action_api(lua: &Lua, omg: &Table, state: Rc<RuntimeState>) -> mlua::Result<()> {
    let st = state.clone();
    let action_fn = lua.create_function(move |lua, val: Value| -> mlua::Result<MultiValue> {
        let loc = caller_location(lua);
        let phase = st.phase.get();
        if phase == LoadPhase::Ready {
            let msg = "omg.action can only be called during init.lua load or `omg do`".to_owned();
            st.record_diagnostic(loc, msg.clone());
            return make_lua_error(lua, "invalid_context", msg);
        }

        let Value::Table(tbl) = val else {
            let msg = "omg.action expects a table argument".to_owned();
            st.record_diagnostic(loc, msg.clone());
            return make_lua_error(lua, "invalid_params", msg);
        };

        let raw_name: String = match tbl.get::<Value>("name")? {
            Value::String(s) => s.to_str()?.to_owned(),
            _ => {
                let msg = "omg.action requires a non-empty string `name`".to_owned();
                st.record_diagnostic(loc, msg.clone());
                return make_lua_error(lua, "invalid_params", msg);
            }
        };

        let name = match st.instance_kind {
            InstanceKind::User => {
                if !is_valid_user_action_name(&raw_name) {
                    let msg = format!(
                        "omg.action `name` `{raw_name}` must use lowercase letters, digits, and underscores only"
                    );
                    st.record_diagnostic(loc, msg.clone());
                    return make_lua_error(lua, "invalid_params", msg);
                }
                raw_name
            }
            InstanceKind::Plugin => {
                if raw_name.trim().is_empty() {
                    let msg = "omg.action requires a non-empty string `name`".to_owned();
                    st.record_diagnostic(loc, msg.clone());
                    return make_lua_error(lua, "invalid_params", msg);
                }
                let plugin_id = st.instance.strip_prefix("plugin:").unwrap_or(&st.instance);
                let prefix = format!("{plugin_id}.");
                if let Some(suffix) = raw_name.strip_prefix(&prefix) {
                    if suffix.trim().is_empty() {
                        let msg =
                            format!("omg.action `name` `{raw_name}` must have a non-empty suffix");
                        st.record_diagnostic(loc, msg.clone());
                        return make_lua_error(lua, "invalid_params", msg);
                    }
                    raw_name
                } else {
                    format!("{prefix}{raw_name}")
                }
            }
        };

        let title: String = match tbl.get::<Value>("title")? {
            Value::String(s) => {
                let t = s.to_str()?.to_owned();
                if t.is_empty() {
                    let msg = format!("omg.action `{name}` requires a non-empty string `title`");
                    st.record_diagnostic(loc, msg.clone());
                    return make_lua_error(lua, "invalid_params", msg);
                }
                t
            }
            _ => {
                let msg = format!("omg.action `{name}` requires a string `title`");
                st.record_diagnostic(loc, msg.clone());
                return make_lua_error(lua, "invalid_params", msg);
            }
        };

        let run_fn: Function = match tbl.get::<Value>("run")? {
            Value::Function(f) => f,
            _ => {
                let msg = format!("omg.action `{name}` requires a function `run`");
                st.record_diagnostic(loc, msg.clone());
                return make_lua_error(lua, "invalid_params", msg);
            }
        };

        let description: Option<String> = match tbl.get::<Value>("description")? {
            Value::Nil => None,
            Value::String(s) => Some(s.to_str()?.to_owned()),
            _ => {
                let msg = format!("omg.action `{name}` `description` must be a string");
                st.record_diagnostic(loc, msg.clone());
                return make_lua_error(lua, "invalid_params", msg);
            }
        };

        let category: Option<String> = match tbl.get::<Value>("category")? {
            Value::Nil => None,
            Value::String(s) => Some(s.to_str()?.to_owned()),
            _ => {
                let msg = format!("omg.action `{name}` `category` must be a string");
                st.record_diagnostic(loc, msg.clone());
                return make_lua_error(lua, "invalid_params", msg);
            }
        };

        let mut keywords = Vec::new();
        match tbl.get::<Value>("keywords")? {
            Value::Nil => {}
            Value::Table(kw_tbl) => {
                for v in kw_tbl.sequence_values::<Value>() {
                    match v? {
                        Value::String(s) => keywords.push(s.to_str()?.to_owned()),
                        _ => {
                            let msg =
                                format!("omg.action `{name}` `keywords` must be an array of strings");
                            st.record_diagnostic(loc, msg.clone());
                            return make_lua_error(lua, "invalid_params", msg);
                        }
                    }
                }
            }
            _ => {
                let msg = format!("omg.action `{name}` `keywords` must be a table");
                st.record_diagnostic(loc, msg.clone());
                return make_lua_error(lua, "invalid_params", msg);
            }
        }

        let args: Option<JsonValue> = match tbl.get::<Value>("args")? {
            Value::Nil => None,
            v @ Value::Table(_) => Some(lua.from_value(v)?),
            _ => {
                let msg = format!("omg.action `{name}` `args` must be a table");
                st.record_diagnostic(loc, msg.clone());
                return make_lua_error(lua, "invalid_params", msg);
            }
        };

        let repeats = match tbl.get::<Value>("repeats")? {
            Value::Nil => false,
            Value::Boolean(b) => b,
            _ => {
                let msg = format!("omg.action `{name}` `repeats` must be a boolean");
                st.record_diagnostic(loc, msg.clone());
                return make_lua_error(lua, "invalid_params", msg);
            }
        };

        let palette = match tbl.get::<Value>("palette")? {
            Value::Nil => true,
            Value::Boolean(b) => b,
            _ => {
                let msg = format!("omg.action `{name}` `palette` must be a boolean");
                st.record_diagnostic(loc, msg.clone());
                return make_lua_error(lua, "invalid_params", msg);
            }
        };

        let run_key = Rc::new(lua.create_registry_value(run_fn)?);
        let spec = ActionSpec {
            name: name.clone(),
            title,
            description,
            category,
            keywords,
            args,
            repeats,
            palette,
        };

        let mut actions = st.actions.borrow_mut();
        if !actions.contains_key(&name) {
            st.action_order.borrow_mut().push(name.clone());
        }
        actions.insert(name, RegisteredAction { spec, run_key });

        Ok(MultiValue::from_vec(vec![Value::Boolean(true)]))
    })?;
    omg.set("action", action_fn)?;

    // omg.invoke(name, args?)
    let st_inv = state;
    let invoke_fn =
        lua.create_async_function(move |lua, (name, args): (String, Option<Value>)| {
            let st = st_inv.clone();
            async move {
                let Some(peer) = &st.peer else {
                    return make_lua_error(
                        &lua,
                        "offline",
                        "omg.invoke requires an active host connection",
                    );
                };
                let mut params = json!({ "name": name });
                if let Some(a) = args {
                    if !matches!(a, Value::Nil) {
                        let j: JsonValue = lua.from_value(a)?;
                        params["args"] = j;
                    }
                }
                match peer.call("action.invoke", Some(params)).await {
                    Ok(val) => Ok(MultiValue::from_vec(vec![lua.to_value(&val)?])),
                    Err(err) => rpc_err_to_lua(&lua, &err),
                }
            }
        })?;
    omg.set("invoke", invoke_fn)?;

    Ok(())
}

fn register_events_api(lua: &Lua, omg: &Table, state: Rc<RuntimeState>) -> mlua::Result<()> {
    let st_on = state.clone();
    let on_fn = lua.create_function(move |lua, (topic_val, fn_val): (Value, Value)| {
        let loc = caller_location(lua);
        let Value::String(topic_str) = topic_val else {
            let msg = "omg.on requires a string `topic`".to_owned();
            st_on.record_diagnostic(loc, msg.clone());
            return make_lua_error(lua, "invalid_params", msg);
        };
        let topic = topic_str.to_str()?.to_owned();
        if topic.is_empty() {
            let msg = "omg.on `topic` must not be empty".to_owned();
            st_on.record_diagnostic(loc, msg.clone());
            return make_lua_error(lua, "invalid_params", msg);
        }
        let Value::Function(func) = fn_val else {
            let msg = format!("omg.on `{topic}` requires a callback function");
            st_on.record_diagnostic(loc, msg.clone());
            return make_lua_error(lua, "invalid_params", msg);
        };

        if topic != LOCAL_TOPIC_CONFIG_READY
            && topic != LOCAL_TOPIC_EVENTS_RESYNCED
            && !is_known_topic(&topic)
        {
            let msg = format!("omg.on unknown event topic `{topic}`");
            st_on.record_diagnostic(loc, msg.clone());
            return make_lua_error(lua, "invalid_params", msg);
        }

        let id = st_on.next_event_id.get();
        st_on.next_event_id.set(id + 1);
        let fn_key = lua.create_registry_value(func)?;
        st_on
            .event_handlers
            .borrow_mut()
            .push(EventHandler { id, topic, fn_key });

        if st_on.phase.get() == LoadPhase::Ready || st_on.phase.get() == LoadPhase::RunScript {
            if let Some(tx) = &st_on.events_dirty_tx {
                let _ = tx.send(());
            }
        }

        Ok(MultiValue::from_vec(vec![Value::Integer(id as i64)]))
    })?;
    omg.set("on", on_fn)?;

    let st_off = state.clone();
    let off_fn = lua.create_function(move |lua, id: u64| {
        let mut handlers = st_off.event_handlers.borrow_mut();
        let pos = handlers.iter().position(|h| h.id == id);
        let removed = if let Some(idx) = pos {
            let h = handlers.remove(idx);
            let _ = lua.remove_registry_value(h.fn_key);
            true
        } else {
            false
        };
        if removed
            && (st_off.phase.get() == LoadPhase::Ready
                || st_off.phase.get() == LoadPhase::RunScript)
        {
            if let Some(tx) = &st_off.events_dirty_tx {
                let _ = tx.send(());
            }
        }
        Ok(removed)
    })?;
    omg.set("off", off_fn)?;

    // omg.wait(topic, opts?)
    let st_wait = state;
    let wait_fn = lua.create_async_function(
        move |lua, (topic_val, opts_val): (Value, Option<Value>)| {
            let st = st_wait.clone();
            async move {
                let loc = caller_location(&lua);
                let Value::String(topic_str) = topic_val else {
                    let msg = "omg.wait requires a string `topic`".to_owned();
                    if st.mode == RuntimeMode::Check {
                        st.record_diagnostic(loc, msg.clone());
                    }
                    return make_lua_error(&lua, "invalid_params", msg);
                };
                let topic = topic_str.to_str()?.to_owned();
                if topic.is_empty() {
                    let msg = "omg.wait `topic` must not be empty".to_owned();
                    if st.mode == RuntimeMode::Check {
                        st.record_diagnostic(loc, msg.clone());
                    }
                    return make_lua_error(&lua, "invalid_params", msg);
                }
                if topic != LOCAL_TOPIC_CONFIG_READY
                    && topic != LOCAL_TOPIC_EVENTS_RESYNCED
                    && !is_known_topic(&topic)
                {
                    let msg = format!("omg.wait unknown event topic `{topic}`");
                    if st.mode == RuntimeMode::Check {
                        st.record_diagnostic(loc, msg.clone());
                    }
                    return make_lua_error(&lua, "invalid_params", msg);
                }

                let mut timeout: Option<Duration> = None;
                let mut pane_id_filter: Option<String> = None;
                let mut tab_id_filter: Option<String> = None;
                let mut predicate_fn: Option<Function> = None;

                match opts_val {
                    None | Some(Value::Nil) => {}
                    Some(Value::Table(tbl)) => {
                        match tbl.get::<Value>("timeout_ms")? {
                            Value::Nil => match tbl.get::<Value>("timeout")? {
                                Value::Nil => {}
                                Value::Number(secs) if secs >= 0.0 => {
                                    timeout = Some(Duration::from_secs_f64(secs));
                                }
                                Value::Integer(secs) if secs >= 0 => {
                                    timeout = Some(Duration::from_secs(secs as u64));
                                }
                                _ => {
                                    let msg = "omg.wait `timeout` must be a non-negative number of seconds".to_owned();
                                    if st.mode == RuntimeMode::Check {
                                        st.record_diagnostic(loc, msg.clone());
                                    }
                                    return make_lua_error(&lua, "invalid_params", msg);
                                }
                            },
                            Value::Number(ms) if ms >= 0.0 => {
                                timeout = Some(Duration::from_secs_f64(ms / 1000.0));
                            }
                            Value::Integer(ms) if ms >= 0 => {
                                timeout = Some(Duration::from_millis(ms as u64));
                            }
                            _ => {
                                let msg = "omg.wait `timeout_ms` must be a non-negative number".to_owned();
                                if st.mode == RuntimeMode::Check {
                                    st.record_diagnostic(loc, msg.clone());
                                }
                                return make_lua_error(&lua, "invalid_params", msg);
                            }
                        }

                        match tbl.get::<Value>("pane_id")? {
                            Value::Nil => {}
                            Value::String(s) => pane_id_filter = Some(s.to_str()?.to_owned()),
                            _ => {
                                return make_lua_error(
                                    &lua,
                                    "invalid_params",
                                    "omg.wait `pane_id` must be a string",
                                );
                            }
                        }
                        match tbl.get::<Value>("tab_id")? {
                            Value::Nil => {}
                            Value::String(s) => tab_id_filter = Some(s.to_str()?.to_owned()),
                            _ => {
                                return make_lua_error(
                                    &lua,
                                    "invalid_params",
                                    "omg.wait `tab_id` must be a string",
                                );
                            }
                        }
                        match tbl.get::<Value>("filter")? {
                            Value::Nil => match tbl.get::<Value>("match")? {
                                Value::Nil => {}
                                Value::Function(f) => predicate_fn = Some(f),
                                _ => {
                                    return make_lua_error(
                                        &lua,
                                        "invalid_params",
                                        "omg.wait `match` must be a function",
                                    );
                                }
                            },
                            Value::Function(f) => predicate_fn = Some(f),
                            _ => {
                                return make_lua_error(
                                    &lua,
                                    "invalid_params",
                                    "omg.wait `filter` must be a function",
                                );
                            }
                        }
                    }
                    Some(_) => {
                        let msg = "omg.wait `opts` must be a table or nil".to_owned();
                        if st.mode == RuntimeMode::Check {
                            st.record_diagnostic(loc, msg.clone());
                        }
                        return make_lua_error(&lua, "invalid_params", msg);
                    }
                }

                if st.mode == RuntimeMode::Check {
                    return make_lua_error(
                        &lua,
                        "offline",
                        "omg.wait is unavailable in `check` mode",
                    );
                }
                if st.phase.get() == LoadPhase::Loading {
                    return make_lua_error(
                        &lua,
                        "invalid_context",
                        "omg.wait cannot be called during init.lua load",
                    );
                }

                let waiter_id = st.next_event_id.get();
                st.next_event_id.set(waiter_id + 1);
                let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
                st.event_waiters.borrow_mut().push(EventWaiter {
                    id: waiter_id,
                    topic: topic.clone(),
                    tx,
                });
                if let Some(dirty_tx) = &st.events_dirty_tx {
                    let _ = dirty_tx.send(());
                }

                struct WaiterGuard {
                    state: Rc<RuntimeState>,
                    id: u64,
                }
                impl Drop for WaiterGuard {
                    fn drop(&mut self) {
                        let mut waiters = self.state.event_waiters.borrow_mut();
                        if let Some(pos) = waiters.iter().position(|w| w.id == self.id) {
                            waiters.remove(pos);
                            if let Some(dirty_tx) = &self.state.events_dirty_tx {
                                let _ = dirty_tx.send(());
                            }
                        }
                    }
                }
                let _guard = WaiterGuard {
                    state: st.clone(),
                    id: waiter_id,
                };

                let deadline = timeout.map(|d| tokio::time::Instant::now() + d);
                let task = st.exec_ctx.current_task();

                loop {
                    let next_ev = tokio::select! {
                        maybe_ev = rx.recv() => match maybe_ev {
                            Some(ev) => Some(ev),
                            None => {
                                return make_lua_error(
                                    &lua,
                                    "unavailable",
                                    "event channel closed while waiting",
                                );
                            }
                        },
                        _ = async {
                            match deadline {
                                Some(dl) => tokio::time::sleep_until(dl).await,
                                None => std::future::pending::<()>().await,
                            }
                        } => None,
                        _ = async {
                            match &task {
                                Some(t) => t.cancel_notify.notified().await,
                                None => std::future::pending::<()>().await,
                            }
                        } => {
                            let reason = task
                                .as_ref()
                                .and_then(|t| t.cancel_reason())
                                .unwrap_or_else(|| "cancelled".to_owned());
                            return Err(mlua::Error::RuntimeError(format!(
                                "{CANCELLED_ERROR_PREFIX}{reason}"
                            )));
                        }
                    };

                    let Some(ev) = next_ev else {
                        return make_lua_error(
                            &lua,
                            "timeout",
                            format!("omg.wait timed out waiting for topic `{topic}`"),
                        );
                    };

                    if let Some(ref want_pane) = pane_id_filter {
                        if ev.data.get("pane_id").and_then(|v| v.as_str()) != Some(want_pane.as_str())
                        {
                            continue;
                        }
                    }
                    if let Some(ref want_tab) = tab_id_filter {
                        if ev.data.get("tab_id").and_then(|v| v.as_str()) != Some(want_tab.as_str())
                        {
                            continue;
                        }
                    }

                    let ev_tbl = crate::runtime::build_event_table(&lua, &ev)?;
                    if let Some(ref pred) = predicate_fn {
                        let matched: Value = pred.call(ev_tbl.clone())?;
                        let is_truthy = !matches!(matched, Value::Nil | Value::Boolean(false));
                        if !is_truthy {
                            continue;
                        }
                    }

                    return Ok(MultiValue::from_vec(vec![Value::Table(ev_tbl)]));
                }
            }
        },
    )?;
    omg.set("wait", wait_fn)?;

    Ok(())
}

fn register_ui_api(lua: &Lua, omg: &Table, state: Rc<RuntimeState>) -> mlua::Result<()> {
    let ui = lua.create_table()?;

    for (lua_name, rpc_method) in [("pick", "ui.pick"), ("input", "ui.input")] {
        let st = state.clone();
        let method_owned = rpc_method.to_owned();
        let func = lua.create_async_function(move |lua, opts: Value| {
            let st = st.clone();
            let method_name = method_owned.clone();
            async move {
                // In check mode, just validate that opts is a table
                if st.mode == RuntimeMode::Check {
                    if !matches!(opts, Value::Table(_)) {
                        let loc = caller_location(&lua);
                        let msg = format!("omg.ui.{lua_name} expects a table argument");
                        st.record_diagnostic(loc, msg.clone());
                        return make_lua_error(&lua, "invalid_params", msg);
                    }
                    let res = lua.create_table()?;
                    res.set("status", "unsupported")?;
                    return Ok(MultiValue::from_vec(vec![Value::Table(res)]));
                }

                // Only valid during action execution in `serve` mode; otherwise return {status="unsupported"}.
                let current_task = st.exec_ctx.current_task();
                let allowed = st.mode == RuntimeMode::Serve
                    && current_task
                        .as_ref()
                        .is_some_and(|t| t.kind == TaskKind::Action);
                if !allowed {
                    let res = lua.create_table()?;
                    res.set("status", "unsupported")?;
                    return Ok(MultiValue::from_vec(vec![Value::Table(res)]));
                }

                let Value::Table(_) = opts else {
                    return make_lua_error(
                        &lua,
                        "invalid_params",
                        format!("omg.ui.{lua_name} expects a table argument"),
                    );
                };

                let Some(peer) = &st.peer else {
                    let res = lua.create_table()?;
                    res.set("status", "unsupported")?;
                    return Ok(MultiValue::from_vec(vec![Value::Table(res)]));
                };

                let params: JsonValue = lua.from_value(opts)?;
                let task = current_task.unwrap();

                struct InFlightUiGuard {
                    task: Rc<TaskHandle>,
                    peer: RpcPeer,
                    req_id: Option<control_protocol::RpcId>,
                }

                impl Drop for InFlightUiGuard {
                    fn drop(&mut self) {
                        if let Some(id) = self.req_id.take() {
                            if self.task.take_in_flight_rpc().is_some() {
                                self.peer.cancel_outbound(id);
                            }
                        }
                        self.task.set_budget_paused(false);
                    }
                }

                // Pause action wall-clock budget while waiting for user response.
                task.set_budget_paused(true);
                let (req_id, resp_rx) = match peer.start_call(&method_name, Some(params)) {
                    Ok(pair) => pair,
                    Err(err) => {
                        task.set_budget_paused(false);
                        return rpc_err_to_lua(&lua, &err);
                    }
                };
                task.set_in_flight_rpc(Some(req_id.clone()));
                let mut guard = InFlightUiGuard {
                    task: task.clone(),
                    peer: peer.clone(),
                    req_id: Some(req_id),
                };

                let outcome = tokio::select! {
                    res = resp_rx => {
                        guard.req_id = None;
                        task.take_in_flight_rpc();
                        task.set_budget_paused(false);
                        match res {
                            Ok(Ok(val)) => Ok(val),
                            Ok(Err(rpc_err)) => Err(rpc_err),
                            Err(_) => Err(RpcError::new(
                                control_protocol::error_code::UNAVAILABLE,
                                "control connection closed",
                            )),
                        }
                    }
                    _ = task.cancel_notify.notified() => {
                        drop(guard);
                        let reason = task
                            .cancel_reason()
                            .unwrap_or_else(|| "cancelled".to_owned());
                        return Err(mlua::Error::RuntimeError(format!(
                            "{CANCELLED_ERROR_PREFIX}{reason}"
                        )));
                    }
                };

                match outcome {
                    Ok(val) => Ok(MultiValue::from_vec(vec![lua.to_value(&val)?])),
                    Err(err) => rpc_err_to_lua(&lua, &err),
                }
            }
        })?;
        ui.set(lua_name, func)?;
    }

    // omg.ui.notify{title, body?, ...}
    let st_notify = state;
    let notify_fn = lua.create_async_function(move |lua, opts: Value| {
        let st = st_notify.clone();
        async move {
            if st.mode == RuntimeMode::Check {
                if !matches!(opts, Value::Table(_)) {
                    let loc = caller_location(&lua);
                    let msg = "omg.ui.notify expects a table argument".to_owned();
                    st.record_diagnostic(loc, msg.clone());
                    return make_lua_error(&lua, "invalid_params", msg);
                }
                return Ok(MultiValue::from_vec(vec![Value::Boolean(true)]));
            }
            if st.phase.get() == LoadPhase::Loading {
                return make_lua_error(
                    &lua,
                    "invalid_context",
                    "omg.ui.notify is not available during init.lua load",
                );
            }
            let Value::Table(_) = opts else {
                return make_lua_error(
                    &lua,
                    "invalid_params",
                    "omg.ui.notify expects a table argument",
                );
            };
            let Some(peer) = &st.peer else {
                return make_lua_error(
                    &lua,
                    "offline",
                    "omg.ui.notify requires an active host connection",
                );
            };
            let params: JsonValue = lua.from_value(opts)?;
            match peer.call("ui.notify", Some(params)).await {
                Ok(val) => Ok(MultiValue::from_vec(vec![lua.to_value(&val)?])),
                Err(err) => rpc_err_to_lua(&lua, &err),
            }
        }
    })?;
    ui.set("notify", notify_fn)?;

    omg.set("ui", ui)?;
    Ok(())
}

struct LuaExecHandle {
    pid: u32,
    pgid: i32,
    proc: Rc<RefCell<Option<SpawnedProcess>>>,
    task: Option<Rc<TaskHandle>>,
}

impl UserData for LuaExecHandle {
    fn add_methods<M: UserDataMethods<Self>>(methods: &mut M) {
        methods.add_method("pid", |_, this, ()| Ok(this.pid));
        methods.add_method("kill", |_, this, ()| {
            if let Some(proc) = this.proc.borrow().as_ref() {
                proc.kill_group_now();
            } else {
                send_signal_to_group(this.pgid, libc::SIGTERM);
            }
            Ok(true)
        });
        methods.add_async_method("wait", |lua, this, ()| {
            let proc_cell = this.proc.clone();
            let pgid = this.pgid;
            let task = this.task.clone();
            async move {
                let Some(proc) = proc_cell.borrow_mut().take() else {
                    return make_lua_error(&lua, "already_waited", "process handle already waited");
                };
                let cancel_rx = task.as_ref().map(|t| spawn_cancel_bridge(t.clone()));
                let res = proc.wait_with_cancel(cancel_rx).await;
                if let Some(t) = &task {
                    t.unregister_child_pgid(pgid);
                }
                match res {
                    Ok(out) => Ok(MultiValue::from_vec(vec![exec_output_to_lua(&lua, out)?])),
                    Err(err) => make_lua_error(&lua, "exec_failed", err),
                }
            }
        });
    }
}

fn spawn_cancel_bridge(task: Rc<TaskHandle>) -> oneshot::Receiver<()> {
    let (tx, rx) = oneshot::channel();
    tokio::task::spawn_local(async move {
        if task.is_cancelled() {
            let _ = tx.send(());
            return;
        }
        task.cancel_notify.notified().await;
        if task.is_cancelled() {
            let _ = tx.send(());
        }
    });
    rx
}

fn parse_exec_args(
    argv_val: Value,
    opts_val: Option<Value>,
) -> Result<(Vec<String>, ExecOptions), String> {
    let Value::Table(argv_tbl) = argv_val else {
        return Err("omg.exec expects `argv` to be an array of strings".to_owned());
    };
    let mut argv = Vec::new();
    for item in argv_tbl.sequence_values::<Value>() {
        match item.map_err(|e| e.to_string())? {
            Value::String(s) => argv.push(s.to_str().map_err(|e| e.to_string())?.to_owned()),
            _ => return Err("omg.exec `argv` elements must all be strings".to_owned()),
        }
    }
    if argv.is_empty() || argv[0].is_empty() {
        return Err("omg.exec requires a non-empty `argv` array".to_owned());
    }

    let mut opts = ExecOptions::default();
    if let Some(Value::Table(tbl)) = opts_val {
        if let Value::String(cwd) = tbl.get::<Value>("cwd").map_err(|e| e.to_string())? {
            opts.cwd = Some(cwd.to_str().map_err(|e| e.to_string())?.to_owned());
        }
        if let Value::String(stdin) = tbl.get::<Value>("stdin").map_err(|e| e.to_string())? {
            opts.stdin = Some(stdin.to_str().map_err(|e| e.to_string())?.to_owned());
        }
        if let Value::Table(env_tbl) = tbl.get::<Value>("env").map_err(|e| e.to_string())? {
            for pair in env_tbl.pairs::<String, String>() {
                let (k, v) = pair.map_err(|e| e.to_string())?;
                opts.env.insert(k, v);
            }
        }
        match tbl.get::<Value>("timeout").map_err(|e| e.to_string())? {
            Value::Nil => opts.timeout = DEFAULT_EXEC_TIMEOUT,
            Value::Number(secs) if secs > 0.0 => {
                opts.timeout = Duration::from_secs_f64(secs);
            }
            Value::Integer(secs) if secs > 0 => {
                opts.timeout = Duration::from_secs(secs as u64);
            }
            _ => return Err("omg.exec `timeout` must be a positive number of seconds".to_owned()),
        }
        match tbl
            .get::<Value>("max_output_bytes")
            .map_err(|e| e.to_string())?
        {
            Value::Nil => opts.max_output_bytes = DEFAULT_MAX_OUTPUT_BYTES,
            Value::Integer(n) if n > 0 => {
                opts.max_output_bytes = (n as usize).min(HARD_MAX_OUTPUT_BYTES);
            }
            Value::Number(n) if n > 0.0 => {
                opts.max_output_bytes = (n as usize).min(HARD_MAX_OUTPUT_BYTES);
            }
            _ => return Err("omg.exec `max_output_bytes` must be a positive number".to_owned()),
        }
        if let Value::Boolean(detach) = tbl.get::<Value>("detach").map_err(|e| e.to_string())? {
            opts.detach = detach;
        }
    } else if let Some(other) = opts_val {
        if !matches!(other, Value::Nil) {
            return Err("omg.exec `opts` must be a table".to_owned());
        }
    }

    Ok((argv, opts))
}

fn exec_output_to_lua(lua: &Lua, out: crate::exec::ExecOutput) -> mlua::Result<Value> {
    let tbl = lua.create_table()?;
    tbl.set("ok", out.ok)?;
    tbl.set("code", out.code)?;
    if let Some(sig) = out.signal {
        tbl.set("signal", sig)?;
    }
    tbl.set("stdout", out.stdout)?;
    tbl.set("stderr", out.stderr)?;
    tbl.set("truncated", out.truncated)?;
    if out.timed_out {
        tbl.set("timed_out", true)?;
    }
    Ok(Value::Table(tbl))
}

fn register_exec_api(lua: &Lua, omg: &Table, state: Rc<RuntimeState>) -> mlua::Result<()> {
    let exec_tbl = lua.create_table()?;

    let st_start = state.clone();
    let start_fn = lua.create_function(move |lua, (argv, opts): (Value, Option<Value>)| {
        if !st_start.has_capability(capability::PROCESS_EXEC) {
            return make_lua_error(
                lua,
                "capability_denied",
                "omg.exec.start requires the `process.exec` capability",
            );
        }
        let (argv, opts) = match parse_exec_args(argv, opts) {
            Ok(v) => v,
            Err(msg) => {
                if st_start.mode == RuntimeMode::Check {
                    st_start.record_diagnostic(caller_location(lua), msg.clone());
                }
                return make_lua_error(lua, "invalid_params", msg);
            }
        };
        if st_start.mode == RuntimeMode::Check {
            return make_lua_error(lua, "offline", "omg.exec.start is disabled during `check`");
        }
        let detach = opts.detach;
        let proc = match SpawnedProcess::spawn(&argv, opts) {
            Ok(p) => p,
            Err(err) => return make_lua_error(lua, "exec_failed", err),
        };
        let pid = proc.pid;
        let pgid = proc.pgid;
        let task = st_start.exec_ctx.current_task();
        if !detach {
            if let Some(t) = &task {
                t.register_child_pgid(pgid);
            }
        }
        let handle = LuaExecHandle {
            pid,
            pgid,
            proc: Rc::new(RefCell::new(Some(proc))),
            task: if detach { None } else { task },
        };
        Ok(MultiValue::from_vec(vec![Value::UserData(
            lua.create_userdata(handle)?,
        )]))
    })?;
    exec_tbl.set("start", start_fn)?;

    // Make `omg.exec` callable via metatable `__call`
    let st_call = state;
    let call_fn = lua.create_async_function(
        move |lua, (_self, argv, opts): (Value, Value, Option<Value>)| {
            let st = st_call.clone();
            async move {
                if !st.has_capability(capability::PROCESS_EXEC) {
                    return make_lua_error(
                        &lua,
                        "capability_denied",
                        "omg.exec requires the `process.exec` capability",
                    );
                }
                let (argv, opts) = match parse_exec_args(argv, opts) {
                    Ok(v) => v,
                    Err(msg) => {
                        if st.mode == RuntimeMode::Check {
                            st.record_diagnostic(caller_location(&lua), msg.clone());
                        }
                        return make_lua_error(&lua, "invalid_params", msg);
                    }
                };
                if st.mode == RuntimeMode::Check {
                    let tbl = lua.create_table()?;
                    tbl.set("ok", true)?;
                    tbl.set("code", 0)?;
                    tbl.set("stdout", "")?;
                    tbl.set("stderr", "")?;
                    tbl.set("truncated", false)?;
                    return Ok(MultiValue::from_vec(vec![Value::Table(tbl)]));
                }
                let detach = opts.detach;
                let proc = match SpawnedProcess::spawn(&argv, opts) {
                    Ok(p) => p,
                    Err(err) => return make_lua_error(&lua, "exec_failed", err),
                };
                let pgid = proc.pgid;
                let task = st.exec_ctx.current_task();
                if !detach {
                    if let Some(t) = &task {
                        t.register_child_pgid(pgid);
                    }
                }
                let cancel_rx = task.as_ref().map(|t| spawn_cancel_bridge(t.clone()));
                let res = proc.wait_with_cancel(cancel_rx).await;
                if !detach {
                    if let Some(t) = &task {
                        t.unregister_child_pgid(pgid);
                    }
                }
                match res {
                    Ok(out) => Ok(MultiValue::from_vec(vec![exec_output_to_lua(&lua, out)?])),
                    Err(err) => {
                        if let Some(t) = &task {
                            if t.is_cancelled() {
                                let reason =
                                    t.cancel_reason().unwrap_or_else(|| "cancelled".to_owned());
                                return Err(mlua::Error::RuntimeError(format!(
                                    "{CANCELLED_ERROR_PREFIX}{reason}"
                                )));
                            }
                        }
                        make_lua_error(&lua, "exec_failed", err)
                    }
                }
            }
        },
    )?;
    let mt = lua.create_table()?;
    mt.set("__call", call_fn)?;
    exec_tbl.set_metatable(Some(mt));

    omg.set("exec", exec_tbl)?;
    Ok(())
}

fn register_timers_api(lua: &Lua, omg: &Table, state: Rc<RuntimeState>) -> mlua::Result<()> {
    // omg.after(ms, fn)
    let st_after = state.clone();
    let after_fn = lua.create_function(move |lua, (ms, func): (u64, Function)| {
        let id = st_after.next_timer_id.get();
        st_after.next_timer_id.set(id + 1);
        if st_after.mode == RuntimeMode::Check {
            return Ok(id);
        }
        let fn_key = lua.create_registry_value(func)?;
        let (cancel_tx, cancel_rx) = oneshot::channel();
        st_after.timers.borrow_mut().insert(id, cancel_tx);
        st_after.inc_active_tasks();

        let lua_clone = lua.clone();
        let st_task = st_after.clone();
        tokio::task::spawn_local(async move {
            let fired = tokio::select! {
                _ = tokio::time::sleep(Duration::from_millis(ms)) => true,
                _ = cancel_rx => false,
            };
            st_task.timers.borrow_mut().remove(&id);
            if fired {
                let task = st_task.exec_ctx.new_task(TaskKind::Timer);
                if let Err(err) = run_lua_func_async(
                    &lua_clone,
                    &st_task.exec_ctx,
                    &task,
                    &fn_key,
                    MultiValue::new(),
                )
                .await
                {
                    eprintln!(
                        "[omg-lua:{}][error] timer {id} failed: {err}",
                        st_task.instance
                    );
                }
                task.mark_finished();
            }
            let _ = lua_clone.remove_registry_value(fn_key);
            st_task.dec_active_tasks();
        });
        Ok(id)
    })?;
    omg.set("after", after_fn)?;

    // omg.every(ms, fn)
    let st_every = state.clone();
    let every_fn = lua.create_function(move |lua, (ms, func): (u64, Function)| {
        let id = st_every.next_timer_id.get();
        st_every.next_timer_id.set(id + 1);
        if st_every.mode == RuntimeMode::Check {
            return Ok(id);
        }
        let interval_ms = ms.max(1);
        let fn_key = lua.create_registry_value(func)?;
        let (cancel_tx, mut cancel_rx) = oneshot::channel();
        st_every.timers.borrow_mut().insert(id, cancel_tx);
        st_every.inc_active_tasks();

        let lua_clone = lua.clone();
        let st_task = st_every.clone();
        tokio::task::spawn_local(async move {
            loop {
                let keep_going = tokio::select! {
                    _ = tokio::time::sleep(Duration::from_millis(interval_ms)) => true,
                    _ = &mut cancel_rx => false,
                };
                if !keep_going {
                    break;
                }
                let task = st_task.exec_ctx.new_task(TaskKind::Timer);
                if let Err(err) = run_lua_func_async(
                    &lua_clone,
                    &st_task.exec_ctx,
                    &task,
                    &fn_key,
                    MultiValue::new(),
                )
                .await
                {
                    eprintln!(
                        "[omg-lua:{}][error] repeating timer {id} failed: {err}",
                        st_task.instance
                    );
                }
                task.mark_finished();
            }
            st_task.timers.borrow_mut().remove(&id);
            let _ = lua_clone.remove_registry_value(fn_key);
            st_task.dec_active_tasks();
        });
        Ok(id)
    })?;
    omg.set("every", every_fn)?;

    // omg.stop(id)
    let st_stop = state.clone();
    let stop_fn = lua.create_function(move |_, id: u64| {
        if let Some(cancel_tx) = st_stop.timers.borrow_mut().remove(&id) {
            let _ = cancel_tx.send(());
            return Ok(true);
        }
        Ok(false)
    })?;
    omg.set("stop", stop_fn)?;

    // omg.sleep(ms)
    let st_sleep = state;
    let sleep_fn = lua.create_async_function(move |_, ms: u64| {
        let st = st_sleep.clone();
        async move {
            if st.mode == RuntimeMode::Check {
                return Ok(true);
            }
            let task = st.exec_ctx.current_task();
            match task {
                Some(t) => {
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_millis(ms)) => Ok(true),
                        _ = t.cancel_notify.notified() => {
                            let reason = t.cancel_reason().unwrap_or_else(|| "cancelled".to_owned());
                            Err(mlua::Error::RuntimeError(format!("{CANCELLED_ERROR_PREFIX}{reason}")))
                        }
                    }
                }
                None => {
                    tokio::time::sleep(Duration::from_millis(ms)).await;
                    Ok(true)
                }
            }
        }
    })?;
    omg.set("sleep", sleep_fn)?;

    Ok(())
}

fn register_json_api(lua: &Lua, omg: &Table) -> mlua::Result<()> {
    let json_tbl = lua.create_table()?;

    let encode_fn = lua.create_function(|lua, val: Value| {
        let json_val: JsonValue = match lua.from_value(val) {
            Ok(v) => v,
            Err(err) => return make_lua_error(lua, "json_encode_error", err.to_string()),
        };
        match serde_json::to_string(&json_val) {
            Ok(s) => Ok(MultiValue::from_vec(vec![Value::String(
                lua.create_string(&s)?,
            )])),
            Err(err) => make_lua_error(lua, "json_encode_error", err.to_string()),
        }
    })?;

    let decode_fn = lua.create_function(|lua, raw: String| {
        let json_val: JsonValue = match serde_json::from_str(&raw) {
            Ok(v) => v,
            Err(err) => return make_lua_error(lua, "json_decode_error", err.to_string()),
        };
        match lua.to_value(&json_val) {
            Ok(v) => Ok(MultiValue::from_vec(vec![v])),
            Err(err) => make_lua_error(lua, "json_decode_error", err.to_string()),
        }
    })?;

    json_tbl.set("encode", encode_fn)?;
    json_tbl.set("decode", decode_fn)?;
    omg.set("json", json_tbl)?;
    Ok(())
}

fn register_log_api(lua: &Lua, omg: &Table, state: Rc<RuntimeState>) -> mlua::Result<()> {
    let log_tbl = lua.create_table()?;
    for level in ["debug", "info", "warn", "error"] {
        let instance = state.instance.clone();
        let lvl = level.to_owned();
        let func = lua.create_function(move |_, args: MultiValue| {
            let parts: Vec<String> = args
                .into_iter()
                .map(|v| match v {
                    Value::String(s) => s.to_string_lossy(),
                    other => format!("{other:?}"),
                })
                .collect();
            eprintln!("[omg-lua:{instance}][{lvl}] {}", parts.join(" "));
            Ok(())
        })?;
        log_tbl.set(level, func)?;
    }
    omg.set("log", log_tbl)?;
    Ok(())
}

fn register_state_api(lua: &Lua, omg: &Table, state: Rc<RuntimeState>) -> mlua::Result<()> {
    let state_tbl = lua.create_table()?;

    let st_get = state.clone();
    state_tbl.set(
        "get",
        lua.create_function(move |lua, key: String| {
            let store = st_get.state_store.borrow();
            match store.get(&key) {
                Some(v) => lua.to_value(v),
                None => Ok(Value::Nil),
            }
        })?,
    )?;

    let st_set = state.clone();
    state_tbl.set(
        "set",
        lua.create_function(move |lua, (key, val): (String, Value)| {
            let json_val: JsonValue = match lua.from_value(val) {
                Ok(v) => v,
                Err(err) => return make_lua_error(lua, "invalid_params", err.to_string()),
            };
            match st_set.state_store.borrow_mut().set(key, json_val) {
                Ok(()) => Ok(MultiValue::from_vec(vec![Value::Boolean(true)])),
                Err(err) => make_lua_error(lua, "state_error", err),
            }
        })?,
    )?;

    let st_del = state.clone();
    state_tbl.set(
        "delete",
        lua.create_function(move |lua, key: String| {
            match st_del.state_store.borrow_mut().delete(&key) {
                Ok(existed) => Ok(MultiValue::from_vec(vec![Value::Boolean(existed)])),
                Err(err) => make_lua_error(lua, "state_error", err),
            }
        })?,
    )?;

    let st_keys = state;
    state_tbl.set(
        "keys",
        lua.create_function(move |lua, ()| {
            let keys = st_keys.state_store.borrow().keys();
            let tbl = lua.create_table()?;
            for (idx, k) in keys.into_iter().enumerate() {
                tbl.set(idx + 1, k)?;
            }
            Ok(tbl)
        })?,
    )?;

    omg.set("state", state_tbl)?;
    Ok(())
}

fn register_call_and_settings_api(
    lua: &Lua,
    omg: &Table,
    state: Rc<RuntimeState>,
) -> mlua::Result<()> {
    let st_call = state.clone();
    let call_fn =
        lua.create_async_function(move |lua, (method_name, params): (String, Option<Value>)| {
            let st = st_call.clone();
            async move {
                if st.mode == RuntimeMode::Check {
                    return make_lua_error(
                        &lua,
                        "offline",
                        "omg.call is unavailable in `check` mode",
                    );
                }
                let Some(peer) = &st.peer else {
                    return make_lua_error(
                        &lua,
                        "offline",
                        "omg.call requires an active host connection",
                    );
                };
                let json_params = match params {
                    None | Some(Value::Nil) => None,
                    Some(v) => match lua.from_value::<JsonValue>(v) {
                        Ok(obj @ JsonValue::Object(_)) => Some(obj),
                        Ok(_) => {
                            return make_lua_error(
                                &lua,
                                "invalid_params",
                                "omg.call `params` must be a table/object",
                            );
                        }
                        Err(err) => return make_lua_error(&lua, "invalid_params", err.to_string()),
                    },
                };
                match peer.call(&method_name, json_params).await {
                    Ok(val) => Ok(MultiValue::from_vec(vec![lua.to_value(&val)?])),
                    Err(err) => rpc_err_to_lua(&lua, &err),
                }
            }
        })?;
    omg.set("call", call_fn)?;

    // omg.settings.get(key)
    let settings_tbl = lua.create_table()?;
    let st_settings = state;
    let get_fn = lua.create_async_function(move |lua, key: String| {
        let st = st_settings.clone();
        async move {
            if st.mode == RuntimeMode::Check {
                return Ok(MultiValue::from_vec(vec![Value::Nil]));
            }
            let Some(peer) = &st.peer else {
                return make_lua_error(
                    &lua,
                    "offline",
                    "omg.settings.get requires an active host connection",
                );
            };
            match peer.call("settings.get", Some(json!({ "key": key }))).await {
                Ok(val) => Ok(MultiValue::from_vec(vec![lua.to_value(&val)?])),
                Err(err) => rpc_err_to_lua(&lua, &err),
            }
        }
    })?;
    settings_tbl.set("get", get_fn)?;
    omg.set("settings", settings_tbl)?;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sandbox::{configure_sandbox, run_lua_func_async};

    #[tokio::test]
    async fn plugin_exec_gated_by_process_exec_capability() {
        let local = tokio::task::LocalSet::new();
        local
            .run_until(async {
                // 1. Without process.exec grant -> both omg.exec and omg.exec.start return capability_denied
                let lua = Lua::new();
                let ctx = ExecContext::new();
                configure_sandbox(&lua, InstanceKind::Plugin, None, None, ctx.clone()).unwrap();
                let state = RuntimeState::new(
                    RuntimeMode::Serve,
                    "plugin:com.example.demo".to_owned(),
                    None,
                    ctx.clone(),
                    StateStore::in_memory(),
                    None,
                );
                state.set_granted_capabilities(vec![
                    capability::EVENTS.to_owned(),
                    capability::ACTIONS.to_owned(),
                ]);
                register_omg_api(&lua, state.clone()).unwrap();

                let f_denied: Function = lua
                    .load(
                        r#"
                        return function()
                          local r1, e1 = omg.exec({ "/bin/echo", "nope" })
                          assert(r1 == nil and e1 ~= nil and e1.code == "capability_denied", tostring(e1))
                          local r2, e2 = omg.exec.start({ "/bin/echo", "nope" })
                          assert(r2 == nil and e2 ~= nil and e2.code == "capability_denied", tostring(e2))
                          return true
                        end
                        "#,
                    )
                    .eval()
                    .unwrap();
                let k1 = lua.create_registry_value(f_denied).unwrap();
                let t1 = ctx.new_task(TaskKind::Action);
                let v1 = run_lua_func_async(&lua, &ctx, &t1, &k1, MultiValue::new())
                    .await
                    .unwrap();
                assert_eq!(v1.as_boolean(), Some(true));

                // 2. With process.exec grant -> both omg.exec and omg.exec.start succeed
                state.set_granted_capabilities(vec![
                    capability::ACTIONS.to_owned(),
                    capability::PROCESS_EXEC.to_owned(),
                ]);
                let f_allowed: Function = lua
                    .load(
                        r#"
                        return function()
                          local r1, e1 = omg.exec({ "/bin/echo", "allowed" })
                          assert(r1 ~= nil and e1 == nil and r1.ok == true)
                          assert(r1.stdout:gsub("%s+$", "") == "allowed")
                          local h, e2 = omg.exec.start({ "/bin/echo", "started" })
                          assert(h ~= nil and e2 == nil)
                          local r2 = h:wait()
                          assert(r2 ~= nil and r2.ok == true and r2.stdout:gsub("%s+$", "") == "started")
                          return true
                        end
                        "#,
                    )
                    .eval()
                    .unwrap();
                let k2 = lua.create_registry_value(f_allowed).unwrap();
                let t2 = ctx.new_task(TaskKind::Action);
                let v2 = run_lua_func_async(&lua, &ctx, &t2, &k2, MultiValue::new())
                    .await
                    .unwrap();
                assert_eq!(v2.as_boolean(), Some(true));
            })
            .await;
    }

    #[test]
    fn plugin_action_auto_prefixed_and_not_double_prefixed() {
        let lua = Lua::new();
        let ctx = ExecContext::new();
        configure_sandbox(&lua, InstanceKind::Plugin, None, None, ctx.clone()).unwrap();
        let state = RuntimeState::new(
            RuntimeMode::Serve,
            "plugin:com.example.ports".to_owned(),
            None,
            ctx,
            StateStore::in_memory(),
            None,
        );
        register_omg_api(&lua, state.clone()).unwrap();

        lua.load(
            r#"
            local ok1 = omg.action{ name = "show", title = "Show Ports", run = function() end }
            assert(ok1 == true)
            local ok2 = omg.action{ name = "com.example.ports.refresh", title = "Refresh", run = function() end }
            assert(ok2 == true)
            local ok3, err3 = omg.action{ name = "", title = "Empty", run = function() end }
            assert(ok3 == nil and err3.code == "invalid_params")
            "#,
        )
        .exec()
        .unwrap();

        let order = state.action_order.borrow().clone();
        assert_eq!(
            order,
            vec!["com.example.ports.show", "com.example.ports.refresh"]
        );
    }
}
