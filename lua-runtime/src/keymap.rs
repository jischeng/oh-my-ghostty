use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::rc::Rc;
use std::str::FromStr;

use control_protocol::{
    is_valid_mode_name, method, KeyBindingEntry, KeyBindingSpec, KeyModeEntry, KeyUnbindEntry,
    KeyWhen, KeymapApplyParams, ModeEnterParams, ModeExitParams,
};
use mlua::{Function, Lua, LuaSerdeExt, MultiValue, RegistryKey, Table, Value};
use serde_json::{json, Value as JsonValue};

use crate::api::{
    caller_location, make_lua_error, rpc_err_to_lua, LoadPhase, RuntimeMode, RuntimeState,
};
use crate::sandbox::InstanceKind;

pub struct RegisteredBinding {
    pub spec: KeyBindingSpec,
    pub entry: KeyBindingEntry,
}

#[derive(Default)]
pub struct KeymapState {
    pub bindings: RefCell<Vec<RegisteredBinding>>,
    pub unbinds: RefCell<Vec<KeyUnbindEntry>>,
    pub modes: RefCell<Vec<KeyModeEntry>>,
    pub callbacks: RefCell<HashMap<String, Rc<RegistryKey>>>,
    next_callback_id: Cell<u64>,
}

impl KeymapState {
    pub fn new() -> Self {
        Self {
            bindings: RefCell::new(Vec::new()),
            unbinds: RefCell::new(Vec::new()),
            modes: RefCell::new(Vec::new()),
            callbacks: RefCell::new(HashMap::new()),
            next_callback_id: Cell::new(1),
        }
    }

    fn alloc_callback_id(&self, prefix: &str) -> String {
        let id = self.next_callback_id.get();
        self.next_callback_id.set(id + 1);
        format!("{prefix}_{id}")
    }

    pub fn get_callback(&self, id: &str) -> Option<Rc<RegistryKey>> {
        self.callbacks.borrow().get(id).cloned()
    }

    pub fn snapshot(&self, generation: u64) -> KeymapApplyParams {
        KeymapApplyParams {
            generation,
            bindings: self
                .bindings
                .borrow()
                .iter()
                .map(|b| b.entry.clone())
                .collect(),
            unbinds: self.unbinds.borrow().clone(),
            modes: self.modes.borrow().clone(),
        }
    }
}

