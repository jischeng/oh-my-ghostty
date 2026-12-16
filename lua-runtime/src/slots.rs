use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use control_protocol::{
    method, AgentActivityState, InspectorActionRole, InspectorFieldItem, InspectorListItem,
    InspectorNode, InspectorRowAction, InspectorTextStyle, InspectorTextTone,
    QuickInputInsertParams, SlotInspectorActionParams, SlotInspectorRegisterParams,
    SlotInspectorUpdateParams, SlotInspectorVisibilityParams, SlotStatusClearParams,
    SlotStatusSetParams, SlotTabClearParams, SlotTabDecorateParams, SlotTabMenuParams, TabMenuItem,
};
use mlua::{Function, Lua, LuaSerdeExt, MultiValue, RegistryKey, Table, Value};
use serde_json::{json, Value as JsonValue};

use crate::api::{
    caller_location, make_lua_error, rpc_err_to_lua, LoadPhase, RuntimeMode, RuntimeState,
};
use crate::sandbox::{run_lua_func_async, InstanceKind, TaskKind};
use crate::transport::RpcPeer;

pub struct RegisteredInspectorPane {
    pub spec: SlotInspectorRegisterParams,
    pub render_key: Rc<RegistryKey>,
    pub on_action_key: Option<Rc<RegistryKey>>,
}

#[derive(Default)]
pub struct SlotsState {
    pub inspector_panes: RefCell<HashMap<String, RegisteredInspectorPane>>,
    pub inspector_pane_order: RefCell<Vec<String>>,
    /// Visible tab IDs per inspector pane_id (`None` means global / tab-agnostic).
    pub visible_tabs: RefCell<HashMap<String, HashSet<Option<String>>>>,
    /// Last host-provided context per `(pane_id, tab_id)`.
    pub last_visibility_ctx: RefCell<HashMap<(String, Option<String>), JsonValue>>,
    /// Monotonic revision per inspector pane_id.
    inspector_revisions: RefCell<HashMap<String, u64>>,
    /// Monotonic revision per tab_id for `slot.tab.decorate`.
    tab_revisions: RefCell<HashMap<String, u64>>,
    /// Monotonic revision per pane_id for `slot.status.set`.
    status_revisions: RefCell<HashMap<String, u64>>,
    /// Staged tab menu items declared during `init.lua` load.
    pub staged_tab_menu: RefCell<Option<Vec<TabMenuItem>>>,
}

impl SlotsState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn next_inspector_revision(&self, pane_id: &str) -> u64 {
        let mut map = self.inspector_revisions.borrow_mut();
        let rev = map.entry(pane_id.to_owned()).or_insert(0);
        *rev += 1;
        *rev
    }

    pub fn next_tab_revision(&self, tab_id: &str) -> u64 {
        let mut map = self.tab_revisions.borrow_mut();
        let rev = map.entry(tab_id.to_owned()).or_insert(0);
        *rev += 1;
        *rev
    }

    pub fn next_status_revision(&self, pane_id: &str) -> u64 {
        let mut map = self.status_revisions.borrow_mut();
        let rev = map.entry(pane_id.to_owned()).or_insert(0);
        *rev += 1;
        *rev
    }

    pub fn inspector_register_specs(&self, generation: u64) -> Vec<SlotInspectorRegisterParams> {
        let order = self.inspector_pane_order.borrow();
        let panes = self.inspector_panes.borrow();
        order
            .iter()
            .filter_map(|id| {
                panes.get(id).map(|p| {
                    let mut spec = p.spec.clone();
                    spec.generation = Some(generation);
                    spec
                })
            })
            .collect()
    }

    pub fn take_staged_tab_menu(&self, generation: u64) -> Option<SlotTabMenuParams> {
        self.staged_tab_menu
            .borrow()
            .clone()
            .map(|items| SlotTabMenuParams {
                items,
                generation: Some(generation),
            })
    }
}

/// Registers Phase 3 APIs on `omg`:
/// - `omg.ui.{section,text,markdown,fields,list,button,toggle,progress,separator,empty}`
/// - `omg.inspector.{pane,refresh}`
/// - `omg.tab.{decorate,clear,menu}`
/// - `omg.status.{set,clear}`
/// - `omg.quick_input.{toggle,insert}`
pub fn register_slots_api(lua: &Lua, omg: &Table, state: Rc<RuntimeState>) -> mlua::Result<()> {
    let ui_tbl: Table = omg.get("ui")?;
    register_declarative_ui_builders(lua, &ui_tbl, state.clone())?;
    register_inspector_api(lua, omg, state.clone())?;
    register_tab_api(lua, omg, state.clone())?;
    register_status_api(lua, omg, state.clone())?;
    register_quick_input_api(lua, omg, state)?;
    Ok(())
}

// MARK: - Declarative `omg.ui.*` Builders

fn register_declarative_ui_builders(
    lua: &Lua,
    ui: &Table,
    state: Rc<RuntimeState>,
) -> mlua::Result<()> {
    // omg.ui.section{ title?, collapsible?, collapsed?, children? } (also supports array elements)
    let st = state.clone();
    ui.set(
        "section",
        lua.create_function(move |lua, val: Value| -> mlua::Result<MultiValue> {
            match parse_section_node(lua, val) {
                Ok(node) => node_to_lua_multi(lua, &node),
                Err(msg) => builder_err(lua, &st, msg),
            }
        })?,
    )?;

    // omg.ui.text(str | { text, style?, tone? })
    let st = state.clone();
    ui.set(
        "text",
        lua.create_function(move |lua, val: Value| -> mlua::Result<MultiValue> {
            match parse_text_node(val) {
                Ok(node) => node_to_lua_multi(lua, &node),
                Err(msg) => builder_err(lua, &st, msg),
            }
        })?,
    )?;

    // omg.ui.markdown(str | { markdown | text })
    let st = state.clone();
    ui.set(
        "markdown",
        lua.create_function(move |lua, val: Value| -> mlua::Result<MultiValue> {
            match parse_markdown_node(val) {
                Ok(node) => node_to_lua_multi(lua, &node),
                Err(msg) => builder_err(lua, &st, msg),
            }
        })?,
    )?;

    // omg.ui.fields{ items = {...} } or omg.ui.fields{ { label, value, ... }, ... }
    let st = state.clone();
    ui.set(
        "fields",
        lua.create_function(move |lua, val: Value| -> mlua::Result<MultiValue> {
            match parse_fields_node(val) {
                Ok(node) => node_to_lua_multi(lua, &node),
                Err(msg) => builder_err(lua, &st, msg),
            }
        })?,
    )?;

    // omg.ui.list{ items = {...} } or omg.ui.list{ { id, title, ... }, ... }
    let st = state.clone();
    ui.set(
        "list",
        lua.create_function(move |lua, val: Value| -> mlua::Result<MultiValue> {
            match parse_list_node(lua, val) {
                Ok(node) => node_to_lua_multi(lua, &node),
                Err(msg) => builder_err(lua, &st, msg),
            }
        })?,
    )?;

    // omg.ui.button{ title, action, icon?, role?, disabled?, payload? }
    let st = state.clone();
    ui.set(
        "button",
        lua.create_function(move |lua, val: Value| -> mlua::Result<MultiValue> {
            match parse_button_node(lua, val) {
                Ok(node) => node_to_lua_multi(lua, &node),
                Err(msg) => builder_err(lua, &st, msg),
            }
        })?,
    )?;

    // omg.ui.toggle{ title, value, action, disabled? }
    let st = state.clone();
    ui.set(
        "toggle",
        lua.create_function(move |lua, val: Value| -> mlua::Result<MultiValue> {
            match parse_toggle_node(val) {
                Ok(node) => node_to_lua_multi(lua, &node),
                Err(msg) => builder_err(lua, &st, msg),
            }
        })?,
    )?;

    // omg.ui.progress{ label?, value?, total? }
    let st = state.clone();
    ui.set(
        "progress",
        lua.create_function(move |lua, val: Option<Value>| -> mlua::Result<MultiValue> {
            match parse_progress_node(val) {
                Ok(node) => node_to_lua_multi(lua, &node),
                Err(msg) => builder_err(lua, &st, msg),
            }
        })?,
    )?;

    // omg.ui.separator()
    ui.set(
        "separator",
        lua.create_function(|lua, ()| -> mlua::Result<MultiValue> {
            node_to_lua_multi(lua, &InspectorNode::Separator)
        })?,
    )?;

    // omg.ui.empty{ title, message?, icon? }
    let st = state;
    ui.set(
        "empty",
        lua.create_function(move |lua, val: Value| -> mlua::Result<MultiValue> {
            match parse_empty_node(val) {
                Ok(node) => node_to_lua_multi(lua, &node),
                Err(msg) => builder_err(lua, &st, msg),
            }
        })?,
    )?;

    Ok(())
}

