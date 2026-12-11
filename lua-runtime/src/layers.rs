use std::rc::Rc;

use control_protocol::{
    method, BlockFlavor, BlockTreeNode, LayerBounds, LayerCloseBehavior, LayerCloseParams,
    LayerEscapePolicy, LayerFocusParams, LayerListParams, LayerListResult, LayerOpenParams,
    LayerOptions, LayerOutsideClickPolicy, LayerTargetParams, LayerUpdateParams,
    SessionAttachParams, SessionListParams, SessionTerminateParams,
};
use mlua::{Lua, LuaSerdeExt, MultiValue, Table, Value};
use serde_json::{json, Map as JsonMap, Value as JsonValue};

use crate::api::{
    caller_location, make_lua_error, rpc_err_to_lua, LoadPhase, RuntimeMode, RuntimeState,
};

/// Registers Phase 4 APIs on `omg`:
/// - `omg.layout.{block,horizontal,vertical}`
/// - `omg.layer.{open,toggle,close,update,raise,lower,focus,list}`
/// - `omg.session.{list,attach,terminate}`
pub fn register_layers_api(lua: &Lua, omg: &Table, state: Rc<RuntimeState>) -> mlua::Result<()> {
    register_layout_api(lua, omg, state.clone())?;
    register_layer_api(lua, omg, state.clone())?;
    register_session_api(lua, omg, state)?;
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

fn lua_table_to_json_object(lua: &Lua, tbl: Table) -> Result<JsonValue, String> {
    if tbl.clone().pairs::<Value, Value>().next().is_none() {
        return Ok(JsonValue::Object(JsonMap::new()));
    }
    let val: JsonValue = lua
        .from_value(Value::Table(tbl))
        .map_err(|e| format!("failed to convert table to JSON: {e}"))?;
    if !val.is_object() {
        return Err("expected a key-value table/object".to_owned());
    }
    Ok(val)
}

pub(crate) fn parse_layer_bounds(val: Value) -> Result<LayerBounds, String> {
    let Value::Table(tbl) = val else {
        return Err("`bounds` must be a 4-element array { x, y, w, h }".to_owned());
    };
    let mut coords = [0.0_f64; 4];
    for (idx, slot) in coords.iter_mut().enumerate() {
        let item: Value = tbl
            .get(idx + 1)
            .map_err(|e| format!("failed to read bounds[{}]: {e}", idx + 1))?;
        *slot = match item {
            Value::Number(n) => n,
            Value::Integer(i) => i as f64,
            _ => {
                return Err(format!(
                    "`bounds[{}]` must be a number in {{\"x, y, w, h\"}}",
                    idx + 1
                ));
            }
        };
    }
    let extra: Value = tbl
        .get(5)
        .map_err(|e| format!("failed to inspect bounds length: {e}"))?;
    if !matches!(extra, Value::Nil) {
        return Err("`bounds` must have exactly 4 elements { x, y, w, h }".to_owned());
    }
    let bounds = LayerBounds(coords);
    bounds.validate()?;
    Ok(bounds)
}

fn parse_block_tree_node(lua: &Lua, val: Value) -> Result<BlockTreeNode, String> {
    let Value::Table(_) = val else {
        return Err("`layout` must be a BlockTreeNode table".to_owned());
    };
    let json_val: JsonValue = lua
        .from_value(val)
        .map_err(|e| format!("failed to convert layout to JSON: {e}"))?;
    let node: BlockTreeNode = serde_json::from_value(json_val)
        .map_err(|e| format!("invalid BlockTreeNode layout: {e}"))?;
    node.validate()?;
    Ok(node)
}

pub(crate) fn parse_optional_string(
    tbl: &Table,
    key: &str,
    context: &str,
) -> Result<Option<String>, String> {
    match tbl
        .get::<Value>(key)
        .map_err(|e| format!("{context}: failed to read `{key}`: {e}"))?
    {
        Value::Nil => Ok(None),
        Value::String(s) => s
            .to_str()
            .map(|st| Some(st.to_owned()))
            .map_err(|e| format!("{context}: `{key}` must be valid UTF-8: {e}")),
        _ => Err(format!("{context}: `{key}` must be a string")),
    }
}

pub(crate) fn parse_optional_bool(
    tbl: &Table,
    key: &str,
    context: &str,
) -> Result<Option<bool>, String> {
    match tbl
        .get::<Value>(key)
        .map_err(|e| format!("{context}: failed to read `{key}`: {e}"))?
    {
        Value::Nil => Ok(None),
        Value::Boolean(b) => Ok(Some(b)),
        _ => Err(format!("{context}: `{key}` must be a boolean")),
    }
}

fn parse_escape_policy(tbl: &Table, context: &str) -> Result<Option<LayerEscapePolicy>, String> {
    let Some(raw) = parse_optional_string(tbl, "escape", context)? else {
        return Ok(None);
    };
    match raw.as_str() {
        "default" => Ok(Some(LayerEscapePolicy::Default)),
        "close" => Ok(Some(LayerEscapePolicy::Close)),
        "ignore" => Ok(Some(LayerEscapePolicy::Ignore)),
        _ => Err(format!(
            "{context}: `escape` must be one of default|close|ignore, got `{raw}`"
        )),
    }
}

fn parse_outside_click_policy(
    tbl: &Table,
    context: &str,
) -> Result<Option<LayerOutsideClickPolicy>, String> {
    let Some(raw) = parse_optional_string(tbl, "outside_click", context)? else {
        return Ok(None);
    };
    match raw.as_str() {
        "default" => Ok(Some(LayerOutsideClickPolicy::Default)),
        "close" => Ok(Some(LayerOutsideClickPolicy::Close)),
        "ignore" => Ok(Some(LayerOutsideClickPolicy::Ignore)),
        _ => Err(format!(
            "{context}: `outside_click` must be one of default|close|ignore, got `{raw}`"
        )),
    }
}

fn parse_close_behavior(tbl: &Table, context: &str) -> Result<Option<LayerCloseBehavior>, String> {
    let Some(raw) = parse_optional_string(tbl, "on_close", context)? else {
        return Ok(None);
    };
    match raw.as_str() {
        "terminate" => Ok(Some(LayerCloseBehavior::Terminate)),
        "detach" => Ok(Some(LayerCloseBehavior::Detach)),
        _ => Err(format!(
            "{context}: `on_close` must be one of terminate|detach, got `{raw}`"
        )),
    }
}

pub(crate) fn parse_layer_options(tbl: &Table, context: &str) -> Result<LayerOptions, String> {
    let nested_opts: Option<Table> = match tbl
        .get::<Value>("options")
        .map_err(|e| format!("{context}: failed to read `options`: {e}"))?
    {
        Value::Nil => None,
        Value::Table(t) => Some(t),
        _ => return Err(format!("{context}: `options` must be a table")),
    };

    let pick_bool = |key: &str, default: bool| -> Result<bool, String> {
        if let Some(v) = parse_optional_bool(tbl, key, context)? {
            return Ok(v);
        }
        if let Some(ref opt_tbl) = nested_opts {
            if let Some(v) = parse_optional_bool(opt_tbl, key, context)? {
                return Ok(v);
            }
        }
        Ok(default)
    };

    let pick_str = |key: &str| -> Result<Option<String>, String> {
        if let Some(v) = parse_optional_string(tbl, key, context)? {
            return Ok(Some(v));
        }
        if let Some(ref opt_tbl) = nested_opts {
            if let Some(v) = parse_optional_string(opt_tbl, key, context)? {
                return Ok(Some(v));
            }
        }
        Ok(None)
    };

    let escape = if let Some(v) = parse_escape_policy(tbl, context)? {
        v
    } else if let Some(ref opt_tbl) = nested_opts {
        parse_escape_policy(opt_tbl, context)?.unwrap_or_default()
    } else {
        LayerEscapePolicy::Default
    };

    let outside_click = if let Some(v) = parse_outside_click_policy(tbl, context)? {
        v
    } else if let Some(ref opt_tbl) = nested_opts {
        parse_outside_click_policy(opt_tbl, context)?.unwrap_or_default()
    } else {
        LayerOutsideClickPolicy::Default
    };

    let on_close = if let Some(v) = parse_close_behavior(tbl, context)? {
        v
    } else if let Some(ref opt_tbl) = nested_opts {
        parse_close_behavior(opt_tbl, context)?.unwrap_or_default()
    } else {
        LayerCloseBehavior::Terminate
    };

    Ok(LayerOptions {
        modal: pick_bool("modal", false)?,
        escape,
        outside_click,
        on_close,
        persist: pick_bool("persist", false)?,
        focus: pick_bool("focus", true)?,
        key: pick_str("key")?,
        idempotency_key: pick_str("idempotency_key")?,
    })
}

fn parse_layer_open_params(
    lua: &Lua,
    tbl: &Table,
    context: &str,
) -> Result<LayerOpenParams, String> {
    let tab_id = parse_optional_string(tbl, "tab_id", context)?;
    let bounds_val: Value = tbl
        .get("bounds")
        .map_err(|e| format!("{context}: failed to read `bounds`: {e}"))?;
    if matches!(bounds_val, Value::Nil) {
        return Err(format!("{context} requires `bounds`"));
    }
    let bounds = parse_layer_bounds(bounds_val)?;

    let layout_val: Value = tbl
        .get("layout")
        .map_err(|e| format!("{context}: failed to read `layout`: {e}"))?;
    if matches!(layout_val, Value::Nil) {
        return Err(format!("{context} requires `layout`"));
    }
    let layout = parse_block_tree_node(lua, layout_val)?;

    let options = parse_layer_options(tbl, context)?;
    let params = LayerOpenParams {
        tab_id,
        bounds,
        layout,
        options,
    };
    params.validate()?;
    Ok(params)
}

fn parse_layer_target(val: Option<Value>, context: &str) -> Result<LayerTargetParams, String> {
    match val {
        None | Some(Value::Nil) => Ok(LayerTargetParams::default()),
        Some(Value::String(s)) => {
            let id = s
                .to_str()
                .map_err(|e| format!("{context}: invalid UTF-8: {e}"))?
                .to_owned();
            if id.trim().is_empty() {
                return Err(format!("{context}: `layer_id` must not be empty"));
            }
            Ok(LayerTargetParams {
                layer_id: Some(id),
                key: None,
                tab_id: None,
            })
        }
        Some(Value::Table(tbl)) => {
            let layer_id = parse_optional_string(&tbl, "layer_id", context)?;
            let key = parse_optional_string(&tbl, "key", context)?;
            let tab_id = parse_optional_string(&tbl, "tab_id", context)?;
            Ok(LayerTargetParams {
                layer_id,
                key,
                tab_id,
            })
        }
        Some(_) => Err(format!(
            "{context} expects a table, layer_id string, or nil"
        )),
    }
}

// MARK: - `omg.layout.*`

fn register_layout_api(lua: &Lua, omg: &Table, state: Rc<RuntimeState>) -> mlua::Result<()> {
    let layout_tbl = lua.create_table()?;

    // omg.layout.block{ flavor, options?, label? }
    let st_block = state.clone();
    layout_tbl.set(
        "block",
        lua.create_function(move |lua, val: Value| -> mlua::Result<MultiValue> {
            let Value::Table(tbl) = val else {
                return validation_err(lua, &st_block, "omg.layout.block expects a table argument");
            };
            let flavor_str = match parse_optional_string(&tbl, "flavor", "omg.layout.block") {
                Ok(Some(s)) => s,
                Ok(None) => {
                    return validation_err(
                        lua,
                        &st_block,
                        "omg.layout.block requires a string `flavor`",
                    );
                }
                Err(msg) => return validation_err(lua, &st_block, msg),
            };
            let Some(flavor) = BlockFlavor::parse(&flavor_str) else {
                return validation_err(
                    lua,
                    &st_block,
                    format!(
                        "omg.layout.block unknown `flavor` `{flavor_str}`; expected omg.terminal|omg.editor|omg.viewer|omg.widget"
                    ),
                );
            };
            let options = match tbl.get::<Value>("options")? {
                Value::Nil => None,
                Value::Table(opt_tbl) => match lua_table_to_json_object(lua, opt_tbl) {
                    Ok(obj) => Some(obj),
                    Err(msg) => {
                        return validation_err(
                            lua,
                            &st_block,
                            format!("omg.layout.block `options`: {msg}"),
                        );
                    }
                },
                _ => {
                    return validation_err(
                        lua,
                        &st_block,
                        "omg.layout.block `options` must be a table",
                    );
                }
            };
            let label = match parse_optional_string(&tbl, "label", "omg.layout.block") {
                Ok(l) => l,
                Err(msg) => return validation_err(lua, &st_block, msg),
            };

            let node = BlockTreeNode::Block {
                flavor,
                options,
                label,
            };
            if let Err(msg) = node.validate() {
                return validation_err(lua, &st_block, msg);
            }
            let lua_val = lua.to_value(&node)?;
            Ok(MultiValue::from_vec(vec![lua_val]))
        })?,
    )?;

    // omg.layout.horizontal(ratio, first, second)
    let st_horiz = state.clone();
    layout_tbl.set(
        "horizontal",
        lua.create_function(
            move |lua, (ratio_val, first_val, second_val): (Value, Value, Value)| {
                build_split_node(lua, &st_horiz, true, ratio_val, first_val, second_val)
            },
        )?,
    )?;

    // omg.layout.vertical(ratio, first, second)
    let st_vert = state;
    layout_tbl.set(
        "vertical",
        lua.create_function(
            move |lua, (ratio_val, first_val, second_val): (Value, Value, Value)| {
                build_split_node(lua, &st_vert, false, ratio_val, first_val, second_val)
            },
        )?,
    )?;

    omg.set("layout", layout_tbl)?;
    Ok(())
}

fn build_split_node(
    lua: &Lua,
    state: &RuntimeState,
    horizontal: bool,
    ratio_val: Value,
    first_val: Value,
    second_val: Value,
) -> mlua::Result<MultiValue> {
    let fn_name = if horizontal {
        "omg.layout.horizontal"
    } else {
        "omg.layout.vertical"
    };
    let ratio = match ratio_val {
        Value::Number(n) => n,
        Value::Integer(i) => i as f64,
        _ => {
            return validation_err(
                lua,
                state,
                format!("{fn_name} expects a numeric `ratio` in (0, 1)"),
            );
        }
    };
    let first = match parse_block_tree_node(lua, first_val) {
        Ok(n) => n,
        Err(msg) => return validation_err(lua, state, format!("{fn_name} `first`: {msg}")),
    };
    let second = match parse_block_tree_node(lua, second_val) {
        Ok(n) => n,
        Err(msg) => return validation_err(lua, state, format!("{fn_name} `second`: {msg}")),
    };
    let node = if horizontal {
        BlockTreeNode::Horizontal {
            ratio,
            first: Box::new(first),
            second: Box::new(second),
        }
    } else {
        BlockTreeNode::Vertical {
            ratio,
            first: Box::new(first),
            second: Box::new(second),
        }
    };
    if let Err(msg) = node.validate() {
        return validation_err(lua, state, msg);
    }
    let lua_val = lua.to_value(&node)?;
    Ok(MultiValue::from_vec(vec![lua_val]))
}

// MARK: - `omg.layer.*`

fn register_layer_api(lua: &Lua, omg: &Table, state: Rc<RuntimeState>) -> mlua::Result<()> {
    let layer_tbl = lua.create_table()?;

    // omg.layer.open{ tab_id?, bounds, layout, modal?, escape?, outside_click?, on_close?, persist?, focus?, key?, idempotency_key? }
    let st_open = state.clone();
    layer_tbl.set(
        "open",
        lua.create_async_function(move |lua, val: Value| {
            let st = st_open.clone();
            async move {
                let Value::Table(tbl) = val else {
                    return validation_err(&lua, &st, "omg.layer.open expects a table argument");
                };
                let params = match parse_layer_open_params(&lua, &tbl, "omg.layer.open") {
                    Ok(p) => p,
                    Err(msg) => return validation_err(&lua, &st, msg),
                };
                if st.mode == RuntimeMode::Check {
                    return Ok(MultiValue::from_vec(vec![Value::Boolean(true)]));
                }
                if let Some(err) = check_not_loading(&lua, &st, "omg.layer.open") {
                    return err;
                }
                let Some(peer) = &st.peer else {
                    return make_lua_error(
                        &lua,
                        "offline",
                        "omg.layer.open requires an active host connection",
                    );
                };
                let payload = serde_json::to_value(&params)
                    .map_err(|e| mlua::Error::RuntimeError(e.to_string()))?;
                match peer.call(method::LAYER_OPEN, Some(payload)).await {
                    Ok(res) => Ok(MultiValue::from_vec(vec![lua.to_value(&res)?])),
                    Err(err) => rpc_err_to_lua(&lua, &err),
                }
            }
        })?,
    )?;

    // omg.layer.toggle{ key, tab_id?, bounds?, layout?, focus_if_unfocused?, ... }
    let st_toggle = state.clone();
    layer_tbl.set(
        "toggle",
        lua.create_async_function(move |lua, val: Value| {
            let st = st_toggle.clone();
            async move {
                let Value::Table(tbl) = val else {
                    return validation_err(&lua, &st, "omg.layer.toggle expects a table argument");
                };
                let key = match parse_optional_string(&tbl, "key", "omg.layer.toggle") {
                    Ok(Some(k)) if !k.trim().is_empty() => k,
                    Ok(_) => {
                        return validation_err(
                            &lua,
                            &st,
                            "omg.layer.toggle requires a non-empty string `key`",
                        );
                    }
                    Err(msg) => return validation_err(&lua, &st, msg),
                };
                let tab_id = match parse_optional_string(&tbl, "tab_id", "omg.layer.toggle") {
                    Ok(t) => t,
                    Err(msg) => return validation_err(&lua, &st, msg),
                };
                let focus_if_unfocused =
                    match parse_optional_bool(&tbl, "focus_if_unfocused", "omg.layer.toggle") {
                        Ok(b) => b.unwrap_or(false),
                        Err(msg) => return validation_err(&lua, &st, msg),
                    };
                let close_behavior = match parse_close_behavior(&tbl, "omg.layer.toggle") {
                    Ok(c) => c,
                    Err(msg) => return validation_err(&lua, &st, msg),
                };

                let has_bounds = !matches!(tbl.get::<Value>("bounds")?, Value::Nil);
                let has_layout = !matches!(tbl.get::<Value>("layout")?, Value::Nil);
                let open_params = if has_bounds || has_layout {
                    match parse_layer_open_params(&lua, &tbl, "omg.layer.toggle") {
                        Ok(mut p) => {
                            p.options.key = Some(key.clone());
                            Some(p)
                        }
                        Err(msg) => return validation_err(&lua, &st, msg),
                    }
                } else {
                    None
                };

                if st.mode == RuntimeMode::Check {
                    return Ok(MultiValue::from_vec(vec![Value::Boolean(true)]));
                }
                if let Some(err) = check_not_loading(&lua, &st, "omg.layer.toggle") {
                    return err;
                }
                let Some(peer) = &st.peer else {
                    return make_lua_error(
                        &lua,
                        "offline",
                        "omg.layer.toggle requires an active host connection",
                    );
                };

                let list_payload = serde_json::to_value(LayerListParams {
                    tab_id: tab_id.clone(),
                })
                .map_err(|e| mlua::Error::RuntimeError(e.to_string()))?;
                let list_val = match peer.call(method::LAYER_LIST, Some(list_payload)).await {
                    Ok(v) => v,
                    Err(err) => return rpc_err_to_lua(&lua, &err),
                };
                let existing = serde_json::from_value::<LayerListResult>(list_val)
                    .ok()
                    .and_then(|res| {
                        res.layers.into_iter().find(|l| {
                            l.key.as_deref() == Some(key.as_str())
                                && tab_id.as_deref().is_none_or(|t| l.tab_id == t)
                        })
                    });

                if let Some(layer) = existing {
                    if focus_if_unfocused && !layer.is_focused {
                        let focus_payload = serde_json::to_value(LayerFocusParams {
                            layer_id: Some(layer.id),
                            key: Some(key),
                            tab_id: Some(layer.tab_id),
                            block_id: None,
                        })
                        .map_err(|e| mlua::Error::RuntimeError(e.to_string()))?;
                        return match peer.call(method::LAYER_FOCUS, Some(focus_payload)).await {
                            Ok(res) => Ok(MultiValue::from_vec(vec![lua.to_value(&res)?])),
                            Err(err) => rpc_err_to_lua(&lua, &err),
                        };
                    }
                    let close_payload = serde_json::to_value(LayerCloseParams {
                        layer_id: Some(layer.id),
                        key: Some(key),
                        tab_id: Some(layer.tab_id),
                        on_close: close_behavior,
                    })
                    .map_err(|e| mlua::Error::RuntimeError(e.to_string()))?;
                    return match peer.call(method::LAYER_CLOSE, Some(close_payload)).await {
                        Ok(res) => Ok(MultiValue::from_vec(vec![lua.to_value(&res)?])),
                        Err(err) => rpc_err_to_lua(&lua, &err),
                    };
                }

                let Some(params) = open_params else {
                    return make_lua_error(
                        &lua,
                        "invalid_params",
                        "omg.layer.toggle requires `bounds` and `layout` to open a new layer",
                    );
                };
                let open_payload = serde_json::to_value(&params)
                    .map_err(|e| mlua::Error::RuntimeError(e.to_string()))?;
                match peer.call(method::LAYER_OPEN, Some(open_payload)).await {
                    Ok(res) => Ok(MultiValue::from_vec(vec![lua.to_value(&res)?])),
                    Err(err) => rpc_err_to_lua(&lua, &err),
                }
            }
        })?,
    )?;

    // omg.layer.close(opts?)
    let st_close = state.clone();
    layer_tbl.set(
        "close",
        lua.create_async_function(move |lua, val: Option<Value>| {
            let st = st_close.clone();
            async move {
                let params = match val {
                    None | Some(Value::Nil) => LayerCloseParams::default(),
                    Some(Value::String(s)) => {
                        let id = s.to_str()?.to_owned();
                        if id.trim().is_empty() {
                            return validation_err(
                                &lua,
                                &st,
                                "omg.layer.close `layer_id` must not be empty",
                            );
                        }
                        LayerCloseParams {
                            layer_id: Some(id),
                            ..LayerCloseParams::default()
                        }
                    }
                    Some(Value::Table(tbl)) => {
                        let layer_id =
                            match parse_optional_string(&tbl, "layer_id", "omg.layer.close") {
                                Ok(v) => v,
                                Err(msg) => return validation_err(&lua, &st, msg),
                            };
                        let key = match parse_optional_string(&tbl, "key", "omg.layer.close") {
                            Ok(v) => v,
                            Err(msg) => return validation_err(&lua, &st, msg),
                        };
                        let tab_id = match parse_optional_string(&tbl, "tab_id", "omg.layer.close")
                        {
                            Ok(v) => v,
                            Err(msg) => return validation_err(&lua, &st, msg),
                        };
                        let on_close = match parse_close_behavior(&tbl, "omg.layer.close") {
                            Ok(v) => v,
                            Err(msg) => return validation_err(&lua, &st, msg),
                        };
                        LayerCloseParams {
                            layer_id,
                            key,
                            tab_id,
                            on_close,
                        }
                    }
                    Some(_) => {
                        return validation_err(
                            &lua,
                            &st,
                            "omg.layer.close expects a table, layer_id string, or nil",
                        );
                    }
                };
                if st.mode == RuntimeMode::Check {
                    return Ok(MultiValue::from_vec(vec![Value::Boolean(true)]));
                }
                if let Some(err) = check_not_loading(&lua, &st, "omg.layer.close") {
                    return err;
                }
                let Some(peer) = &st.peer else {
                    return make_lua_error(
                        &lua,
                        "offline",
                        "omg.layer.close requires an active host connection",
                    );
                };
                let payload = serde_json::to_value(&params)
                    .map_err(|e| mlua::Error::RuntimeError(e.to_string()))?;
                match peer.call(method::LAYER_CLOSE, Some(payload)).await {
                    Ok(res) => Ok(MultiValue::from_vec(vec![lua.to_value(&res)?])),
                    Err(err) => rpc_err_to_lua(&lua, &err),
                }
            }
        })?,
    )?;

    // omg.layer.update{ layer_id?, key?, tab_id?, bounds?, layout?, modal?, escape?, outside_click?, on_close?, persist? }
    let st_update = state.clone();
    layer_tbl.set(
        "update",
        lua.create_async_function(move |lua, val: Value| {
            let st = st_update.clone();
            async move {
                let Value::Table(tbl) = val else {
                    return validation_err(&lua, &st, "omg.layer.update expects a table argument");
                };
                let layer_id = match parse_optional_string(&tbl, "layer_id", "omg.layer.update") {
                    Ok(v) => v,
                    Err(msg) => return validation_err(&lua, &st, msg),
                };
                let key = match parse_optional_string(&tbl, "key", "omg.layer.update") {
                    Ok(v) => v,
                    Err(msg) => return validation_err(&lua, &st, msg),
                };
                let tab_id = match parse_optional_string(&tbl, "tab_id", "omg.layer.update") {
                    Ok(v) => v,
                    Err(msg) => return validation_err(&lua, &st, msg),
                };
                let bounds = match tbl.get::<Value>("bounds")? {
                    Value::Nil => None,
                    v => match parse_layer_bounds(v) {
                        Ok(b) => Some(b),
                        Err(msg) => return validation_err(&lua, &st, msg),
                    },
                };
                let layout = match tbl.get::<Value>("layout")? {
                    Value::Nil => None,
                    v => match parse_block_tree_node(&lua, v) {
                        Ok(l) => Some(l),
                        Err(msg) => return validation_err(&lua, &st, msg),
                    },
                };
                let modal = match parse_optional_bool(&tbl, "modal", "omg.layer.update") {
                    Ok(v) => v,
                    Err(msg) => return validation_err(&lua, &st, msg),
                };
                let escape = match parse_escape_policy(&tbl, "omg.layer.update") {
                    Ok(v) => v,
                    Err(msg) => return validation_err(&lua, &st, msg),
                };
                let outside_click = match parse_outside_click_policy(&tbl, "omg.layer.update") {
                    Ok(v) => v,
                    Err(msg) => return validation_err(&lua, &st, msg),
                };
                let on_close = match parse_close_behavior(&tbl, "omg.layer.update") {
                    Ok(v) => v,
                    Err(msg) => return validation_err(&lua, &st, msg),
                };
                let persist = match parse_optional_bool(&tbl, "persist", "omg.layer.update") {
                    Ok(v) => v,
                    Err(msg) => return validation_err(&lua, &st, msg),
                };

                let params = LayerUpdateParams {
                    layer_id,
                    key,
                    tab_id,
                    bounds,
                    layout,
                    modal,
                    escape,
                    outside_click,
                    on_close,
                    persist,
                };
                if let Err(msg) = params.validate() {
                    return validation_err(&lua, &st, msg);
                }
                if st.mode == RuntimeMode::Check {
                    return Ok(MultiValue::from_vec(vec![Value::Boolean(true)]));
                }
                if let Some(err) = check_not_loading(&lua, &st, "omg.layer.update") {
                    return err;
                }
                let Some(peer) = &st.peer else {
                    return make_lua_error(
                        &lua,
                        "offline",
                        "omg.layer.update requires an active host connection",
                    );
                };
                let payload = serde_json::to_value(&params)
                    .map_err(|e| mlua::Error::RuntimeError(e.to_string()))?;
                match peer.call(method::LAYER_UPDATE, Some(payload)).await {
                    Ok(res) => Ok(MultiValue::from_vec(vec![lua.to_value(&res)?])),
                    Err(err) => rpc_err_to_lua(&lua, &err),
                }
            }
        })?,
    )?;

    // omg.layer.raise(opts?)
    let st_raise = state.clone();
    layer_tbl.set(
        "raise",
        lua.create_async_function(move |lua, val: Option<Value>| {
            let st = st_raise.clone();
            async move {
                let params = match parse_layer_target(val, "omg.layer.raise") {
                    Ok(p) => p,
                    Err(msg) => return validation_err(&lua, &st, msg),
                };
                if st.mode == RuntimeMode::Check {
                    return Ok(MultiValue::from_vec(vec![Value::Boolean(true)]));
                }
                if let Some(err) = check_not_loading(&lua, &st, "omg.layer.raise") {
                    return err;
                }
                let Some(peer) = &st.peer else {
                    return make_lua_error(
                        &lua,
                        "offline",
                        "omg.layer.raise requires an active host connection",
                    );
                };
                let payload = serde_json::to_value(&params)
                    .map_err(|e| mlua::Error::RuntimeError(e.to_string()))?;
                match peer.call(method::LAYER_RAISE, Some(payload)).await {
                    Ok(res) => Ok(MultiValue::from_vec(vec![lua.to_value(&res)?])),
                    Err(err) => rpc_err_to_lua(&lua, &err),
                }
            }
        })?,
    )?;

    // omg.layer.lower(opts?)
    let st_lower = state.clone();
    layer_tbl.set(
        "lower",
        lua.create_async_function(move |lua, val: Option<Value>| {
            let st = st_lower.clone();
            async move {
                let params = match parse_layer_target(val, "omg.layer.lower") {
                    Ok(p) => p,
                    Err(msg) => return validation_err(&lua, &st, msg),
                };
                if st.mode == RuntimeMode::Check {
                    return Ok(MultiValue::from_vec(vec![Value::Boolean(true)]));
                }
                if let Some(err) = check_not_loading(&lua, &st, "omg.layer.lower") {
                    return err;
                }
                let Some(peer) = &st.peer else {
                    return make_lua_error(
                        &lua,
                        "offline",
                        "omg.layer.lower requires an active host connection",
                    );
                };
                let payload = serde_json::to_value(&params)
                    .map_err(|e| mlua::Error::RuntimeError(e.to_string()))?;
                match peer.call(method::LAYER_LOWER, Some(payload)).await {
                    Ok(res) => Ok(MultiValue::from_vec(vec![lua.to_value(&res)?])),
                    Err(err) => rpc_err_to_lua(&lua, &err),
                }
            }
        })?,
    )?;

    // omg.layer.focus(opts?)
    let st_focus = state.clone();
    layer_tbl.set(
        "focus",
        lua.create_async_function(move |lua, val: Option<Value>| {
            let st = st_focus.clone();
            async move {
                let params = match val {
                    None | Some(Value::Nil) => LayerFocusParams::default(),
                    Some(Value::String(s)) => {
                        let id = s.to_str()?.to_owned();
                        if id.trim().is_empty() {
                            return validation_err(
                                &lua,
                                &st,
                                "omg.layer.focus `layer_id` must not be empty",
                            );
                        }
                        LayerFocusParams {
                            layer_id: Some(id),
                            ..LayerFocusParams::default()
                        }
                    }
                    Some(Value::Table(tbl)) => {
                        let layer_id =
                            match parse_optional_string(&tbl, "layer_id", "omg.layer.focus") {
                                Ok(v) => v,
                                Err(msg) => return validation_err(&lua, &st, msg),
                            };
                        let key = match parse_optional_string(&tbl, "key", "omg.layer.focus") {
                            Ok(v) => v,
                            Err(msg) => return validation_err(&lua, &st, msg),
                        };
                        let tab_id = match parse_optional_string(&tbl, "tab_id", "omg.layer.focus")
                        {
                            Ok(v) => v,
                            Err(msg) => return validation_err(&lua, &st, msg),
                        };
                        let block_id =
                            match parse_optional_string(&tbl, "block_id", "omg.layer.focus") {
                                Ok(v) => v,
                                Err(msg) => return validation_err(&lua, &st, msg),
                            };
                        LayerFocusParams {
                            layer_id,
                            key,
                            tab_id,
                            block_id,
                        }
                    }
                    Some(_) => {
                        return validation_err(
                            &lua,
                            &st,
                            "omg.layer.focus expects a table, layer_id string, or nil",
                        );
                    }
                };
                if st.mode == RuntimeMode::Check {
                    return Ok(MultiValue::from_vec(vec![Value::Boolean(true)]));
                }
                if let Some(err) = check_not_loading(&lua, &st, "omg.layer.focus") {
                    return err;
                }
                let Some(peer) = &st.peer else {
                    return make_lua_error(
                        &lua,
                        "offline",
                        "omg.layer.focus requires an active host connection",
                    );
                };
                let payload = serde_json::to_value(&params)
                    .map_err(|e| mlua::Error::RuntimeError(e.to_string()))?;
                match peer.call(method::LAYER_FOCUS, Some(payload)).await {
                    Ok(res) => Ok(MultiValue::from_vec(vec![lua.to_value(&res)?])),
                    Err(err) => rpc_err_to_lua(&lua, &err),
                }
            }
        })?,
    )?;

    // omg.layer.list(opts?)
    let st_list = state;
    layer_tbl.set(
        "list",
        lua.create_async_function(move |lua, val: Option<Value>| {
            let st = st_list.clone();
            async move {
                let params = match val {
                    None | Some(Value::Nil) => LayerListParams::default(),
                    Some(Value::String(s)) => LayerListParams {
                        tab_id: Some(s.to_str()?.to_owned()),
                    },
                    Some(Value::Table(tbl)) => {
                        let tab_id = match parse_optional_string(&tbl, "tab_id", "omg.layer.list") {
                            Ok(v) => v,
                            Err(msg) => return validation_err(&lua, &st, msg),
                        };
                        LayerListParams { tab_id }
                    }
                    Some(_) => {
                        return validation_err(
                            &lua,
                            &st,
                            "omg.layer.list expects a table, tab_id string, or nil",
                        );
                    }
                };
                if st.mode == RuntimeMode::Check {
                    let empty = lua.to_value(&json!({ "layers": [] }))?;
                    return Ok(MultiValue::from_vec(vec![empty]));
                }
                if let Some(err) = check_not_loading(&lua, &st, "omg.layer.list") {
                    return err;
                }
                let Some(peer) = &st.peer else {
                    return make_lua_error(
                        &lua,
                        "offline",
                        "omg.layer.list requires an active host connection",
                    );
                };
                let payload = serde_json::to_value(&params)
                    .map_err(|e| mlua::Error::RuntimeError(e.to_string()))?;
                match peer.call(method::LAYER_LIST, Some(payload)).await {
                    Ok(res) => Ok(MultiValue::from_vec(vec![lua.to_value(&res)?])),
                    Err(err) => rpc_err_to_lua(&lua, &err),
                }
            }
        })?,
    )?;

    omg.set("layer", layer_tbl)?;
    Ok(())
}

// MARK: - `omg.session.*`

fn register_session_api(lua: &Lua, omg: &Table, state: Rc<RuntimeState>) -> mlua::Result<()> {
    let session_tbl = lua.create_table()?;

    // omg.session.list(opts?)
    let st_list = state.clone();
    session_tbl.set(
        "list",
        lua.create_async_function(move |lua, val: Option<Value>| {
            let st = st_list.clone();
            async move {
                let params = match val {
                    None | Some(Value::Nil) => SessionListParams::default(),
                    Some(Value::Table(tbl)) => {
                        let include_detached =
                            match parse_optional_bool(&tbl, "include_detached", "omg.session.list")
                            {
                                Ok(v) => v,
                                Err(msg) => return validation_err(&lua, &st, msg),
                            };
                        let state_filter =
                            match parse_optional_string(&tbl, "state", "omg.session.list") {
                                Ok(v) => v,
                                Err(msg) => return validation_err(&lua, &st, msg),
                            };
                        SessionListParams {
                            include_detached,
                            state: state_filter,
                        }
                    }
                    Some(_) => {
                        return validation_err(
                            &lua,
                            &st,
                            "omg.session.list expects an optional table argument",
                        );
                    }
                };
                if st.mode == RuntimeMode::Check {
                    let empty = lua.to_value(&json!({ "sessions": [] }))?;
                    return Ok(MultiValue::from_vec(vec![empty]));
                }
                if let Some(err) = check_not_loading(&lua, &st, "omg.session.list") {
                    return err;
                }
                let Some(peer) = &st.peer else {
                    return make_lua_error(
                        &lua,
                        "offline",
                        "omg.session.list requires an active host connection",
                    );
                };
                let payload = serde_json::to_value(&params)
                    .map_err(|e| mlua::Error::RuntimeError(e.to_string()))?;
                match peer.call(method::SESSION_LIST, Some(payload)).await {
                    Ok(res) => Ok(MultiValue::from_vec(vec![lua.to_value(&res)?])),
                    Err(err) => rpc_err_to_lua(&lua, &err),
                }
            }
        })?,
    )?;

    // omg.session.attach{ session_id, target?, tab_id?, pane_id?, direction?, bounds?, key?, focus? }
    let st_attach = state.clone();
    session_tbl.set(
        "attach",
        lua.create_async_function(move |lua, val: Value| {
            let st = st_attach.clone();
            async move {
                let params = match val {
                    Value::String(s) => SessionAttachParams {
                        session_id: s.to_str()?.to_owned(),
                        target: None,
                        tab_id: None,
                        pane_id: None,
                        direction: None,
                        bounds: None,
                        key: None,
                        focus: true,
                    },
                    Value::Table(tbl) => {
                        let session_id =
                            match parse_optional_string(&tbl, "session_id", "omg.session.attach") {
                                Ok(Some(id)) => id,
                                Ok(None) => {
                                    return validation_err(
                                        &lua,
                                        &st,
                                        "omg.session.attach requires a non-empty `session_id`",
                                    );
                                }
                                Err(msg) => return validation_err(&lua, &st, msg),
                            };
                        let target =
                            match parse_optional_string(&tbl, "target", "omg.session.attach") {
                                Ok(v) => v,
                                Err(msg) => return validation_err(&lua, &st, msg),
                            };
                        let tab_id =
                            match parse_optional_string(&tbl, "tab_id", "omg.session.attach") {
                                Ok(v) => v,
                                Err(msg) => return validation_err(&lua, &st, msg),
                            };
                        let pane_id =
                            match parse_optional_string(&tbl, "pane_id", "omg.session.attach") {
                                Ok(v) => v,
                                Err(msg) => return validation_err(&lua, &st, msg),
                            };
                        let direction =
                            match parse_optional_string(&tbl, "direction", "omg.session.attach") {
                                Ok(v) => v,
                                Err(msg) => return validation_err(&lua, &st, msg),
                            };
                        let bounds = match tbl.get::<Value>("bounds")? {
                            Value::Nil => None,
                            v => match parse_layer_bounds(v) {
                                Ok(b) => Some(b),
                                Err(msg) => return validation_err(&lua, &st, msg),
                            },
                        };
                        let key = match parse_optional_string(&tbl, "key", "omg.session.attach") {
                            Ok(v) => v,
                            Err(msg) => return validation_err(&lua, &st, msg),
                        };
                        let focus = match parse_optional_bool(&tbl, "focus", "omg.session.attach") {
                            Ok(v) => v.unwrap_or(true),
                            Err(msg) => return validation_err(&lua, &st, msg),
                        };
                        SessionAttachParams {
                            session_id,
                            target,
                            tab_id,
                            pane_id,
                            direction,
                            bounds,
                            key,
                            focus,
                        }
                    }
                    _ => {
                        return validation_err(
                            &lua,
                            &st,
                            "omg.session.attach expects a table or session_id string",
                        );
                    }
                };
                if let Err(msg) = params.validate() {
                    return validation_err(&lua, &st, msg);
                }
                if st.mode == RuntimeMode::Check {
                    return Ok(MultiValue::from_vec(vec![Value::Boolean(true)]));
                }
                if let Some(err) = check_not_loading(&lua, &st, "omg.session.attach") {
                    return err;
                }
                let Some(peer) = &st.peer else {
                    return make_lua_error(
                        &lua,
                        "offline",
                        "omg.session.attach requires an active host connection",
                    );
                };
                let payload = serde_json::to_value(&params)
                    .map_err(|e| mlua::Error::RuntimeError(e.to_string()))?;
                match peer.call(method::SESSION_ATTACH, Some(payload)).await {
                    Ok(res) => Ok(MultiValue::from_vec(vec![lua.to_value(&res)?])),
                    Err(err) => rpc_err_to_lua(&lua, &err),
                }
            }
        })?,
    )?;

    // omg.session.terminate{ session_id, force? }
    let st_term = state;
    session_tbl.set(
        "terminate",
        lua.create_async_function(move |lua, val: Value| {
            let st = st_term.clone();
            async move {
                let params = match val {
                    Value::String(s) => SessionTerminateParams {
                        session_id: s.to_str()?.to_owned(),
                        force: false,
                    },
                    Value::Table(tbl) => {
                        let session_id = match parse_optional_string(
                            &tbl,
                            "session_id",
                            "omg.session.terminate",
                        ) {
                            Ok(Some(id)) => id,
                            Ok(None) => {
                                return validation_err(
                                    &lua,
                                    &st,
                                    "omg.session.terminate requires a non-empty `session_id`",
                                );
                            }
                            Err(msg) => return validation_err(&lua, &st, msg),
                        };
                        let force =
                            match parse_optional_bool(&tbl, "force", "omg.session.terminate") {
                                Ok(v) => v.unwrap_or(false),
                                Err(msg) => return validation_err(&lua, &st, msg),
                            };
                        SessionTerminateParams { session_id, force }
                    }
                    _ => {
                        return validation_err(
                            &lua,
                            &st,
                            "omg.session.terminate expects a table or session_id string",
                        );
                    }
                };
                if let Err(msg) = params.validate() {
                    return validation_err(&lua, &st, msg);
                }
                if st.mode == RuntimeMode::Check {
                    return Ok(MultiValue::from_vec(vec![Value::Boolean(true)]));
                }
                if let Some(err) = check_not_loading(&lua, &st, "omg.session.terminate") {
                    return err;
                }
                let Some(peer) = &st.peer else {
                    return make_lua_error(
                        &lua,
                        "offline",
                        "omg.session.terminate requires an active host connection",
                    );
                };
                let payload = serde_json::to_value(&params)
                    .map_err(|e| mlua::Error::RuntimeError(e.to_string()))?;
                match peer.call(method::SESSION_TERMINATE, Some(payload)).await {
                    Ok(res) => Ok(MultiValue::from_vec(vec![lua.to_value(&res)?])),
                    Err(err) => rpc_err_to_lua(&lua, &err),
                }
            }
        })?,
    )?;

    omg.set("session", session_tbl)?;
    Ok(())
}