pub fn register_keymap_api(lua: &Lua, omg: &Table, state: Rc<RuntimeState>) -> mlua::Result<()> {
    // omg.bind(key, action[, args[, opts]]) or omg.bind(key, fn[, opts])
    let st_bind = state.clone();
    let bind_fn = lua.create_function(move |lua, args: MultiValue| -> mlua::Result<MultiValue> {
        let loc = caller_location(lua);
        match st_bind.phase.get() {
            LoadPhase::Ready => {
                let msg = "omg.bind can only be called during init.lua load".to_owned();
                st_bind.record_diagnostic(loc, msg.clone());
                return make_lua_error(lua, "invalid_context", msg);
            }
            LoadPhase::RunScript => {
                return Ok(MultiValue::from_vec(vec![Value::Boolean(true)]));
            }
            LoadPhase::Loading | LoadPhase::Check => {}
        }

        if st_bind.instance_kind == InstanceKind::Plugin {
            let msg = "third-party plugins cannot bind keys directly".to_owned();
            st_bind.record_diagnostic(loc, msg.clone());
            return make_lua_error(lua, "capability_denied", msg);
        }

        let mut iter = args.into_iter();
        let raw_key = match iter.next() {
            Some(Value::String(s)) => s.to_str()?.to_owned(),
            _ => {
                let msg = "omg.bind requires a key string as the first argument".to_owned();
                st_bind.record_diagnostic(loc, msg.clone());
                return make_lua_error(lua, "invalid_params", msg);
            }
        };

        let spec = match KeyBindingSpec::parse(&raw_key) {
            Ok(s) => s,
            Err(err) => {
                let msg = format!("omg.bind invalid key `{raw_key}`: {err}");
                st_bind.record_diagnostic(loc, msg.clone());
                return make_lua_error(lua, "invalid_params", msg);
            }
        };
        let canonical = spec.canonical();

        let target = iter.next();
        let arg3 = iter.next();
        let arg4 = iter.next();

        let (action, action_args, callback_id, when, passthrough) = match target {
            Some(Value::String(s)) => {
                let action_name = s.to_str()?.to_owned();
                if action_name.trim().is_empty() {
                    let msg = "omg.bind action name cannot be empty".to_owned();
                    st_bind.record_diagnostic(loc, msg.clone());
                    return make_lua_error(lua, "invalid_params", msg);
                }

                let action_args = match arg3 {
                    None | Some(Value::Nil) => None,
                    Some(v @ Value::Table(_)) => match lua.from_value::<JsonValue>(v) {
                        Ok(j) => Some(j),
                        Err(err) => {
                            let msg = format!("omg.bind invalid `args` table: {err}");
                            st_bind.record_diagnostic(loc, msg.clone());
                            return make_lua_error(lua, "invalid_params", msg);
                        }
                    },
                    Some(_) => {
                        let msg = "omg.bind `args` must be a table or nil".to_owned();
                        st_bind.record_diagnostic(loc, msg.clone());
                        return make_lua_error(lua, "invalid_params", msg);
                    }
                };

                let (when, passthrough) = match parse_bind_opts(arg4) {
                    Ok(v) => v,
                    Err(msg) => {
                        st_bind.record_diagnostic(loc, msg.clone());
                        return make_lua_error(lua, "invalid_params", msg);
                    }
                };

                (Some(action_name), action_args, None, when, passthrough)
            }
            Some(Value::Function(func)) => {
                if spec.mode.is_some() {
                    let msg = format!(
                        "mode binding `{canonical}` cannot bind a Lua function; bind an action name instead"
                    );
                    st_bind.record_diagnostic(loc, msg.clone());
                    return make_lua_error(lua, "invalid_params", msg);
                }
                if !matches!(arg4, None | Some(Value::Nil)) {
                    let msg = "omg.bind(key, fn[, opts]) accepts at most 3 arguments".to_owned();
                    st_bind.record_diagnostic(loc, msg.clone());
                    return make_lua_error(lua, "invalid_params", msg);
                }
                let (when, passthrough) = match parse_bind_opts(arg3) {
                    Ok(v) => v,
                    Err(msg) => {
                        st_bind.record_diagnostic(loc, msg.clone());
                        return make_lua_error(lua, "invalid_params", msg);
                    }
                };

                let cb_id = st_bind.keymap.alloc_callback_id("kb");
                let reg_key = Rc::new(lua.create_registry_value(func)?);
                st_bind
                    .keymap
                    .callbacks
                    .borrow_mut()
                    .insert(cb_id.clone(), reg_key);
                (None, None, Some(cb_id), when, passthrough)
            }
            _ => {
                let msg = "omg.bind requires an action name or function as the second argument"
                    .to_owned();
                st_bind.record_diagnostic(loc, msg.clone());
                return make_lua_error(lua, "invalid_params", msg);
            }
        };

        // Remove any prior unbind for the exact same canonical key.
        st_bind
            .keymap
            .unbinds
            .borrow_mut()
            .retain(|u| u.key != canonical);

        // Detect exact replacement and sequence-vs-single prefix conflicts (later wins + warning).
        let mut removed_callbacks: Vec<String> = Vec::new();
        let mut conflict_warnings: Vec<String> = Vec::new();
        {
            let mut bindings = st_bind.keymap.bindings.borrow_mut();
            bindings.retain(|existing| {
                if existing.spec == spec {
                    if let Some(cb) = &existing.entry.callback_id {
                        removed_callbacks.push(cb.clone());
                    }
                    return false;
                }
                if existing.spec.conflicts_as_prefix_with(&spec) {
                    let old_key = existing.entry.key.clone();
                    let old_src = existing
                        .entry
                        .source
                        .as_deref()
                        .unwrap_or("<unknown>");
                    conflict_warnings.push(format!(
                        "keybinding `{canonical}` conflicts with earlier `{old_key}` ({old_src}); keeping later binding"
                    ));
                    if let Some(cb) = &existing.entry.callback_id {
                        removed_callbacks.push(cb.clone());
                    }
                    return false;
                }
                true
            });

            bindings.push(RegisteredBinding {
                spec,
                entry: KeyBindingEntry {
                    key: canonical,
                    action,
                    args: action_args,
                    callback_id,
                    when,
                    passthrough,
                    source: Some(loc.clone()),
                },
            });
        }

        if !removed_callbacks.is_empty() {
            let mut cbs = st_bind.keymap.callbacks.borrow_mut();
            for cb in removed_callbacks {
                cbs.remove(&cb);
            }
        }
        for warn in conflict_warnings {
            st_bind.record_diagnostic(loc.clone(), warn);
        }

        Ok(MultiValue::from_vec(vec![Value::Boolean(true)]))
    })?;
    omg.set("bind", bind_fn)?;

    // omg.unbind(key)
    let st_unbind = state.clone();
    let unbind_fn = lua.create_function(move |lua, val: Value| -> mlua::Result<MultiValue> {
        let loc = caller_location(lua);
        match st_unbind.phase.get() {
            LoadPhase::Ready => {
                let msg = "omg.unbind can only be called during init.lua load".to_owned();
                st_unbind.record_diagnostic(loc, msg.clone());
                return make_lua_error(lua, "invalid_context", msg);
            }
            LoadPhase::RunScript => {
                return Ok(MultiValue::from_vec(vec![Value::Boolean(true)]));
            }
            LoadPhase::Loading | LoadPhase::Check => {}
        }

        if st_unbind.instance_kind == InstanceKind::Plugin {
            let msg = "third-party plugins cannot unbind keys".to_owned();
            st_unbind.record_diagnostic(loc, msg.clone());
            return make_lua_error(lua, "capability_denied", msg);
        }

        let Value::String(s) = val else {
            let msg = "omg.unbind requires a key string argument".to_owned();
            st_unbind.record_diagnostic(loc, msg.clone());
            return make_lua_error(lua, "invalid_params", msg);
        };
        let raw_key = s.to_str()?.to_owned();
        let spec = match KeyBindingSpec::parse(&raw_key) {
            Ok(s) => s,
            Err(err) => {
                let msg = format!("omg.unbind invalid key `{raw_key}`: {err}");
                st_unbind.record_diagnostic(loc, msg.clone());
                return make_lua_error(lua, "invalid_params", msg);
            }
        };
        let canonical = spec.canonical();

        let mut removed_callbacks = Vec::new();
        st_unbind.keymap.bindings.borrow_mut().retain(|b| {
            if b.spec == spec {
                if let Some(cb) = &b.entry.callback_id {
                    removed_callbacks.push(cb.clone());
                }
                return false;
            }
            true
        });
        if !removed_callbacks.is_empty() {
            let mut cbs = st_unbind.keymap.callbacks.borrow_mut();
            for cb in removed_callbacks {
                cbs.remove(&cb);
            }
        }

        {
            let mut unbinds = st_unbind.keymap.unbinds.borrow_mut();
            unbinds.retain(|u| u.key != canonical);
            unbinds.push(KeyUnbindEntry {
                key: canonical,
                source: Some(loc),
            });
        }

        Ok(MultiValue::from_vec(vec![Value::Boolean(true)]))
    })?;
    omg.set("unbind", unbind_fn)?;

    // omg.mode (callable table + omg.mode.enter / omg.mode.exit)
    let mode_tbl = lua.create_table()?;

    let st_enter = state.clone();
    let enter_fn = lua.create_async_function(move |lua, val: Value| {
        let st = st_enter.clone();
        async move {
            let (name, once) = match val {
                Value::String(s) => (s.to_str()?.to_owned(), false),
                Value::Table(tbl) => {
                    let name = match tbl.get::<Value>("name")? {
                        Value::String(s) => s.to_str()?.to_owned(),
                        _ => {
                            return make_lua_error(
                                &lua,
                                "invalid_params",
                                "omg.mode.enter requires a string `name`",
                            );
                        }
                    };
                    let once = match tbl.get::<Value>("once")? {
                        Value::Nil => false,
                        Value::Boolean(b) => b,
                        _ => {
                            return make_lua_error(
                                &lua,
                                "invalid_params",
                                "omg.mode.enter `once` must be a boolean",
                            );
                        }
                    };
                    (name, once)
                }
                _ => {
                    return make_lua_error(
                        &lua,
                        "invalid_params",
                        "omg.mode.enter expects a table `{name, once?}` or mode name string",
                    );
                }
            };

            if !is_valid_mode_name(&name) {
                return make_lua_error(
                    &lua,
                    "invalid_params",
                    format!("omg.mode.enter invalid mode name `{name}`"),
                );
            }

            if st.mode == RuntimeMode::Check {
                return Ok(MultiValue::from_vec(vec![Value::Boolean(true)]));
            }
            if st.phase.get() == LoadPhase::Loading {
                return make_lua_error(
                    &lua,
                    "invalid_context",
                    "omg.mode.enter cannot be called during init.lua load",
                );
            }
            let Some(peer) = &st.peer else {
                return make_lua_error(
                    &lua,
                    "offline",
                    "omg.mode.enter requires an active host connection",
                );
            };
            let params =
                serde_json::to_value(ModeEnterParams { name, once }).unwrap_or_else(|_| json!({}));
            match peer.call(method::MODE_ENTER, Some(params)).await {
                Ok(res) => Ok(MultiValue::from_vec(vec![lua.to_value(&res)?])),
                Err(err) => rpc_err_to_lua(&lua, &err),
            }
        }
    })?;
    mode_tbl.set("enter", enter_fn)?;

    let st_exit = state.clone();
    let exit_fn = lua.create_async_function(move |lua, val: Option<Value>| {
        let st = st_exit.clone();
        async move {
            let all = match val {
                None | Some(Value::Nil) => false,
                Some(Value::Table(tbl)) => match tbl.get::<Value>("all")? {
                    Value::Nil => false,
                    Value::Boolean(b) => b,
                    _ => {
                        return make_lua_error(
                            &lua,
                            "invalid_params",
                            "omg.mode.exit `all` must be a boolean",
                        );
                    }
                },
                Some(_) => {
                    return make_lua_error(
                        &lua,
                        "invalid_params",
                        "omg.mode.exit expects nil or a table `{all?}`",
                    );
                }
            };

            if st.mode == RuntimeMode::Check {
                return Ok(MultiValue::from_vec(vec![Value::Boolean(true)]));
            }
            if st.phase.get() == LoadPhase::Loading {
                return make_lua_error(
                    &lua,
                    "invalid_context",
                    "omg.mode.exit cannot be called during init.lua load",
                );
            }
            let Some(peer) = &st.peer else {
                return make_lua_error(
                    &lua,
                    "offline",
                    "omg.mode.exit requires an active host connection",
                );
            };
            let params = serde_json::to_value(ModeExitParams { all }).unwrap_or_else(|_| json!({}));
            match peer.call(method::MODE_EXIT, Some(params)).await {
                Ok(res) => Ok(MultiValue::from_vec(vec![lua.to_value(&res)?])),
                Err(err) => rpc_err_to_lua(&lua, &err),
            }
        }
    })?;
    mode_tbl.set("exit", exit_fn)?;

    let st_mode = state.clone();
    let mode_mt = lua.create_table()?;
    mode_mt.set(
        "__call",
        lua.create_function(move |lua, args: MultiValue| -> mlua::Result<MultiValue> {
            let loc = caller_location(lua);
            match st_mode.phase.get() {
                LoadPhase::Ready => {
                    let msg = "omg.mode can only be called during init.lua load".to_owned();
                    st_mode.record_diagnostic(loc, msg.clone());
                    return make_lua_error(lua, "invalid_context", msg);
                }
                LoadPhase::RunScript => {
                    return Ok(MultiValue::from_vec(vec![Value::Boolean(true)]));
                }
                LoadPhase::Loading | LoadPhase::Check => {}
            }

            if st_mode.instance_kind == InstanceKind::Plugin {
                let msg = "third-party plugins cannot declare key modes".to_owned();
                st_mode.record_diagnostic(loc, msg.clone());
                return make_lua_error(lua, "capability_denied", msg);
            }

            // Skip `self` (the `omg.mode` table) from `__call` args.
            let mut iter = args.into_iter();
            let _self_tbl = iter.next();
            let first = iter.next();
            let second = iter.next();

            let (name, opts_tbl): (String, Option<Table>) = match (first, second) {
                (Some(Value::Table(tbl)), None | Some(Value::Nil)) => {
                    let name = match tbl.get::<Value>("name")? {
                        Value::String(s) => s.to_str()?.to_owned(),
                        _ => {
                            let msg = "omg.mode requires a non-empty string `name`".to_owned();
                            st_mode.record_diagnostic(loc, msg.clone());
                            return make_lua_error(lua, "invalid_params", msg);
                        }
                    };
                    (name, Some(tbl))
                }
                (Some(Value::String(s)), None | Some(Value::Nil)) => (s.to_str()?.to_owned(), None),
                (Some(Value::String(s)), Some(Value::Table(tbl))) => {
                    (s.to_str()?.to_owned(), Some(tbl))
                }
                _ => {
                    let msg =
                        "omg.mode expects `{name, exclusive?, on_enter?, on_exit?}` or `(name[, opts])`"
                            .to_owned();
                    st_mode.record_diagnostic(loc, msg.clone());
                    return make_lua_error(lua, "invalid_params", msg);
                }
            };

            if !is_valid_mode_name(&name) {
                let msg = format!(
                    "omg.mode invalid mode name `{name}` (must match ^[a-z][a-z0-9_-]*$)"
                );
                st_mode.record_diagnostic(loc, msg.clone());
                return make_lua_error(lua, "invalid_params", msg);
            }

            let mut exclusive = false;
            let mut on_enter_fn: Option<Function> = None;
            let mut on_exit_fn: Option<Function> = None;

            if let Some(tbl) = opts_tbl {
                match tbl.get::<Value>("exclusive")? {
                    Value::Nil => {}
                    Value::Boolean(b) => exclusive = b,
                    _ => {
                        let msg = "omg.mode `exclusive` must be a boolean".to_owned();
                        st_mode.record_diagnostic(loc, msg.clone());
                        return make_lua_error(lua, "invalid_params", msg);
                    }
                }
                match tbl.get::<Value>("on_enter")? {
                    Value::Nil => {}
                    Value::Function(f) => on_enter_fn = Some(f),
                    _ => {
                        let msg = "omg.mode `on_enter` must be a function".to_owned();
                        st_mode.record_diagnostic(loc, msg.clone());
                        return make_lua_error(lua, "invalid_params", msg);
                    }
                }
                match tbl.get::<Value>("on_exit")? {
                    Value::Nil => {}
                    Value::Function(f) => on_exit_fn = Some(f),
                    _ => {
                        let msg = "omg.mode `on_exit` must be a function".to_owned();
                        st_mode.record_diagnostic(loc, msg.clone());
                        return make_lua_error(lua, "invalid_params", msg);
                    }
                }
            }

            let on_enter_callback_id = if let Some(f) = on_enter_fn {
                let cb_id = st_mode.keymap.alloc_callback_id("mode_enter");
                let reg_key = Rc::new(lua.create_registry_value(f)?);
                st_mode
                    .keymap
                    .callbacks
                    .borrow_mut()
                    .insert(cb_id.clone(), reg_key);
                Some(cb_id)
            } else {
                None
            };

            let on_exit_callback_id = if let Some(f) = on_exit_fn {
                let cb_id = st_mode.keymap.alloc_callback_id("mode_exit");
                let reg_key = Rc::new(lua.create_registry_value(f)?);
                st_mode
                    .keymap
                    .callbacks
                    .borrow_mut()
                    .insert(cb_id.clone(), reg_key);
                Some(cb_id)
            } else {
                None
            };

            let mut old_cbs = Vec::new();
            {
                let mut modes = st_mode.keymap.modes.borrow_mut();
                modes.retain(|m| {
                    if m.name == name {
                        if let Some(cb) = &m.on_enter_callback_id {
                            old_cbs.push(cb.clone());
                        }
                        if let Some(cb) = &m.on_exit_callback_id {
                            old_cbs.push(cb.clone());
                        }
                        return false;
                    }
                    true
                });
                modes.push(KeyModeEntry {
                    name,
                    exclusive,
                    on_enter_callback_id,
                    on_exit_callback_id,
                    source: Some(loc),
                });
            }
            if !old_cbs.is_empty() {
                let mut cbs = st_mode.keymap.callbacks.borrow_mut();
                for cb in old_cbs {
                    cbs.remove(&cb);
                }
            }

            Ok(MultiValue::from_vec(vec![Value::Boolean(true)]))
        })?,
    )?;
    mode_tbl.set_metatable(Some(mode_mt));
    omg.set("mode", mode_tbl)?;

    // omg.bindings()
    let st_bindings = state.clone();
    let bindings_fn = lua.create_function(move |lua, ()| -> mlua::Result<Table> {
        let out = lua.create_table()?;
        for (idx, b) in st_bindings.keymap.bindings.borrow().iter().enumerate() {
            let row = lua.create_table()?;
            row.set("key", b.entry.key.as_str())?;
            if let Some(act) = &b.entry.action {
                row.set("action", act.as_str())?;
            }
            if let Some(args) = &b.entry.args {
                row.set("args", lua.to_value(args)?)?;
            }
            if let Some(cb) = &b.entry.callback_id {
                row.set("callback_id", cb.as_str())?;
            }
            row.set("when", b.entry.when.as_str())?;
            row.set("passthrough", b.entry.passthrough)?;
            if let Some(src) = &b.entry.source {
                row.set("source", src.as_str())?;
            }
            out.set(idx + 1, row)?;
        }
        Ok(out)
    })?;
    omg.set("bindings", bindings_fn)?;

    // omg.modes()
    let st_modes = state;
    let modes_fn = lua.create_function(move |lua, ()| -> mlua::Result<Table> {
        let out = lua.create_table()?;
        for (idx, m) in st_modes.keymap.modes.borrow().iter().enumerate() {
            let row = lua.create_table()?;
            row.set("name", m.name.as_str())?;
            row.set("exclusive", m.exclusive)?;
            if let Some(src) = &m.source {
                row.set("source", src.as_str())?;
            }
            out.set(idx + 1, row)?;
        }
        Ok(out)
    })?;
    omg.set("modes", modes_fn)?;

    Ok(())
}