fn builder_err(lua: &Lua, state: &RuntimeState, msg: String) -> mlua::Result<MultiValue> {
    if state.mode == RuntimeMode::Check {
        state.record_diagnostic(caller_location(lua), msg.clone());
    }
    make_lua_error(lua, "invalid_params", msg)
}

fn node_to_lua_multi(lua: &Lua, node: &InspectorNode) -> mlua::Result<MultiValue> {
    if let Err(msg) = node.validate() {
        return make_lua_error(lua, "invalid_params", msg);
    }
    let val = lua.to_value(node)?;
    Ok(MultiValue::from_vec(vec![val]))
}

fn parse_section_node(lua: &Lua, val: Value) -> Result<InspectorNode, String> {
    let Value::Table(tbl) = val else {
        return Err("omg.ui.section expects a table argument".to_owned());
    };
    let title = opt_string(&tbl, "title", "omg.ui.section")?;
    let collapsible = opt_bool(&tbl, "collapsible", false, "omg.ui.section")?;
    let collapsed = opt_bool(&tbl, "collapsed", false, "omg.ui.section")?;

    let mut children = Vec::new();
    match tbl.get::<Value>("children").map_err(|e| e.to_string())? {
        Value::Nil => {
            for item in tbl.sequence_values::<Value>() {
                let v = item.map_err(|e| e.to_string())?;
                let child: InspectorNode = lua
                    .from_value(v)
                    .map_err(|e| format!("omg.ui.section invalid child node: {e}"))?;
                children.push(child);
            }
        }
        Value::Table(ch_tbl) => {
            for item in ch_tbl.sequence_values::<Value>() {
                let v = item.map_err(|e| e.to_string())?;
                let child: InspectorNode = lua
                    .from_value(v)
                    .map_err(|e| format!("omg.ui.section invalid child node: {e}"))?;
                children.push(child);
            }
        }
        _ => return Err("omg.ui.section `children` must be a table".to_owned()),
    }

    let node = InspectorNode::Section {
        title,
        collapsible,
        collapsed,
        children,
    };
    node.validate()?;
    Ok(node)
}

fn parse_text_node(val: Value) -> Result<InspectorNode, String> {
    let node = match val {
        Value::String(s) => InspectorNode::Text {
            text: s.to_str().map_err(|e| e.to_string())?.to_owned(),
            style: InspectorTextStyle::Body,
            tone: InspectorTextTone::Default,
        },
        Value::Table(tbl) => {
            let text = req_string(&tbl, "text", "omg.ui.text")?;
            let style = match opt_string(&tbl, "style", "omg.ui.text")? {
                None => InspectorTextStyle::Body,
                Some(s) => match s.as_str() {
                    "body" => InspectorTextStyle::Body,
                    "caption" => InspectorTextStyle::Caption,
                    "headline" => InspectorTextStyle::Headline,
                    "monospaced" => InspectorTextStyle::Monospaced,
                    other => {
                        return Err(format!(
                            "omg.ui.text invalid `style` `{other}` (expected body|caption|headline|monospaced)"
                        ));
                    }
                },
            };
            let tone = match opt_string(&tbl, "tone", "omg.ui.text")? {
                None => InspectorTextTone::Default,
                Some(s) => match s.as_str() {
                    "default" => InspectorTextTone::Default,
                    "secondary" => InspectorTextTone::Secondary,
                    "accent" => InspectorTextTone::Accent,
                    "success" => InspectorTextTone::Success,
                    "warning" => InspectorTextTone::Warning,
                    "error" => InspectorTextTone::Error,
                    other => {
                        return Err(format!(
                            "omg.ui.text invalid `tone` `{other}` (expected default|secondary|accent|success|warning|error)"
                        ));
                    }
                },
            };
            InspectorNode::Text { text, style, tone }
        }
        _ => {
            return Err("omg.ui.text expects a string or table `{text, style?, tone?}`".to_owned())
        }
    };
    node.validate()?;
    Ok(node)
}

fn parse_markdown_node(val: Value) -> Result<InspectorNode, String> {
    let markdown = match val {
        Value::String(s) => s.to_str().map_err(|e| e.to_string())?.to_owned(),
        Value::Table(tbl) => match tbl.get::<Value>("markdown").map_err(|e| e.to_string())? {
            Value::String(s) => s.to_str().map_err(|e| e.to_string())?.to_owned(),
            Value::Nil => req_string(&tbl, "text", "omg.ui.markdown")?,
            _ => return Err("omg.ui.markdown `markdown` must be a string".to_owned()),
        },
        _ => return Err("omg.ui.markdown expects a string or table `{markdown}`".to_owned()),
    };
    let node = InspectorNode::Markdown { markdown };
    node.validate()?;
    Ok(node)
}

fn parse_fields_node(val: Value) -> Result<InspectorNode, String> {
    let Value::Table(tbl) = val else {
        return Err("omg.ui.fields expects a table argument".to_owned());
    };
    let items_tbl = match tbl.get::<Value>("items").map_err(|e| e.to_string())? {
        Value::Table(t) => t,
        Value::Nil => tbl,
        _ => return Err("omg.ui.fields `items` must be a table".to_owned()),
    };
    let mut items = Vec::new();
    for entry in items_tbl.sequence_values::<Value>() {
        let Value::Table(row) = entry.map_err(|e| e.to_string())? else {
            return Err("omg.ui.fields items must be tables `{label, value, ...}`".to_owned());
        };
        let id = opt_string(&row, "id", "omg.ui.fields")?;
        let label = req_string(&row, "label", "omg.ui.fields")?;
        let value = match row.get::<Value>("value").map_err(|e| e.to_string())? {
            Value::String(s) => s.to_str().map_err(|e| e.to_string())?.to_owned(),
            Value::Integer(n) => n.to_string(),
            Value::Number(n) => n.to_string(),
            Value::Boolean(b) => b.to_string(),
            _ => return Err("omg.ui.fields item `value` must be a string or scalar".to_owned()),
        };
        let monospaced = opt_bool(&row, "monospaced", false, "omg.ui.fields")?;
        items.push(InspectorFieldItem {
            id,
            label,
            value,
            monospaced,
        });
    }
    let node = InspectorNode::Fields { items };
    node.validate()?;
    Ok(node)
}

