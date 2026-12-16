use std::rc::Rc;

use control_protocol::{
    method, BlockCallParams, BlockDescribeParams, BlockDockParams, BlockFlavor, BlockFloatParams,
    BlockListParams, BlockMoveParams, LayerOptions,
};
use mlua::{Lua, LuaSerdeExt, MultiValue, Table, Value};
use serde_json::{json, Value as JsonValue};

use crate::api::{
    caller_location, make_lua_error, rpc_err_to_lua, LoadPhase, RuntimeMode, RuntimeState,
};
use crate::layers::{
    parse_layer_bounds, parse_layer_options, parse_optional_bool, parse_optional_string,
};

/// Registers Phase 5 unified Block APIs on `omg`:
/// - `omg.block.list(opts?)`
/// - `omg.block.describe(block_id)`
/// - `omg.block.call(block_id, method, params?)`
/// - `omg.block.move(opts)`
/// - `omg.block.float(opts)`
/// - `omg.block.dock(opts)`
pub fn register_blocks_api(lua: &Lua, omg: &Table, state: Rc<RuntimeState>) -> mlua::Result<()> {
    let block_tbl = lua.create_table()?;

    // omg.block.list(opts?)
    let st_list = state.clone();
    block_tbl.set(
        "list",
        lua.create_async_function(move |lua, val: Option<Value>| {
            let st = st_list.clone();
            async move {
                let params = match val {
                    None | Some(Value::Nil) => BlockListParams::default(),
                    Some(Value::String(s)) => BlockListParams {
                        tab_id: Some(s.to_str()?.to_owned()),
                        ..BlockListParams::default()
                    },
                    Some(Value::Table(tbl)) => {
                        let tab_id = match parse_optional_string(&tbl, "tab_id", "omg.block.list") {
                            Ok(v) => v,
                            Err(msg) => return validation_err(&lua, &st, msg),
                        };
                        let container_kind =
                            match parse_optional_string(&tbl, "container_kind", "omg.block.list") {
                                Ok(v) => v,
                                Err(msg) => return validation_err(&lua, &st, msg),
                            };
                        let layer_id =
                            match parse_optional_string(&tbl, "layer_id", "omg.block.list") {
                                Ok(v) => v,
                                Err(msg) => return validation_err(&lua, &st, msg),
                            };
                        let flavor = match parse_optional_string(&tbl, "flavor", "omg.block.list") {
                            Ok(Some(raw)) => match BlockFlavor::parse(&raw) {
                                Some(f) => Some(f),
                                None => {
                                    return validation_err(
                                        &lua,
                                        &st,
                                        format!(
                                            "omg.block.list unknown `flavor` `{raw}`; expected omg.terminal|omg.editor|omg.viewer|omg.widget"
                                        ),
                                    );
                                }
                            },
                            Ok(None) => None,
                            Err(msg) => return validation_err(&lua, &st, msg),
                        };
                        BlockListParams {
                            tab_id,
                            container_kind,
                            layer_id,
                            flavor,
                        }
                    }
                    Some(_) => {
                        return validation_err(
                            &lua,
                            &st,
                            "omg.block.list expects a table, tab_id string, or nil",
                        );
                    }
                };
                if let Err(msg) = params.validate() {
                    return validation_err(&lua, &st, msg);
                }
                if st.mode == RuntimeMode::Check {
                    let empty = lua.to_value(&json!({ "blocks": [] }))?;
                    return Ok(MultiValue::from_vec(vec![empty]));
                }
                if let Some(err) = check_not_loading(&lua, &st, "omg.block.list") {
                    return err;
                }
                let Some(peer) = &st.peer else {
                    return make_lua_error(
                        &lua,
                        "offline",
                        "omg.block.list requires an active host connection",
                    );
                };
                let payload = serde_json::to_value(&params)
                    .map_err(|e| mlua::Error::RuntimeError(e.to_string()))?;
                match peer.call(method::BLOCK_LIST, Some(payload)).await {
                    Ok(res) => Ok(MultiValue::from_vec(vec![lua.to_value(&res)?])),
                    Err(err) => rpc_err_to_lua(&lua, &err),
                }
            }
        })?,
    )?;

    // omg.block.describe(block_id)
    let st_describe = state.clone();
    block_tbl.set(
        "describe",
        lua.create_async_function(move |lua, val: Value| {
            let st = st_describe.clone();
            async move {
                let params = match val {
                    Value::String(s) => BlockDescribeParams {
                        block_id: s.to_str()?.to_owned(),
                    },
                    Value::Table(tbl) => {
                        let block_id =
                            match parse_optional_string(&tbl, "block_id", "omg.block.describe") {
                                Ok(Some(id)) => id,
                                Ok(None) => {
                                    return validation_err(
                                        &lua,
                                        &st,
                                        "omg.block.describe requires a non-empty `block_id`",
                                    );
                                }
                                Err(msg) => return validation_err(&lua, &st, msg),
                            };
                        BlockDescribeParams { block_id }
                    }
                    _ => {
                        return validation_err(
                            &lua,
                            &st,
                            "omg.block.describe expects a block_id string or table",
                        );
                    }
                };
                if let Err(msg) = params.validate() {
                    return validation_err(&lua, &st, msg);
                }
                if st.mode == RuntimeMode::Check {
                    return Ok(MultiValue::from_vec(vec![Value::Boolean(true)]));
                }
                if let Some(err) = check_not_loading(&lua, &st, "omg.block.describe") {
                    return err;
                }
                let Some(peer) = &st.peer else {
                    return make_lua_error(
                        &lua,
                        "offline",
                        "omg.block.describe requires an active host connection",
                    );
                };
                let payload = serde_json::to_value(&params)
                    .map_err(|e| mlua::Error::RuntimeError(e.to_string()))?;
                match peer.call(method::BLOCK_DESCRIBE, Some(payload)).await {
                    Ok(res) => Ok(MultiValue::from_vec(vec![lua.to_value(&res)?])),
                    Err(err) => rpc_err_to_lua(&lua, &err),
                }
            }
        })?,
    )?;

    // omg.block.call(block_id, method, params?) or omg.block.call{ block_id, method, params? }
    let st_call = state.clone();
    block_tbl.set(
        "call",
        lua.create_async_function(move |lua, args: MultiValue| {
            let st = st_call.clone();
            async move {
                let mut iter = args.into_iter();
                let first = iter.next().unwrap_or(Value::Nil);
                let params = match first {
                    Value::Table(tbl) => {
                        let block_id =
                            match parse_optional_string(&tbl, "block_id", "omg.block.call") {
                                Ok(Some(id)) => id,
                                Ok(None) => {
                                    return validation_err(
                                        &lua,
                                        &st,
                                        "omg.block.call requires a non-empty `block_id`",
                                    );
                                }
                                Err(msg) => return validation_err(&lua, &st, msg),
                            };
                        let method_name =
                            match parse_optional_string(&tbl, "method", "omg.block.call") {
                                Ok(Some(m)) => m,
                                Ok(None) => {
                                    return validation_err(
                                        &lua,
                                        &st,
                                        "omg.block.call requires a non-empty `method`",
                                    );
                                }
                                Err(msg) => return validation_err(&lua, &st, msg),
                            };
                        let call_params = match tbl.get::<Value>("params")? {
                            Value::Nil => None,
                            v => match lua_value_to_json(&lua, v) {
                                Ok(j) => Some(j),
                                Err(msg) => return validation_err(&lua, &st, msg),
                            },
                        };
                        BlockCallParams {
                            block_id,
                            method: method_name,
                            params: call_params,
                        }
                    }
                    Value::String(id_str) => {
                        let block_id = id_str.to_str()?.to_owned();
                        let method_name = match iter.next().unwrap_or(Value::Nil) {
                            Value::String(m) => m.to_str()?.to_owned(),
                            _ => {
                                return validation_err(
                                    &lua,
                                    &st,
                                    "omg.block.call requires a string `method` as the second argument",
                                );
                            }
                        };
                        let call_params = match iter.next().unwrap_or(Value::Nil) {
                            Value::Nil => None,
                            v => match lua_value_to_json(&lua, v) {
                                Ok(j) => Some(j),
                                Err(msg) => return validation_err(&lua, &st, msg),
                            },
                        };
                        BlockCallParams {
                            block_id,
                            method: method_name,
                            params: call_params,
                        }
                    }
                    _ => {
                        return validation_err(
                            &lua,
                            &st,
                            "omg.block.call expects (block_id, method, params?) or a table",
                        );
                    }
                };
                if let Err(msg) = params.validate() {
                    return validation_err(&lua, &st, msg);
                }
                if st.mode == RuntimeMode::Check {
                    return Ok(MultiValue::from_vec(vec![Value::Boolean(true)]));
                }
                if let Some(err) = check_not_loading(&lua, &st, "omg.block.call") {
                    return err;
                }
                let Some(peer) = &st.peer else {
                    return make_lua_error(
                        &lua,
                        "offline",
                        "omg.block.call requires an active host connection",
                    );
                };
                let payload = serde_json::to_value(&params)
                    .map_err(|e| mlua::Error::RuntimeError(e.to_string()))?;
                match peer.call(method::BLOCK_CALL, Some(payload)).await {
                    Ok(res) => Ok(MultiValue::from_vec(vec![lua.to_value(&res)?])),
                    Err(err) => rpc_err_to_lua(&lua, &err),
                }
            }
        })?,
    )?;

    // omg.block.move{ block_id, target_tab_id?, target_pane_id?, target_layer_id?, direction?, focus? }
    let st_move = state.clone();
    block_tbl.set(
        "move",
        lua.create_async_function(move |lua, val: Value| {
            let st = st_move.clone();
            async move {
                let Value::Table(tbl) = val else {
                    return validation_err(&lua, &st, "omg.block.move expects a table argument");
                };
                let block_id = match parse_optional_string(&tbl, "block_id", "omg.block.move") {
                    Ok(Some(id)) => id,
                    Ok(None) => {
                        return validation_err(
                            &lua,
                            &st,
                            "omg.block.move requires a non-empty `block_id`",
                        );
                    }
                    Err(msg) => return validation_err(&lua, &st, msg),
                };
                let target_tab_id =
                    match parse_optional_string(&tbl, "target_tab_id", "omg.block.move") {
                        Ok(v) => v,
                        Err(msg) => return validation_err(&lua, &st, msg),
                    };
                let target_pane_id =
                    match parse_optional_string(&tbl, "target_pane_id", "omg.block.move") {
                        Ok(v) => v,
                        Err(msg) => return validation_err(&lua, &st, msg),
                    };
                let target_layer_id =
                    match parse_optional_string(&tbl, "target_layer_id", "omg.block.move") {
                        Ok(v) => v,
                        Err(msg) => return validation_err(&lua, &st, msg),
                    };
                let direction = match parse_optional_string(&tbl, "direction", "omg.block.move") {
                    Ok(v) => v,
                    Err(msg) => return validation_err(&lua, &st, msg),
                };
                let focus = match parse_optional_bool(&tbl, "focus", "omg.block.move") {
                    Ok(v) => v.unwrap_or(true),
                    Err(msg) => return validation_err(&lua, &st, msg),
                };

                let params = BlockMoveParams {
                    block_id,
                    target_tab_id,
                    target_pane_id,
                    target_layer_id,
                    direction,
                    focus,
                };
                if let Err(msg) = params.validate() {
                    return validation_err(&lua, &st, msg);
                }
                if st.mode == RuntimeMode::Check {
                    return Ok(MultiValue::from_vec(vec![Value::Boolean(true)]));
                }
                if let Some(err) = check_not_loading(&lua, &st, "omg.block.move") {
                    return err;
                }
                let Some(peer) = &st.peer else {
                    return make_lua_error(
                        &lua,
                        "offline",
                        "omg.block.move requires an active host connection",
                    );
                };
                let payload = serde_json::to_value(&params)
                    .map_err(|e| mlua::Error::RuntimeError(e.to_string()))?;
                match peer.call(method::BLOCK_MOVE, Some(payload)).await {
                    Ok(res) => Ok(MultiValue::from_vec(vec![lua.to_value(&res)?])),
                    Err(err) => rpc_err_to_lua(&lua, &err),
                }
            }
        })?,
    )?;

    // omg.block.float(block_id | { block_id, bounds?, modal?, escape?, outside_click?, on_close?, persist?, focus?, key?, idempotency_key?, options? })
    let st_float = state.clone();
    block_tbl.set(
        "float",
        lua.create_async_function(move |lua, val: Value| {
            let st = st_float.clone();
            async move {
                let params = match val {
                    Value::String(s) => BlockFloatParams {
                        block_id: s.to_str()?.to_owned(),
                        bounds: None,
                        options: LayerOptions::default(),
                    },
                    Value::Table(tbl) => {
                        let block_id =
                            match parse_optional_string(&tbl, "block_id", "omg.block.float") {
                                Ok(Some(id)) => id,
                                Ok(None) => {
                                    return validation_err(
                                        &lua,
                                        &st,
                                        "omg.block.float requires a non-empty `block_id`",
                                    );
                                }
                                Err(msg) => return validation_err(&lua, &st, msg),
                            };
                        let bounds = match tbl.get::<Value>("bounds")? {
                            Value::Nil => None,
                            v => match parse_layer_bounds(v) {
                                Ok(b) => Some(b),
                                Err(msg) => return validation_err(&lua, &st, msg),
                            },
                        };
                        let options = match parse_layer_options(&tbl, "omg.block.float") {
                            Ok(o) => o,
                            Err(msg) => return validation_err(&lua, &st, msg),
                        };
                        BlockFloatParams {
                            block_id,
                            bounds,
                            options,
                        }
                    }
                    _ => {
                        return validation_err(
                            &lua,
                            &st,
                            "omg.block.float expects a table or block_id string",
                        );
                    }
                };
                if let Err(msg) = params.validate() {
                    return validation_err(&lua, &st, msg);
                }
                if st.mode == RuntimeMode::Check {
                    return Ok(MultiValue::from_vec(vec![Value::Boolean(true)]));
                }
                if let Some(err) = check_not_loading(&lua, &st, "omg.block.float") {
                    return err;
                }
                let Some(peer) = &st.peer else {
                    return make_lua_error(
                        &lua,
                        "offline",
                        "omg.block.float requires an active host connection",
                    );
                };
                let payload = serde_json::to_value(&params)
                    .map_err(|e| mlua::Error::RuntimeError(e.to_string()))?;
                match peer.call(method::BLOCK_FLOAT, Some(payload)).await {
                    Ok(res) => Ok(MultiValue::from_vec(vec![lua.to_value(&res)?])),
                    Err(err) => rpc_err_to_lua(&lua, &err),
                }
            }
        })?,
    )?;

    // omg.block.dock(block_id | { block_id, tab_id?, target_pane_id?, direction?, focus? })
    let st_dock = state;
    block_tbl.set(
        "dock",
        lua.create_async_function(move |lua, val: Value| {
            let st = st_dock.clone();
            async move {
                let params = match val {
                    Value::String(s) => BlockDockParams {
                        block_id: s.to_str()?.to_owned(),
                        tab_id: None,
                        target_pane_id: None,
                        direction: None,
                        focus: true,
                    },
                    Value::Table(tbl) => {
                        let block_id =
                            match parse_optional_string(&tbl, "block_id", "omg.block.dock") {
                                Ok(Some(id)) => id,
                                Ok(None) => {
                                    return validation_err(
                                        &lua,
                                        &st,
                                        "omg.block.dock requires a non-empty `block_id`",
                                    );
                                }
                                Err(msg) => return validation_err(&lua, &st, msg),
                            };
                        let tab_id = match parse_optional_string(&tbl, "tab_id", "omg.block.dock") {
                            Ok(v) => v,
                            Err(msg) => return validation_err(&lua, &st, msg),
                        };
                        let target_pane_id =
                            match parse_optional_string(&tbl, "target_pane_id", "omg.block.dock") {
                                Ok(v) => v,
                                Err(msg) => return validation_err(&lua, &st, msg),
                            };
                        let direction =
                            match parse_optional_string(&tbl, "direction", "omg.block.dock") {
                                Ok(v) => v,
                                Err(msg) => return validation_err(&lua, &st, msg),
                            };
                        let focus = match parse_optional_bool(&tbl, "focus", "omg.block.dock") {
                            Ok(v) => v.unwrap_or(true),
                            Err(msg) => return validation_err(&lua, &st, msg),
                        };
                        BlockDockParams {
                            block_id,
                            tab_id,
                            target_pane_id,
                            direction,
                            focus,
                        }
                    }
                    _ => {
                        return validation_err(
                            &lua,
                            &st,
                            "omg.block.dock expects a table or block_id string",
                        );
                    }
                };
                if let Err(msg) = params.validate() {
                    return validation_err(&lua, &st, msg);
                }
                if st.mode == RuntimeMode::Check {
                    return Ok(MultiValue::from_vec(vec![Value::Boolean(true)]));
                }
                if let Some(err) = check_not_loading(&lua, &st, "omg.block.dock") {
                    return err;
                }
                let Some(peer) = &st.peer else {
                    return make_lua_error(
                        &lua,
                        "offline",
                        "omg.block.dock requires an active host connection",
                    );
                };
                let payload = serde_json::to_value(&params)
                    .map_err(|e| mlua::Error::RuntimeError(e.to_string()))?;
                match peer.call(method::BLOCK_DOCK, Some(payload)).await {
                    Ok(res) => Ok(MultiValue::from_vec(vec![lua.to_value(&res)?])),
                    Err(err) => rpc_err_to_lua(&lua, &err),
                }
            }
        })?,
    )?;

    omg.set("block", block_tbl)?;
    Ok(())
}

fn validation_err(
    lua: &Lua,
    state: &RuntimeState,
    msg: impl Into<String>,
) -> mlua::Result<MultiValue> {
    let msg = msg.into();
    if state.mode == RuntimeMode::Check {
        state.record_diagnostic(caller_location(lua), msg.clone());
    }
    make_lua_error(lua, "invalid_params", msg)
}

fn check_not_loading(
    lua: &Lua,
    state: &RuntimeState,
    api_name: &str,
) -> Option<mlua::Result<MultiValue>> {
    if state.phase.get() == LoadPhase::Loading {
        return Some(make_lua_error(
            lua,
            "invalid_context",
            format!(
                "{api_name} cannot be called during init.lua load; call it from an action, event handler, or `omg.on(\"config.ready\", fn)`"
            ),
        ));
    }
    None
}

fn lua_value_to_json(lua: &Lua, val: Value) -> Result<JsonValue, String> {
    if let Value::Table(ref tbl) = val {
        if tbl.clone().pairs::<Value, Value>().next().is_none() {
            return Ok(json!({}));
        }
    }
    lua.from_value(val)
        .map_err(|e| format!("failed to convert params to JSON: {e}"))
}