fn parse_bind_opts(val: Option<Value>) -> Result<(KeyWhen, bool), String> {
    let Some(v) = val else {
        return Ok((KeyWhen::TerminalOrLayer, false));
    };
    let tbl = match v {
        Value::Nil => return Ok((KeyWhen::TerminalOrLayer, false)),
        Value::Table(t) => t,
        _ => return Err("omg.bind `opts` must be a table or nil".to_owned()),
    };

    let when = match tbl
        .get::<Value>("when")
        .map_err(|e| format!("failed to read `opts.when`: {e}"))?
    {
        Value::Nil => KeyWhen::TerminalOrLayer,
        Value::String(s) => {
            let raw = s
                .to_str()
                .map_err(|e| format!("invalid utf-8 in `opts.when`: {e}"))?
                .to_owned();
            KeyWhen::from_str(&raw)?
        }
        _ => return Err("omg.bind `opts.when` must be a string".to_owned()),
    };

    let passthrough = match tbl
        .get::<Value>("passthrough")
        .map_err(|e| format!("failed to read `opts.passthrough`: {e}"))?
    {
        Value::Nil => false,
        Value::Boolean(b) => b,
        _ => return Err("omg.bind `opts.passthrough` must be a boolean".to_owned()),
    };

    Ok((when, passthrough))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::register_omg_api;
    use crate::sandbox::{configure_sandbox, ExecContext};
    use crate::state::StateStore;

    fn make_test_lua(mode: RuntimeMode, instance: &str) -> (Lua, Rc<RuntimeState>) {
        let lua = Lua::new();
        let exec_ctx = ExecContext::new();
        configure_sandbox(
            &lua,
            InstanceKind::from_instance_str(instance),
            None,
            None,
            exec_ctx.clone(),
        )
        .unwrap();
        let state = RuntimeState::new(
            mode,
            instance.to_owned(),
            None,
            exec_ctx,
            StateStore::in_memory(),
            None,
        );
        register_omg_api(&lua, state.clone()).unwrap();
        (lua, state)
    }

    #[test]
    fn bind_unbind_mode_and_queries() {
        let (lua, state) = make_test_lua(RuntimeMode::Check, "user");
        lua.load(
            r#"
            assert(omg.bind("Super+Shift+P", "palette.open"))
            assert(omg.bind("ctrl+b>c", "tab.new", { cwd = "/tmp" }, { when = "terminal", passthrough = true }))
            assert(omg.bind("cmd+k", function(ctx) return ctx end, { when = "any" }))
            assert(omg.mode{ name = "resize", exclusive = true, on_enter = function() end, on_exit = function() end })
            assert(omg.mode("nav", { exclusive = false }))
            assert(omg.bind("resize/left", "pane.resize", { direction = "left", amount = 5 }))
            assert(omg.unbind("cmd+1"))

            local bs = omg.bindings()
            assert(#bs == 4, "expected 4 bindings, got " .. tostring(#bs))
            assert(bs[1].key == "cmd+shift+p")
            assert(bs[1].when == "terminal_or_layer")
            assert(bs[2].key == "ctrl+b>c")
            assert(bs[2].when == "terminal")
            assert(bs[2].passthrough == true)
            assert(bs[3].key == "cmd+k")
            assert(bs[3].callback_id ~= nil)
            assert(bs[4].key == "resize/left")

            local ms = omg.modes()
            assert(#ms == 2)
            assert(ms[1].name == "resize" and ms[1].exclusive == true)
            assert(ms[2].name == "nav" and ms[2].exclusive == false)
            "#,
        )
        .set_name("@init.lua")
        .exec()
        .unwrap();

        assert!(state.diagnostics.borrow().is_empty());
        let snap = state.keymap.snapshot(3);
        assert_eq!(snap.generation, 3);
        assert_eq!(snap.bindings.len(), 4);
        assert_eq!(snap.unbinds.len(), 1);
        assert_eq!(snap.unbinds[0].key, "cmd+1");
        assert_eq!(snap.modes.len(), 2);
        assert!(snap.modes[0].on_enter_callback_id.is_some());
        assert!(snap.modes[0].on_exit_callback_id.is_some());
    }

    #[test]
    fn mode_binding_rejects_fn_and_prefix_conflict_keeps_later_with_warning() {
        let (lua, state) = make_test_lua(RuntimeMode::Check, "user");
        lua.load(
            r#"
            -- Mode binding with fn must be rejected with warning and continue
            local ok1, err1 = omg.bind("resize/left", function() end)
            assert(not ok1 and err1 ~= nil)

            -- Invalid key warns and continues
            local ok2, err2 = omg.bind("hyper+x", "tab.new")
            assert(not ok2 and err2 ~= nil)

            -- Invalid when warns and continues
            local ok3, err3 = omg.bind("cmd+j", "tab.new", nil, { when = "bogus" })
            assert(not ok3 and err3 ~= nil)

            -- Sequence vs single-key conflict: later wins + warning with file:line
            assert(omg.bind("ctrl+b", "pane.zoom"))
            assert(omg.bind("ctrl+b>c", "tab.new"))
            local bs = omg.bindings()
            assert(#bs == 1)
            assert(bs[1].key == "ctrl+b>c")
            assert(bs[1].action == "tab.new")
            "#,
        )
        .set_name("@test_init.lua")
        .exec()
        .unwrap();

        let diags = state.diagnostics.borrow();
        assert_eq!(diags.len(), 4);
        assert!(diags[0].message.contains("cannot bind a Lua function"));
        assert!(diags[1].message.contains("invalid key"));
        assert!(diags[2].message.contains("invalid `when`"));
        assert!(diags[3].message.contains("conflicts with earlier `ctrl+b`"));
        assert!(diags[3].location.starts_with("test_init.lua:"));
    }

    #[test]
    fn plugin_instance_cannot_bind_or_declare_modes() {
        let (lua, state) = make_test_lua(RuntimeMode::Check, "plugin:com.example.ports");
        lua.load(
            r#"
            local ok1, err1 = omg.bind("cmd+k", "tab.new")
            assert(not ok1 and err1.code == "capability_denied")
            local ok2, err2 = omg.unbind("cmd+1")
            assert(not ok2 and err2.code == "capability_denied")
            local ok3, err3 = omg.mode{ name = "resize" }
            assert(not ok3 and err3.code == "capability_denied")
            "#,
        )
        .exec()
        .unwrap();
        assert_eq!(state.diagnostics.borrow().len(), 3);
    }
}