fn parse_list_node(lua: &Lua, val: Value) -> Result<InspectorNode, String> {
    let Value::Table(tbl) = val else {
        return Err("omg.ui.list expects a table argument".to_owned());
    };
    let items_tbl = match tbl.get::<Value>("items").map_err(|e| e.to_string())? {
        Value::Table(t) => t,
        Value::Nil => tbl,
        _ => return Err("omg.ui.list `items` must be a table".to_owned()),
    };
    let mut items = Vec::new();
    for entry in items_tbl.sequence_values::<Value>() {
        let Value::Table(row) = entry.map_err(|e| e.to_string())? else {
            return Err("omg.ui.list items must be tables `{id, title, ...}`".to_owned());
        };
        let id = req_non_empty_string(&row, "id", "omg.ui.list")?;
        let title = req_string(&row, "title", "omg.ui.list")?;
        let subtitle = opt_string(&row, "subtitle", "omg.ui.list")?;
        let icon = opt_string(&row, "icon", "omg.ui.list")?;
        let badge = opt_string(&row, "badge", "omg.ui.list")?;
        let action = opt_string(&row, "action", "omg.ui.list")?;

        let mut actions = Vec::new();
        match row.get::<Value>("actions").map_err(|e| e.to_string())? {
            Value::Nil => {}
            Value::Table(act_tbl) => {
                for a in act_tbl.sequence_values::<Value>() {
                    match a.map_err(|e| e.to_string())? {
                        Value::String(s) => {
                            let id_str = s.to_str().map_err(|e| e.to_string())?.to_owned();
                            if id_str.is_empty() {
                                return Err("omg.ui.list row action id cannot be empty".to_owned());
                            }
                            actions.push(InspectorRowAction {
                                title: id_str.clone(),
                                id: id_str,
                                icon: None,
                                role: InspectorActionRole::Default,
                                payload: None,
                            });
                        }
                        Value::Table(at) => {
                            let aid = req_non_empty_string(&at, "id", "omg.ui.list action")?;
                            let atitle = opt_string(&at, "title", "omg.ui.list action")?
                                .unwrap_or_else(|| aid.clone());
                            let aicon = opt_string(&at, "icon", "omg.ui.list action")?;
                            let arole = parse_action_role(&at, "omg.ui.list action")?;
                            let apayload = opt_json(lua, &at, "payload")?;
                            actions.push(InspectorRowAction {
                                id: aid,
                                title: atitle,
                                icon: aicon,
                                role: arole,
                                payload: apayload,
                            });
                        }
                        _ => {
                            return Err("omg.ui.list `actions` entries must be strings or tables"
                                .to_owned());
                        }
                    }
                }
            }
            _ => return Err("omg.ui.list `actions` must be a table".to_owned()),
        }

        items.push(InspectorListItem {
            id,
            title,
            subtitle,
            icon,
            badge,
            action,
            actions,
        });
    }
    let node = InspectorNode::List { items };
    node.validate()?;
    Ok(node)
}

fn parse_button_node(lua: &Lua, val: Value) -> Result<InspectorNode, String> {
    let Value::Table(tbl) = val else {
        return Err("omg.ui.button expects a table argument".to_owned());
    };
    let title = req_string(&tbl, "title", "omg.ui.button")?;
    let action = req_non_empty_string(&tbl, "action", "omg.ui.button")?;
    let icon = opt_string(&tbl, "icon", "omg.ui.button")?;
    let role = parse_action_role(&tbl, "omg.ui.button")?;
    let disabled = opt_bool(&tbl, "disabled", false, "omg.ui.button")?;
    let payload = opt_json(lua, &tbl, "payload")?;
    let node = InspectorNode::Button {
        title,
        action,
        icon,
        role,
        disabled,
        payload,
    };
    node.validate()?;
    Ok(node)
}

fn parse_toggle_node(val: Value) -> Result<InspectorNode, String> {
    let Value::Table(tbl) = val else {
        return Err("omg.ui.toggle expects a table argument".to_owned());
    };
    let title = req_string(&tbl, "title", "omg.ui.toggle")?;
    let value = match tbl.get::<Value>("value").map_err(|e| e.to_string())? {
        Value::Boolean(b) => b,
        _ => return Err("omg.ui.toggle requires a boolean `value`".to_owned()),
    };
    let action = req_non_empty_string(&tbl, "action", "omg.ui.toggle")?;
    let disabled = opt_bool(&tbl, "disabled", false, "omg.ui.toggle")?;
    let node = InspectorNode::Toggle {
        title,
        value,
        action,
        disabled,
    };
    node.validate()?;
    Ok(node)
}

fn parse_progress_node(val: Option<Value>) -> Result<InspectorNode, String> {
    let Some(v) = val else {
        return Ok(InspectorNode::Progress {
            label: None,
            value: None,
            total: None,
        });
    };
    if matches!(v, Value::Nil) {
        return Ok(InspectorNode::Progress {
            label: None,
            value: None,
            total: None,
        });
    }
    let Value::Table(tbl) = v else {
        return Err("omg.ui.progress expects nil or a table `{label?, value?, total?}`".to_owned());
    };
    let label = opt_string(&tbl, "label", "omg.ui.progress")?;
    let value = opt_f64(&tbl, "value", "omg.ui.progress")?;
    let total = opt_f64(&tbl, "total", "omg.ui.progress")?;
    let node = InspectorNode::Progress {
        label,
        value,
        total,
    };
    node.validate()?;
    Ok(node)
}

fn parse_empty_node(val: Value) -> Result<InspectorNode, String> {
    let Value::Table(tbl) = val else {
        return Err("omg.ui.empty expects a table `{title, message?, icon?}`".to_owned());
    };
    let title = req_string(&tbl, "title", "omg.ui.empty")?;
    let message = opt_string(&tbl, "message", "omg.ui.empty")?;
    let icon = opt_string(&tbl, "icon", "omg.ui.empty")?;
    let node = InspectorNode::Empty {
        title,
        message,
        icon,
    };
    node.validate()?;
    Ok(node)
}

// MARK: - `omg.inspector.*`

fn register_inspector_api(lua: &Lua, omg: &Table, state: Rc<RuntimeState>) -> mlua::Result<()> {
    let inspector_tbl = lua.create_table()?;

    // omg.inspector.pane{id, title, icon?, preferred_width?, minimum_width?, render = fn(ctx), on_action? = fn(ctx, action, item_id?, payload?)}
    let st_pane = state.clone();
    let pane_fn = lua.create_function(move |lua, val: Value| -> mlua::Result<MultiValue> {
        let loc = caller_location(lua);
        match st_pane.phase.get() {
            LoadPhase::Ready => {
                let msg = "omg.inspector.pane can only be called during init.lua load".to_owned();
                st_pane.record_diagnostic(loc, msg.clone());
                return make_lua_error(lua, "invalid_context", msg);
            }
            LoadPhase::RunScript => {
                let msg =
                    "omg.inspector.pane is not supported in one-shot `omg do` scripts".to_owned();
                return make_lua_error(lua, "unsupported", msg);
            }
            LoadPhase::Loading | LoadPhase::Check => {}
        }

        let Value::Table(tbl) = val else {
            let msg = "omg.inspector.pane expects a table argument".to_owned();
            st_pane.record_diagnostic(loc, msg.clone());
            return make_lua_error(lua, "invalid_params", msg);
        };

        let raw_id = match req_non_empty_string(&tbl, "id", "omg.inspector.pane") {
            Ok(id) => id,
            Err(msg) => {
                st_pane.record_diagnostic(loc, msg.clone());
                return make_lua_error(lua, "invalid_params", msg);
            }
        };
        if raw_id.chars().any(|c| c.is_whitespace()) {
            let msg = format!("omg.inspector.pane `id` `{raw_id}` must not contain whitespace");
            st_pane.record_diagnostic(loc, msg.clone());
            return make_lua_error(lua, "invalid_params", msg);
        }

        let id = match st_pane.instance_kind {
            InstanceKind::User => raw_id,
            InstanceKind::Plugin => {
                let plugin_id = st_pane
                    .instance
                    .strip_prefix("plugin:")
                    .unwrap_or(&st_pane.instance);
                let prefix = format!("{plugin_id}.");
                if raw_id.starts_with(&prefix) {
                    raw_id
                } else {
                    format!("{prefix}{raw_id}")
                }
            }
        };

        let title = match req_non_empty_string(&tbl, "title", "omg.inspector.pane") {
            Ok(t) => t,
            Err(msg) => {
                st_pane.record_diagnostic(loc, msg.clone());
                return make_lua_error(lua, "invalid_params", msg);
            }
        };

        let icon = match opt_string(&tbl, "icon", "omg.inspector.pane") {
            Ok(v) => v,
            Err(msg) => {
                st_pane.record_diagnostic(loc, msg.clone());
                return make_lua_error(lua, "invalid_params", msg);
            }
        };

        let preferred_width = match opt_positive_f64(&tbl, "preferred_width", "omg.inspector.pane")
        {
            Ok(v) => v,
            Err(msg) => {
                st_pane.record_diagnostic(loc, msg.clone());
                return make_lua_error(lua, "invalid_params", msg);
            }
        };
        let minimum_width = match opt_positive_f64(&tbl, "minimum_width", "omg.inspector.pane") {
            Ok(v) => v,
            Err(msg) => {
                st_pane.record_diagnostic(loc, msg.clone());
                return make_lua_error(lua, "invalid_params", msg);
            }
        };

        let render_fn: Function = match tbl.get::<Value>("render")? {
            Value::Function(f) => f,
            _ => {
                let msg = format!("omg.inspector.pane `{id}` requires a function `render`");
                st_pane.record_diagnostic(loc, msg.clone());
                return make_lua_error(lua, "invalid_params", msg);
            }
        };

        let on_action_fn: Option<Function> = match tbl.get::<Value>("on_action")? {
            Value::Nil => None,
            Value::Function(f) => Some(f),
            _ => {
                let msg = format!("omg.inspector.pane `{id}` `on_action` must be a function");
                st_pane.record_diagnostic(loc, msg.clone());
                return make_lua_error(lua, "invalid_params", msg);
            }
        };

        let render_key = Rc::new(lua.create_registry_value(render_fn)?);
        let on_action_key = match on_action_fn {
            Some(f) => Some(Rc::new(lua.create_registry_value(f)?)),
            None => None,
        };

        let spec = SlotInspectorRegisterParams {
            id: id.clone(),
            title,
            icon,
            preferred_width,
            minimum_width,
            generation: None,
        };

        let mut panes = st_pane.slots.inspector_panes.borrow_mut();
        if !panes.contains_key(&id) {
            st_pane
                .slots
                .inspector_pane_order
                .borrow_mut()
                .push(id.clone());
        }
        panes.insert(
            id,
            RegisteredInspectorPane {
                spec,
                render_key,
                on_action_key,
            },
        );

        Ok(MultiValue::from_vec(vec![Value::Boolean(true)]))
    })?;
    inspector_tbl.set("pane", pane_fn)?;

    // omg.inspector.refresh(id[, tab_id])
    let st_refresh = state;
    let refresh_fn =
        lua.create_async_function(move |lua, (id_val, tab_val): (Value, Option<Value>)| {
            let st = st_refresh.clone();
            async move {
                let id = match id_val {
                    Value::String(s) => {
                        let s = s.to_str()?.to_owned();
                        if s.is_empty() {
                            let msg =
                                "omg.inspector.refresh requires a non-empty string `id`".to_owned();
                            if st.mode == RuntimeMode::Check {
                                st.record_diagnostic(caller_location(&lua), msg.clone());
                            }
                            return make_lua_error(&lua, "invalid_params", msg);
                        }
                        s
                    }
                    _ => {
                        let msg =
                            "omg.inspector.refresh requires a string `id` argument".to_owned();
                        if st.mode == RuntimeMode::Check {
                            st.record_diagnostic(caller_location(&lua), msg.clone());
                        }
                        return make_lua_error(&lua, "invalid_params", msg);
                    }
                };

                let explicit_tab_id = match tab_val {
                    None | Some(Value::Nil) => None,
                    Some(Value::String(s)) => Some(s.to_str()?.to_owned()),
                    Some(_) => {
                        let msg =
                            "omg.inspector.refresh `tab_id` must be a string or nil".to_owned();
                        if st.mode == RuntimeMode::Check {
                            st.record_diagnostic(caller_location(&lua), msg.clone());
                        }
                        return make_lua_error(&lua, "invalid_params", msg);
                    }
                };

                if st.mode == RuntimeMode::Check {
                    return Ok(MultiValue::from_vec(vec![Value::Boolean(true)]));
                }
                if st.phase.get() == LoadPhase::Loading {
                    return make_lua_error(
                        &lua,
                        "invalid_context",
                        "omg.inspector.refresh cannot be called during init.lua load",
                    );
                }
                let Some(peer) = &st.peer else {
                    return make_lua_error(
                        &lua,
                        "offline",
                        "omg.inspector.refresh requires an active host connection",
                    );
                };

                let Some(render_key) = st
                    .slots
                    .inspector_panes
                    .borrow()
                    .get(&id)
                    .map(|p| p.render_key.clone())
                else {
                    return make_lua_error(
                        &lua,
                        "not_found",
                        format!("unknown inspector pane `{id}`"),
                    );
                };

                let targets: Vec<Option<String>> = if let Some(tid) = explicit_tab_id {
                    vec![Some(tid)]
                } else {
                    st.slots
                        .visible_tabs
                        .borrow()
                        .get(&id)
                        .map(|set| set.iter().cloned().collect())
                        .unwrap_or_default()
                };

                // Lazy: if not visible for any tab and no explicit tab_id given, skip computation.
                for tab_id in targets {
                    let ctx_json = st
                        .slots
                        .last_visibility_ctx
                        .borrow()
                        .get(&(id.clone(), tab_id.clone()))
                        .cloned();
                    if let Err(err) = render_and_push_inspector_update(
                        &lua,
                        peer,
                        &st,
                        &id,
                        tab_id,
                        ctx_json,
                        &render_key,
                    )
                    .await
                    {
                        return make_lua_error(&lua, "operation_failed", err);
                    }
                }

                Ok(MultiValue::from_vec(vec![Value::Boolean(true)]))
            }
        })?;
    inspector_tbl.set("refresh", refresh_fn)?;

    omg.set("inspector", inspector_tbl)?;
    Ok(())
}

/// Handle host->client `slot.inspector.visibility` notification.
pub fn dispatch_inspector_visibility(
    lua: &Lua,
    peer: &RpcPeer,
    state: &Rc<RuntimeState>,
    vis: SlotInspectorVisibilityParams,
) {
    let pane_id = vis.pane_id;
    let tab_id = vis.tab_id;

    if !vis.visible {
        let mut map = state.slots.visible_tabs.borrow_mut();
        if let Some(set) = map.get_mut(&pane_id) {
            set.remove(&tab_id);
        }
        return;
    }

    state
        .slots
        .visible_tabs
        .borrow_mut()
        .entry(pane_id.clone())
        .or_default()
        .insert(tab_id.clone());

    if let Some(ctx) = &vis.ctx {
        state
            .slots
            .last_visibility_ctx
            .borrow_mut()
            .insert((pane_id.clone(), tab_id.clone()), ctx.clone());
    }

    let Some(render_key) = state
        .slots
        .inspector_panes
        .borrow()
        .get(&pane_id)
        .map(|p| p.render_key.clone())
    else {
        eprintln!(
            "[omg-lua:{}][warn] slot.inspector.visibility for unknown pane `{pane_id}`",
            state.instance
        );
        return;
    };

    let lua_c = lua.clone();
    let peer_c = peer.clone();
    let state_c = state.clone();
    let ctx_json = vis.ctx;

    state.inc_active_tasks();
    tokio::task::spawn_local(async move {
        if let Err(err) = render_and_push_inspector_update(
            &lua_c,
            &peer_c,
            &state_c,
            &pane_id,
            tab_id,
            ctx_json,
            &render_key,
        )
        .await
        {
            eprintln!(
                "[omg-lua:{}][error] inspector `{pane_id}` render failed: {err}",
                state_c.instance
            );
        }
        state_c.dec_active_tasks();
    });
}

async fn render_and_push_inspector_update(
    lua: &Lua,
    peer: &RpcPeer,
    state: &Rc<RuntimeState>,
    pane_id: &str,
    tab_id: Option<String>,
    ctx_opt: Option<JsonValue>,
    render_key: &Rc<RegistryKey>,
) -> Result<(), String> {
    let mut ctx_json = ctx_opt.unwrap_or_else(|| json!({}));
    if let Some(obj) = ctx_json.as_object_mut() {
        obj.entry("origin".to_owned())
            .or_insert_with(|| JsonValue::String("inspector".to_owned()));
        obj.entry("pane_id".to_owned())
            .or_insert_with(|| JsonValue::String(pane_id.to_owned()));
        if let Some(ref tid) = tab_id {
            obj.entry("tab_id".to_owned())
                .or_insert_with(|| JsonValue::String(tid.clone()));
        }
    }

    let ctx_val = lua
        .to_value(&ctx_json)
        .map_err(|e| format!("failed to build render ctx: {e}"))?;
    let mut call_args = MultiValue::new();
    call_args.push_back(ctx_val);

    let task = state.exec_ctx.new_task(TaskKind::Event);
    let res = run_lua_func_async(lua, &state.exec_ctx, &task, render_key, call_args).await;
    task.mark_finished();

    let rendered_val = match res {
        Ok(Value::Nil) => return Ok(()),
        Ok(v) => v,
        Err(err) => return Err(err.to_string()),
    };

    let content: InspectorNode = lua
        .from_value(rendered_val)
        .map_err(|e| format!("render() must return a valid InspectorNode: {e}"))?;
    content.validate()?;

    let revision = state.slots.next_inspector_revision(pane_id);
    let params = SlotInspectorUpdateParams {
        pane_id: pane_id.to_owned(),
        tab_id,
        content,
        revision,
        ttl_ms: None,
    };
    let params_val =
        serde_json::to_value(params).map_err(|e| format!("encode slot.inspector.update: {e}"))?;
    peer.call(method::SLOT_INSPECTOR_UPDATE, Some(params_val))
        .await
        .map_err(|e| format!("slot.inspector.update failed ({}): {}", e.code, e.message))?;
    Ok(())
}

/// Handle host->client `slot.inspector.action` notification in a budgeted coroutine task.
pub fn dispatch_inspector_action(
    lua: &Lua,
    peer: &RpcPeer,
    state: &Rc<RuntimeState>,
    act: SlotInspectorActionParams,
) {
    let on_action_key = state
        .slots
        .inspector_panes
        .borrow()
        .get(&act.pane_id)
        .and_then(|p| p.on_action_key.clone());

    let Some(fn_key) = on_action_key else {
        return;
    };

    let task = state.exec_ctx.new_task(TaskKind::Action);
    let budget = state.exec_ctx.action_wall_budget.get();
    crate::sandbox::spawn_budget_watchdog(task.clone(), budget);

    let lua_c = lua.clone();
    let peer_c = peer.clone();
    let state_c = state.clone();

    let mut ctx_json = act.ctx.unwrap_or_else(|| json!({}));
    if let Some(obj) = ctx_json.as_object_mut() {
        obj.entry("origin".to_owned())
            .or_insert_with(|| JsonValue::String("inspector".to_owned()));
        obj.entry("pane_id".to_owned())
            .or_insert_with(|| JsonValue::String(act.pane_id.clone()));
        if let Some(ref tid) = act.tab_id {
            obj.entry("tab_id".to_owned())
                .or_insert_with(|| JsonValue::String(tid.clone()));
        }
    }

    let pane_id = act.pane_id;
    let action_name = act.action;
    let item_id = act.item_id;
    let payload = act.payload;

    state.inc_active_tasks();
    tokio::task::spawn_local(async move {
        let ctx_val = lua_c.to_value(&ctx_json).unwrap_or(Value::Nil);
        let action_val = lua_c
            .create_string(&action_name)
            .map(Value::String)
            .unwrap_or(Value::Nil);
        let item_val = match item_id {
            Some(ref id) => lua_c
                .create_string(id)
                .map(Value::String)
                .unwrap_or(Value::Nil),
            None => Value::Nil,
        };
        let payload_val = match payload {
            Some(ref p) => lua_c.to_value(p).unwrap_or(Value::Nil),
            None => Value::Nil,
        };

        let mut call_args = MultiValue::new();
        call_args.push_back(ctx_val);
        call_args.push_back(action_val);
        call_args.push_back(item_val);
        call_args.push_back(payload_val);

        let res = run_lua_func_async(&lua_c, &state_c.exec_ctx, &task, &fn_key, call_args).await;
        task.mark_finished();
        if task.is_cancelled() {
            if let Some(in_flight_id) = task.take_in_flight_rpc() {
                peer_c.cancel_outbound(in_flight_id);
            }
            let reason = task
                .cancel_reason()
                .unwrap_or_else(|| "cancelled".to_owned());
            eprintln!(
                "[omg-lua:{}][warn] inspector `{pane_id}` action `{action_name}` aborted: {reason}",
                state_c.instance
            );
        } else if let Err(err) = res {
            eprintln!(
                "[omg-lua:{}][error] inspector `{pane_id}` action `{action_name}` failed: {err}",
                state_c.instance
            );
        }
        state_c.dec_active_tasks();
    });
}

// MARK: - `omg.tab.*`

fn register_tab_api(lua: &Lua, omg: &Table, state: Rc<RuntimeState>) -> mlua::Result<()> {
    let tab_tbl = match omg.get::<Value>("tab")? {
        Value::Table(t) => t,
        _ => {
            let t = lua.create_table()?;
            omg.set("tab", t.clone())?;
            t
        }
    };

    // omg.tab.decorate{tab_id, revision?, ttl?, ttl_ms?, icon?, badge?, subtitle?, tooltip?}
    let st_dec = state.clone();
    let decorate_fn = lua.create_async_function(move |lua, val: Value| {
        let st = st_dec.clone();
        async move {
            let params = match parse_tab_decorate(val, &st) {
                Ok(p) => p,
                Err(msg) => {
                    if st.mode == RuntimeMode::Check {
                        st.record_diagnostic(caller_location(&lua), msg.clone());
                    }
                    return make_lua_error(&lua, "invalid_params", msg);
                }
            };

            if st.mode == RuntimeMode::Check {
                return Ok(MultiValue::from_vec(vec![Value::Boolean(true)]));
            }
            if st.phase.get() == LoadPhase::Loading {
                return make_lua_error(
                    &lua,
                    "invalid_context",
                    "omg.tab.decorate cannot be called during init.lua load",
                );
            }
            let Some(peer) = &st.peer else {
                return make_lua_error(
                    &lua,
                    "offline",
                    "omg.tab.decorate requires an active host connection",
                );
            };
            let json_params = serde_json::to_value(params).unwrap_or_else(|_| json!({}));
            match peer
                .call(method::SLOT_TAB_DECORATE, Some(json_params))
                .await
            {
                Ok(res) => Ok(MultiValue::from_vec(vec![lua.to_value(&res)?])),
                Err(err) => rpc_err_to_lua(&lua, &err),
            }
        }
    })?;
    tab_tbl.set("decorate", decorate_fn)?;

    // omg.tab.clear{tab_id?} or omg.tab.clear(tab_id?)
    let st_clr = state.clone();
    let clear_fn = lua.create_async_function(move |lua, val: Option<Value>| {
        let st = st_clr.clone();
        async move {
            let tab_id = match val {
                None | Some(Value::Nil) => None,
                Some(Value::String(s)) => {
                    let id = s.to_str()?.to_owned();
                    if id.is_empty() {
                        let msg = "omg.tab.clear `tab_id` must not be empty".to_owned();
                        if st.mode == RuntimeMode::Check {
                            st.record_diagnostic(caller_location(&lua), msg.clone());
                        }
                        return make_lua_error(&lua, "invalid_params", msg);
                    }
                    Some(id)
                }
                Some(Value::Table(tbl)) => match opt_string(&tbl, "tab_id", "omg.tab.clear") {
                    Ok(Some(id)) if id.is_empty() => {
                        let msg = "omg.tab.clear `tab_id` must not be empty".to_owned();
                        if st.mode == RuntimeMode::Check {
                            st.record_diagnostic(caller_location(&lua), msg.clone());
                        }
                        return make_lua_error(&lua, "invalid_params", msg);
                    }
                    Ok(v) => v,
                    Err(msg) => {
                        if st.mode == RuntimeMode::Check {
                            st.record_diagnostic(caller_location(&lua), msg.clone());
                        }
                        return make_lua_error(&lua, "invalid_params", msg);
                    }
                },
                Some(_) => {
                    let msg = "omg.tab.clear expects nil, a string, or `{tab_id?}`".to_owned();
                    if st.mode == RuntimeMode::Check {
                        st.record_diagnostic(caller_location(&lua), msg.clone());
                    }
                    return make_lua_error(&lua, "invalid_params", msg);
                }
            };

            if st.mode == RuntimeMode::Check {
                return Ok(MultiValue::from_vec(vec![Value::Boolean(true)]));
            }
            if st.phase.get() == LoadPhase::Loading {
                return make_lua_error(
                    &lua,
                    "invalid_context",
                    "omg.tab.clear cannot be called during init.lua load",
                );
            }
            let Some(peer) = &st.peer else {
                return make_lua_error(
                    &lua,
                    "offline",
                    "omg.tab.clear requires an active host connection",
                );
            };
            let params =
                serde_json::to_value(SlotTabClearParams { tab_id }).unwrap_or_else(|_| json!({}));
            match peer.call(method::SLOT_TAB_CLEAR, Some(params)).await {
                Ok(res) => Ok(MultiValue::from_vec(vec![lua.to_value(&res)?])),
                Err(err) => rpc_err_to_lua(&lua, &err),
            }
        }
    })?;
    tab_tbl.set("clear", clear_fn)?;

    // omg.tab.menu{items=[{id, title, action, icon?, args?}]}
    let st_menu = state;
    let menu_fn = lua.create_async_function(move |lua, val: Value| {
        let st = st_menu.clone();
        async move {
            let items = match parse_tab_menu_items(&lua, val) {
                Ok(items) => items,
                Err(msg) => {
                    if st.mode == RuntimeMode::Check || st.phase.get() == LoadPhase::Loading {
                        st.record_diagnostic(caller_location(&lua), msg.clone());
                    }
                    return make_lua_error(&lua, "invalid_params", msg);
                }
            };

            if st.mode == RuntimeMode::Check {
                *st.slots.staged_tab_menu.borrow_mut() = Some(items);
                return Ok(MultiValue::from_vec(vec![Value::Boolean(true)]));
            }
            if st.phase.get() == LoadPhase::Loading {
                *st.slots.staged_tab_menu.borrow_mut() = Some(items);
                return Ok(MultiValue::from_vec(vec![Value::Boolean(true)]));
            }
            let Some(peer) = &st.peer else {
                return make_lua_error(
                    &lua,
                    "offline",
                    "omg.tab.menu requires an active host connection",
                );
            };
            let params = serde_json::to_value(SlotTabMenuParams {
                items,
                generation: None,
            })
            .unwrap_or_else(|_| json!({}));
            match peer.call(method::SLOT_TAB_MENU, Some(params)).await {
                Ok(res) => Ok(MultiValue::from_vec(vec![lua.to_value(&res)?])),
                Err(err) => rpc_err_to_lua(&lua, &err),
            }
        }
    })?;
    tab_tbl.set("menu", menu_fn)?;

    Ok(())
}

fn parse_tab_decorate(val: Value, state: &RuntimeState) -> Result<SlotTabDecorateParams, String> {
    let Value::Table(tbl) = val else {
        return Err("omg.tab.decorate expects a table argument".to_owned());
    };
    let tab_id = req_non_empty_string(&tbl, "tab_id", "omg.tab.decorate")?;
    let revision = match opt_u64(&tbl, "revision", "omg.tab.decorate")? {
        Some(r) => r,
        None => state.slots.next_tab_revision(&tab_id),
    };
    let ttl_ms = parse_ttl_ms(&tbl, "omg.tab.decorate")?;
    let icon = opt_string(&tbl, "icon", "omg.tab.decorate")?;
    let badge = opt_string(&tbl, "badge", "omg.tab.decorate")?;
    let subtitle = opt_string(&tbl, "subtitle", "omg.tab.decorate")?;
    let tooltip = opt_string(&tbl, "tooltip", "omg.tab.decorate")?;

    Ok(SlotTabDecorateParams {
        tab_id,
        revision,
        ttl_ms,
        icon,
        badge,
        subtitle,
        tooltip,
    })
}

fn parse_tab_menu_items(lua: &Lua, val: Value) -> Result<Vec<TabMenuItem>, String> {
    let Value::Table(tbl) = val else {
        return Err("omg.tab.menu expects a table `{items = {...}}`".to_owned());
    };
    let items_tbl = match tbl.get::<Value>("items").map_err(|e| e.to_string())? {
        Value::Table(t) => t,
        Value::Nil => tbl,
        _ => return Err("omg.tab.menu `items` must be a table".to_owned()),
    };
    let mut items = Vec::new();
    for entry in items_tbl.sequence_values::<Value>() {
        let Value::Table(row) = entry.map_err(|e| e.to_string())? else {
            return Err("omg.tab.menu items must be tables `{id, title, action}`".to_owned());
        };
        let id = req_non_empty_string(&row, "id", "omg.tab.menu")?;
        let title = req_non_empty_string(&row, "title", "omg.tab.menu")?;
        let action = req_non_empty_string(&row, "action", "omg.tab.menu")?;
        let icon = opt_string(&row, "icon", "omg.tab.menu")?;
        let args = opt_json(lua, &row, "args")?;
        items.push(TabMenuItem {
            id,
            title,
            action,
            icon,
            args,
        });
    }
    Ok(items)
}

// MARK: - `omg.status.*`

fn register_status_api(lua: &Lua, omg: &Table, state: Rc<RuntimeState>) -> mlua::Result<()> {
    let status_tbl = lua.create_table()?;

    // omg.status.set{pane_id, state, message?, revision?, ttl?, ttl_ms?}
    let st_set = state.clone();
    let set_fn = lua.create_async_function(move |lua, val: Value| {
        let st = st_set.clone();
        async move {
            let params = match parse_status_set(val, &st) {
                Ok(p) => p,
                Err(msg) => {
                    if st.mode == RuntimeMode::Check {
                        st.record_diagnostic(caller_location(&lua), msg.clone());
                    }
                    return make_lua_error(&lua, "invalid_params", msg);
                }
            };

            if st.mode == RuntimeMode::Check {
                return Ok(MultiValue::from_vec(vec![Value::Boolean(true)]));
            }
            if st.phase.get() == LoadPhase::Loading {
                return make_lua_error(
                    &lua,
                    "invalid_context",
                    "omg.status.set cannot be called during init.lua load",
                );
            }
            let Some(peer) = &st.peer else {
                return make_lua_error(
                    &lua,
                    "offline",
                    "omg.status.set requires an active host connection",
                );
            };
            let json_params = serde_json::to_value(params).unwrap_or_else(|_| json!({}));
            match peer.call(method::SLOT_STATUS_SET, Some(json_params)).await {
                Ok(res) => Ok(MultiValue::from_vec(vec![lua.to_value(&res)?])),
                Err(err) => rpc_err_to_lua(&lua, &err),
            }
        }
    })?;
    status_tbl.set("set", set_fn)?;

    // omg.status.clear{pane_id} or omg.status.clear(pane_id)
    let st_clr = state;
    let clear_fn = lua.create_async_function(move |lua, val: Value| {
        let st = st_clr.clone();
        async move {
            let pane_id = match val {
                Value::String(s) => {
                    let id = s.to_str()?.to_owned();
                    if id.is_empty() {
                        let msg = "omg.status.clear `pane_id` must not be empty".to_owned();
                        if st.mode == RuntimeMode::Check {
                            st.record_diagnostic(caller_location(&lua), msg.clone());
                        }
                        return make_lua_error(&lua, "invalid_params", msg);
                    }
                    id
                }
                Value::Table(tbl) => {
                    match req_non_empty_string(&tbl, "pane_id", "omg.status.clear") {
                        Ok(id) => id,
                        Err(msg) => {
                            if st.mode == RuntimeMode::Check {
                                st.record_diagnostic(caller_location(&lua), msg.clone());
                            }
                            return make_lua_error(&lua, "invalid_params", msg);
                        }
                    }
                }
                _ => {
                    let msg = "omg.status.clear expects `{pane_id}` or a pane_id string".to_owned();
                    if st.mode == RuntimeMode::Check {
                        st.record_diagnostic(caller_location(&lua), msg.clone());
                    }
                    return make_lua_error(&lua, "invalid_params", msg);
                }
            };

            if st.mode == RuntimeMode::Check {
                return Ok(MultiValue::from_vec(vec![Value::Boolean(true)]));
            }
            if st.phase.get() == LoadPhase::Loading {
                return make_lua_error(
                    &lua,
                    "invalid_context",
                    "omg.status.clear cannot be called during init.lua load",
                );
            }
            let Some(peer) = &st.peer else {
                return make_lua_error(
                    &lua,
                    "offline",
                    "omg.status.clear requires an active host connection",
                );
            };
            let params = serde_json::to_value(SlotStatusClearParams { pane_id })
                .unwrap_or_else(|_| json!({}));
            match peer.call(method::SLOT_STATUS_CLEAR, Some(params)).await {
                Ok(res) => Ok(MultiValue::from_vec(vec![lua.to_value(&res)?])),
                Err(err) => rpc_err_to_lua(&lua, &err),
            }
        }
    })?;
    status_tbl.set("clear", clear_fn)?;

    omg.set("status", status_tbl)?;
    Ok(())
}

fn parse_status_set(val: Value, state: &RuntimeState) -> Result<SlotStatusSetParams, String> {
    let Value::Table(tbl) = val else {
        return Err("omg.status.set expects a table argument".to_owned());
    };
    let pane_id = req_non_empty_string(&tbl, "pane_id", "omg.status.set")?;
    let state_str = req_non_empty_string(&tbl, "state", "omg.status.set")?;
    let activity_state = match state_str.as_str() {
        "idle" => AgentActivityState::Idle,
        "working" => AgentActivityState::Working,
        "done" => AgentActivityState::Done,
        "needsAttention" => AgentActivityState::NeedsAttention,
        "error" => AgentActivityState::Error,
        other => {
            return Err(format!(
                "omg.status.set invalid `state` `{other}` (expected idle|working|done|needsAttention|error)"
            ));
        }
    };
    let message = opt_string(&tbl, "message", "omg.status.set")?;
    let revision = match opt_u64(&tbl, "revision", "omg.status.set")? {
        Some(r) => Some(r),
        None => Some(state.slots.next_status_revision(&pane_id)),
    };
    let ttl_ms = parse_ttl_ms(&tbl, "omg.status.set")?;

    Ok(SlotStatusSetParams {
        pane_id,
        state: activity_state,
        message,
        revision,
        ttl_ms,
    })
}

// MARK: - `omg.quick_input.*`

fn register_quick_input_api(lua: &Lua, omg: &Table, state: Rc<RuntimeState>) -> mlua::Result<()> {
    let qi_tbl = lua.create_table()?;

    // omg.quick_input.toggle()
    let st_toggle = state.clone();
    let toggle_fn = lua.create_async_function(move |lua, ()| {
        let st = st_toggle.clone();
        async move {
            if st.mode == RuntimeMode::Check {
                return Ok(MultiValue::from_vec(vec![Value::Boolean(true)]));
            }
            if st.phase.get() == LoadPhase::Loading {
                return make_lua_error(
                    &lua,
                    "invalid_context",
                    "omg.quick_input.toggle cannot be called during init.lua load",
                );
            }
            let Some(peer) = &st.peer else {
                return make_lua_error(
                    &lua,
                    "offline",
                    "omg.quick_input.toggle requires an active host connection",
                );
            };
            match peer
                .call(
                    method::ACTION_INVOKE,
                    Some(json!({ "name": "quick_input.toggle" })),
                )
                .await
            {
                Ok(res) => Ok(MultiValue::from_vec(vec![lua.to_value(&res)?])),
                Err(err) => rpc_err_to_lua(&lua, &err),
            }
        }
    })?;
    qi_tbl.set("toggle", toggle_fn)?;

    // omg.quick_input.insert{text, pane_id?, replace?} or omg.quick_input.insert(text)
    let st_insert = state;
    let insert_fn = lua.create_async_function(move |lua, val: Value| {
        let st = st_insert.clone();
        async move {
            let params = match parse_quick_input_insert(val) {
                Ok(p) => p,
                Err(msg) => {
                    if st.mode == RuntimeMode::Check {
                        st.record_diagnostic(caller_location(&lua), msg.clone());
                    }
                    return make_lua_error(&lua, "invalid_params", msg);
                }
            };

            if st.mode == RuntimeMode::Check {
                return Ok(MultiValue::from_vec(vec![Value::Boolean(true)]));
            }
            if st.phase.get() == LoadPhase::Loading {
                return make_lua_error(
                    &lua,
                    "invalid_context",
                    "omg.quick_input.insert cannot be called during init.lua load",
                );
            }
            let Some(peer) = &st.peer else {
                return make_lua_error(
                    &lua,
                    "offline",
                    "omg.quick_input.insert requires an active host connection",
                );
            };
            let json_params = serde_json::to_value(params).unwrap_or_else(|_| json!({}));
            match peer
                .call(method::QUICK_INPUT_INSERT, Some(json_params))
                .await
            {
                Ok(res) => Ok(MultiValue::from_vec(vec![lua.to_value(&res)?])),
                Err(err) => rpc_err_to_lua(&lua, &err),
            }
        }
    })?;
    qi_tbl.set("insert", insert_fn)?;

    omg.set("quick_input", qi_tbl)?;
    Ok(())
}

fn parse_quick_input_insert(val: Value) -> Result<QuickInputInsertParams, String> {
    match val {
        Value::String(s) => Ok(QuickInputInsertParams {
            text: s.to_str().map_err(|e| e.to_string())?.to_owned(),
            pane_id: None,
            replace: false,
        }),
        Value::Table(tbl) => {
            let text = req_string(&tbl, "text", "omg.quick_input.insert")?;
            let pane_id = opt_string(&tbl, "pane_id", "omg.quick_input.insert")?;
            if let Some(ref pid) = pane_id {
                if pid.is_empty() {
                    return Err("omg.quick_input.insert `pane_id` must not be empty".to_owned());
                }
            }
            let replace = opt_bool(&tbl, "replace", false, "omg.quick_input.insert")?;
            Ok(QuickInputInsertParams {
                text,
                pane_id,
                replace,
            })
        }
        _ => Err(
            "omg.quick_input.insert expects `{text, pane_id?, replace?}` or a string".to_owned(),
        ),
    }
}

// MARK: - Helpers

fn req_string(tbl: &Table, key: &str, ctx: &str) -> Result<String, String> {
    match tbl.get::<Value>(key).map_err(|e| e.to_string())? {
        Value::String(s) => Ok(s.to_str().map_err(|e| e.to_string())?.to_owned()),
        _ => Err(format!("{ctx} requires a string `{key}`")),
    }
}

fn req_non_empty_string(tbl: &Table, key: &str, ctx: &str) -> Result<String, String> {
    let s = req_string(tbl, key, ctx)?;
    if s.is_empty() {
        return Err(format!("{ctx} requires a non-empty string `{key}`"));
    }
    Ok(s)
}

fn opt_string(tbl: &Table, key: &str, ctx: &str) -> Result<Option<String>, String> {
    match tbl.get::<Value>(key).map_err(|e| e.to_string())? {
        Value::Nil => Ok(None),
        Value::String(s) => Ok(Some(s.to_str().map_err(|e| e.to_string())?.to_owned())),
        _ => Err(format!("{ctx} `{key}` must be a string")),
    }
}

fn opt_bool(tbl: &Table, key: &str, default: bool, ctx: &str) -> Result<bool, String> {
    match tbl.get::<Value>(key).map_err(|e| e.to_string())? {
        Value::Nil => Ok(default),
        Value::Boolean(b) => Ok(b),
        _ => Err(format!("{ctx} `{key}` must be a boolean")),
    }
}

fn opt_f64(tbl: &Table, key: &str, ctx: &str) -> Result<Option<f64>, String> {
    match tbl.get::<Value>(key).map_err(|e| e.to_string())? {
        Value::Nil => Ok(None),
        Value::Integer(n) => Ok(Some(n as f64)),
        Value::Number(n) => Ok(Some(n)),
        _ => Err(format!("{ctx} `{key}` must be a number")),
    }
}

fn opt_positive_f64(tbl: &Table, key: &str, ctx: &str) -> Result<Option<f64>, String> {
    match opt_f64(tbl, key, ctx)? {
        None => Ok(None),
        Some(n) if n.is_finite() && n > 0.0 => Ok(Some(n)),
        Some(_) => Err(format!("{ctx} `{key}` must be a positive number")),
    }
}

fn opt_u64(tbl: &Table, key: &str, ctx: &str) -> Result<Option<u64>, String> {
    match tbl.get::<Value>(key).map_err(|e| e.to_string())? {
        Value::Nil => Ok(None),
        Value::Integer(n) if n >= 0 => Ok(Some(n as u64)),
        Value::Number(n) if n.is_finite() && n >= 0.0 && n.fract() == 0.0 => Ok(Some(n as u64)),
        _ => Err(format!("{ctx} `{key}` must be a non-negative integer")),
    }
}

fn opt_json(lua: &Lua, tbl: &Table, key: &str) -> Result<Option<JsonValue>, String> {
    match tbl.get::<Value>(key).map_err(|e| e.to_string())? {
        Value::Nil => Ok(None),
        v => lua
            .from_value::<JsonValue>(v)
            .map(Some)
            .map_err(|e| format!("failed to serialize `{key}`: {e}")),
    }
}

fn parse_ttl_ms(tbl: &Table, ctx: &str) -> Result<Option<u64>, String> {
    let ttl_ms = match tbl.get::<Value>("ttl_ms").map_err(|e| e.to_string())? {
        Value::Nil => None,
        Value::Integer(n) if n > 0 => Some(n as u64),
        Value::Number(n) if n.is_finite() && n > 0.0 => Some(n.round() as u64),
        _ => return Err(format!("{ctx} `ttl_ms` must be a positive number")),
    };
    if ttl_ms.is_some() {
        return Ok(ttl_ms);
    }
    match tbl.get::<Value>("ttl").map_err(|e| e.to_string())? {
        Value::Nil => Ok(None),
        Value::Integer(secs) if secs > 0 => Ok(Some((secs as u64).saturating_mul(1_000))),
        Value::Number(secs) if secs.is_finite() && secs > 0.0 => {
            Ok(Some((secs * 1_000.0).round() as u64))
        }
        _ => Err(format!("{ctx} `ttl` must be a positive number of seconds")),
    }
}

fn parse_action_role(tbl: &Table, ctx: &str) -> Result<InspectorActionRole, String> {
    match opt_string(tbl, "role", ctx)? {
        None => Ok(InspectorActionRole::Default),
        Some(s) => match s.as_str() {
            "default" => Ok(InspectorActionRole::Default),
            "primary" => Ok(InspectorActionRole::Primary),
            "destructive" => Ok(InspectorActionRole::Destructive),
            other => Err(format!(
                "{ctx} invalid `role` `{other}` (expected default|primary|destructive)"
            )),
        },
    }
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
    fn declarative_ui_builders_produce_valid_inspector_nodes() {
        let (lua, state) = make_test_lua(RuntimeMode::Check, "user");
        let val: Value = lua
            .load(
                r#"
                return omg.ui.section{
                  title = "Ports",
                  collapsible = true,
                  children = {
                    omg.ui.text{ text = "Active", style = "headline", tone = "accent" },
                    omg.ui.text("Plain text"),
                    omg.ui.markdown("**Bold**"),
                    omg.ui.fields{ items = { { label = "Host", value = "localhost", monospaced = true } } },
                    omg.ui.list{
                      items = {
                        { id = "3000", title = "localhost:3000", actions = { "open", { id = "kill", title = "Kill", role = "destructive" } } },
                      },
                    },
                    omg.ui.button{ title = "Refresh", action = "refresh", role = "primary" },
                    omg.ui.toggle{ title = "Watch", value = true, action = "watch" },
                    omg.ui.progress{ label = "Scanning", value = 0.5, total = 1.0 },
                    omg.ui.separator(),
                    omg.ui.empty{ title = "None", message = "All clear" },
                  },
                }
                "#,
            )
            .eval()
            .unwrap();

        assert!(state.diagnostics.borrow().is_empty());
        let node: InspectorNode = lua.from_value(val).unwrap();
        node.validate().unwrap();
        match node {
            InspectorNode::Section {
                title, children, ..
            } => {
                assert_eq!(title.as_deref(), Some("Ports"));
                assert_eq!(children.len(), 10);
            }
            other => panic!("expected Section, got {other:?}"),
        }
    }

    #[test]
    fn check_mode_validates_slots_and_reports_diagnostics() {
        let (lua, state) = make_test_lua(RuntimeMode::Check, "user");
        lua.load(
            r#"
            -- Valid pane + menu + status + tab + quick_input
            assert(omg.inspector.pane{
              id = "ports",
              title = "Ports",
              icon = "network",
              render = function(ctx) return omg.ui.empty{ title = "None" } end,
              on_action = function(ctx, action, item_id, payload) end,
            })
            assert(omg.tab.menu{ items = { { id = "m1", title = "Ports", action = "show_ports" } } })
            assert(omg.tab.decorate{ tab_id = "t1", icon = "bolt", badge = "2", ttl = 30 })
            assert(omg.tab.clear{ tab_id = "t1" })
            assert(omg.status.set{ pane_id = "p1", state = "needsAttention", message = "Wait", ttl = 10 })
            assert(omg.status.clear{ pane_id = "p1" })
            assert(omg.quick_input.toggle())
            assert(omg.quick_input.insert{ text = "draft only" })

            -- Invalid calls record diagnostics and return nil, err
            local ok1, err1 = omg.status.set{ pane_id = "p1", state = "bogus_state" }
            assert(not ok1 and err1 ~= nil)
            local ok2, err2 = omg.inspector.pane{ id = "bad pane", title = "Bad", render = function() end }
            assert(not ok2 and err2 ~= nil)
            local ok3, err3 = omg.tab.decorate{ tab_id = "", badge = "1" }
            assert(not ok3 and err3 ~= nil)
            local ok4, err4 = omg.ui.button{ title = "Missing action" }
            assert(not ok4 and err4 ~= nil)
            "#,
        )
        .set_name("@slots_check.lua")
        .exec()
        .unwrap();

        let diags = state.diagnostics.borrow();
        assert_eq!(diags.len(), 4, "got {:?}", *diags);
        assert!(diags[0].message.contains("invalid `state`"));
        assert!(diags[1].message.contains("whitespace"));
        assert!(diags[2].message.contains("non-empty string `tab_id`"));
        assert!(diags[3].message.contains("requires a string `action`"));

        let specs = state.slots.inspector_register_specs(5);
        assert_eq!(specs.len(), 1);
        assert_eq!(specs[0].id, "ports");
        assert_eq!(specs[0].generation, Some(5));
        assert!(state.slots.take_staged_tab_menu(5).is_some());
    }
}
