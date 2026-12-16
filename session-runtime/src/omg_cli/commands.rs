//! Subcommand parsers and execution for `omg`.
use std::{
    collections::BTreeMap,
    env, fs,
    io::{self, Write},
    os::unix::{fs::symlink, process::CommandExt},
    path::{Path, PathBuf},
    process::Command,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};

use serde_json::{json, Map, Value};

use super::{
    format::{
        parse_duration_ms, print_doctor, print_json, print_panes, print_tabs, print_windows,
        print_workspaces,
    },
    protocol::{
        error_code, method, DoctorResult, Pane, ReadResult, Tab, WaitResult, Window, Workspace,
        ALL_TOPICS, MAX_READ_BYTES,
    },
    transport::{
        self, detect_channel, enclosing_app_bundle, read_bundle_version, resolve_init_lua_path,
        resolve_lua_binary, resolve_socket_path, CallerAnchors, ClientOptions, TransportError,
    },
    EXIT_ERR, EXIT_OK, EXIT_TIMEOUT, EXIT_UNAVAILABLE, EXIT_USAGE,
};

#[derive(Debug, Clone)]
pub struct GlobalContext {
    pub json: bool,
    pub client: ClientOptions,
    pub anchors: CallerAnchors,
}

impl GlobalContext {
    pub fn from_env() -> Self {
        Self {
            json: false,
            client: ClientOptions::default(),
            anchors: CallerAnchors::from_env(),
        }
    }
}

/// Extract global flags (`--json`, `--socket`, `--channel`, `--no-launch`) before `--`.
pub fn parse_global_flags(args: &[String], ctx: &mut GlobalContext) -> Result<Vec<String>, String> {
    let mut rest = Vec::with_capacity(args.len());
    let mut i = 0;
    let mut literal = false;
    while i < args.len() {
        let arg = &args[i];
        if literal {
            rest.push(arg.clone());
            i += 1;
            continue;
        }
        if arg == "--" {
            literal = true;
            rest.push(arg.clone());
            i += 1;
            continue;
        }
        match arg.as_str() {
            "--json" => {
                ctx.json = true;
                i += 1;
            }
            "--no-launch" => {
                ctx.client.no_launch = true;
                i += 1;
            }
            "--socket" => {
                let val = args
                    .get(i + 1)
                    .ok_or_else(|| "--socket requires a path".to_owned())?;
                ctx.client.socket_override = Some(val.clone());
                i += 2;
            }
            "--channel" => {
                let val = args
                    .get(i + 1)
                    .ok_or_else(|| "--channel requires a channel name".to_owned())?;
                ctx.client.channel_override = Some(val.clone());
                i += 2;
            }
            _ if arg.starts_with("--socket=") => {
                ctx.client.socket_override = Some(arg["--socket=".len()..].to_owned());
                i += 1;
            }
            _ if arg.starts_with("--channel=") => {
                ctx.client.channel_override = Some(arg["--channel=".len()..].to_owned());
                i += 1;
            }
            _ => {
                rest.push(arg.clone());
                i += 1;
            }
        }
    }
    Ok(rest)
}

pub fn handle_transport_error(err: TransportError, json_mode: bool) -> i32 {
    let (code, msg, rpc_code, data) = match err {
        TransportError::Unavailable(m) => (EXIT_UNAVAILABLE, m, None, None),
        TransportError::Io(m) => (EXIT_ERR, m, None, None),
        TransportError::Protocol(m) => (EXIT_ERR, m, None, None),
        TransportError::Rpc(e) => {
            let exit = match e.code {
                error_code::TIMEOUT => EXIT_TIMEOUT,
                error_code::UNAVAILABLE => EXIT_UNAVAILABLE,
                error_code::INVALID_PARAMS => EXIT_USAGE,
                _ => EXIT_ERR,
            };
            (exit, e.message, Some(e.code), e.data)
        }
    };
    if json_mode {
        let mut obj = Map::new();
        obj.insert("ok".to_owned(), Value::Bool(false));
        obj.insert("error".to_owned(), Value::String(msg));
        if let Some(c) = rpc_code {
            obj.insert("code".to_owned(), Value::Number(c.into()));
        }
        if let Some(d) = data {
            obj.insert("data".to_owned(), d);
        }
        let _ = print_json(&Value::Object(obj));
    } else {
        eprintln!("omg: {msg}");
    }
    code
}

fn parse_bool_value(raw: &str, flag: &str) -> Result<bool, String> {
    match raw {
        "true" | "1" | "yes" | "on" => Ok(true),
        "false" | "0" | "no" | "off" => Ok(false),
        _ => Err(format!("invalid boolean for {flag}: `{raw}`")),
    }
}

fn validate_direction(raw: &str, flag: &str) -> Result<String, String> {
    match raw {
        "right" | "down" | "left" | "up" => Ok(raw.to_owned()),
        _ => Err(format!("{flag} must be one of: right, down, left, up")),
    }
}

fn parse_env_pair(raw: &str) -> Result<(String, String), String> {
    let Some((k, v)) = raw.split_once('=') else {
        return Err(format!("--env expects K=V, got `{raw}`"));
    };
    if k.is_empty() {
        return Err(format!("--env key cannot be empty in `{raw}`"));
    }
    Ok((k.to_owned(), v.to_owned()))
}

fn default_forwarded_env(cwd: &str, overrides: &BTreeMap<String, String>) -> Map<String, Value> {
    let mut env_map = Map::new();
    env_map.insert("PWD".to_owned(), Value::String(cwd.to_owned()));
    if let Ok(path) = env::var("PATH") {
        if !path.is_empty() {
            env_map.insert("PATH".to_owned(), Value::String(path));
        }
    }
    for (k, v) in overrides {
        env_map.insert(k.clone(), Value::String(v.clone()));
    }
    env_map
}

fn current_dir_string() -> String {
    env::current_dir()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|_| "/".to_owned())
}

fn map_wait_exit_code(wait: &WaitResult, json_mode: bool) -> i32 {
    match wait.reason.as_str() {
        "exited" => {
            if let Some(code) = wait.exit_code {
                code.clamp(0, 255)
            } else if let Some(sig) = wait.signal {
                128i32.saturating_add(sig).clamp(0, 255)
            } else {
                EXIT_OK
            }
        }
        "command_finished" => wait.exit_code.unwrap_or(0).clamp(0, 255),
        "closed" => {
            if !json_mode {
                eprintln!("omg: pane {} was closed before exiting", wait.pane_id);
            }
            EXIT_ERR
        }
        _ => EXIT_OK,
    }
}

// ---------------------------------------------------------------------------
// workspace
// ---------------------------------------------------------------------------

pub fn cmd_workspace(args: &[String], ctx: &GlobalContext) -> Result<i32, String> {
    let sub = args.first().map(String::as_str).unwrap_or("list");
    match sub {
        "list" | "ls" => {
            if args.len() > 1 {
                return Err(format!(
                    "unexpected argument `{}` for workspace list",
                    args[1]
                ));
            }
            match transport::call(&ctx.client, "workspace.list", Some(json!({})), true) {
                Ok(val) => {
                    if ctx.json {
                        let _ = print_json(&val);
                    } else {
                        let list: Vec<Workspace> = serde_json::from_value(
                            val.get("workspaces").cloned().unwrap_or_else(|| json!([])),
                        )
                        .unwrap_or_default();
                        let _ = print_workspaces(&list);
                    }
                    Ok(EXIT_OK)
                }
                Err(e) => Ok(handle_transport_error(e, ctx.json)),
            }
        }
        "switch" => {
            let target = args
                .get(1)
                .ok_or_else(|| "usage: omg workspace switch <workspace>".to_owned())?;
            if args.len() > 2 {
                return Err(format!("unexpected argument `{}`", args[2]));
            }
            match transport::call(
                &ctx.client,
                "workspace.switch",
                Some(json!({ "workspace": target })),
                true,
            ) {
                Ok(val) => {
                    if ctx.json {
                        let _ = print_json(&val);
                    } else if let Some(name) = val
                        .get("workspace")
                        .and_then(|w| w.get("name"))
                        .and_then(Value::as_str)
                    {
                        println!("{name}");
                    }
                    Ok(EXIT_OK)
                }
                Err(e) => Ok(handle_transport_error(e, ctx.json)),
            }
        }
        "new" => {
            let mut name: Option<String> = None;
            let mut switch = true;
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--no-switch" => {
                        switch = false;
                        i += 1;
                    }
                    "--switch" => {
                        switch = true;
                        i += 1;
                    }
                    s if s.starts_with("--switch=") => {
                        switch = parse_bool_value(&s["--switch=".len()..], "--switch")?;
                        i += 1;
                    }
                    "--name" => {
                        name = Some(
                            args.get(i + 1)
                                .ok_or_else(|| "--name requires a value".to_owned())?
                                .clone(),
                        );
                        i += 2;
                    }
                    s if s.starts_with("--name=") => {
                        name = Some(s["--name=".len()..].to_owned());
                        i += 1;
                    }
                    s if s.starts_with('-') => {
                        return Err(format!("unknown option `{s}` for workspace new"));
                    }
                    pos => {
                        if name.is_some() {
                            return Err(format!("unexpected argument `{pos}`"));
                        }
                        name = Some(pos.to_owned());
                        i += 1;
                    }
                }
            }
            let mut params = Map::new();
            if let Some(n) = name {
                params.insert("name".to_owned(), Value::String(n));
            }
            params.insert("switch".to_owned(), Value::Bool(switch));
            match transport::call(
                &ctx.client,
                "workspace.new",
                Some(Value::Object(params)),
                true,
            ) {
                Ok(val) => {
                    if ctx.json {
                        let _ = print_json(&val);
                    } else if let Some(id) = val
                        .get("workspace")
                        .and_then(|w| w.get("id"))
                        .and_then(Value::as_str)
                    {
                        println!("{id}");
                    }
                    Ok(EXIT_OK)
                }
                Err(e) => Ok(handle_transport_error(e, ctx.json)),
            }
        }
        other => Err(format!(
            "unknown workspace subcommand `{other}` (expected list, switch, new)"
        )),
    }
}

// ---------------------------------------------------------------------------
// window
// ---------------------------------------------------------------------------

pub fn cmd_window(args: &[String], ctx: &GlobalContext) -> Result<i32, String> {
    let sub = args.first().map(String::as_str).unwrap_or("list");
    match sub {
        "list" | "ls" => {
            let mut workspace: Option<String> = None;
            let mut all_workspaces = false;
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--workspace" => {
                        workspace = Some(
                            args.get(i + 1)
                                .ok_or_else(|| "--workspace requires a value".to_owned())?
                                .clone(),
                        );
                        i += 2;
                    }
                    s if s.starts_with("--workspace=") => {
                        workspace = Some(s["--workspace=".len()..].to_owned());
                        i += 1;
                    }
                    "--all-workspaces" => {
                        all_workspaces = true;
                        i += 1;
                    }
                    other => return Err(format!("unknown option `{other}` for window list")),
                }
            }
            let mut params = Map::new();
            if let Some(ws) = workspace {
                params.insert("workspace".to_owned(), Value::String(ws));
            }
            if all_workspaces {
                params.insert("all_workspaces".to_owned(), Value::Bool(true));
            }
            match transport::call(
                &ctx.client,
                "window.list",
                Some(Value::Object(params)),
                true,
            ) {
                Ok(val) => {
                    if ctx.json {
                        let _ = print_json(&val);
                    } else {
                        let list: Vec<Window> = serde_json::from_value(
                            val.get("windows").cloned().unwrap_or_else(|| json!([])),
                        )
                        .unwrap_or_default();
                        let _ = print_windows(&list);
                    }
                    Ok(EXIT_OK)
                }
                Err(e) => Ok(handle_transport_error(e, ctx.json)),
            }
        }
        "new" => {
            let mut cwd: Option<String> = None;
            let mut title: Option<String> = None;
            let mut workspace: Option<String> = None;
            let mut focus: Option<bool> = None;
            let mut env_overrides = BTreeMap::new();
            let mut command: Vec<String> = Vec::new();
            let mut i = 1;
            while i < args.len() {
                if args[i] == "--" {
                    command.extend_from_slice(&args[i + 1..]);
                    break;
                }
                match args[i].as_str() {
                    "--cwd" => {
                        cwd = Some(
                            args.get(i + 1)
                                .ok_or_else(|| "--cwd requires a path".to_owned())?
                                .clone(),
                        );
                        i += 2;
                    }
                    s if s.starts_with("--cwd=") => {
                        cwd = Some(s["--cwd=".len()..].to_owned());
                        i += 1;
                    }
                    "--title" => {
                        title = Some(
                            args.get(i + 1)
                                .ok_or_else(|| "--title requires a value".to_owned())?
                                .clone(),
                        );
                        i += 2;
                    }
                    s if s.starts_with("--title=") => {
                        title = Some(s["--title=".len()..].to_owned());
                        i += 1;
                    }
                    "--workspace" => {
                        workspace = Some(
                            args.get(i + 1)
                                .ok_or_else(|| "--workspace requires a value".to_owned())?
                                .clone(),
                        );
                        i += 2;
                    }
                    s if s.starts_with("--workspace=") => {
                        workspace = Some(s["--workspace=".len()..].to_owned());
                        i += 1;
                    }
                    "--focus" => {
                        focus = Some(true);
                        i += 1;
                    }
                    "--no-focus" => {
                        focus = Some(false);
                        i += 1;
                    }
                    s if s.starts_with("--focus=") => {
                        focus = Some(parse_bool_value(&s["--focus=".len()..], "--focus")?);
                        i += 1;
                    }
                    "--env" | "-e" => {
                        let pair = args
                            .get(i + 1)
                            .ok_or_else(|| "--env requires K=V".to_owned())?;
                        let (k, v) = parse_env_pair(pair)?;
                        env_overrides.insert(k, v);
                        i += 2;
                    }
                    s if s.starts_with("--env=") => {
                        let (k, v) = parse_env_pair(&s["--env=".len()..])?;
                        env_overrides.insert(k, v);
                        i += 1;
                    }
                    other => return Err(format!("unknown option `{other}` for window new")),
                }
            }
            let mut params = Map::new();
            let resolved_cwd = cwd.clone().unwrap_or_else(current_dir_string);
            if cwd.is_some() || !command.is_empty() {
                params.insert("cwd".to_owned(), Value::String(resolved_cwd.clone()));
            }
            if let Some(t) = title {
                params.insert("title".to_owned(), Value::String(t));
            }
            if let Some(ws) = workspace {
                params.insert("workspace".to_owned(), Value::String(ws));
            }
            if let Some(f) = focus {
                params.insert("focus".to_owned(), Value::Bool(f));
            }
            if !command.is_empty() {
                params.insert("command".to_owned(), json!(command));
                params.insert(
                    "env".to_owned(),
                    Value::Object(default_forwarded_env(&resolved_cwd, &env_overrides)),
                );
            } else if !env_overrides.is_empty() {
                params.insert(
                    "env".to_owned(),
                    Value::Object(
                        env_overrides
                            .into_iter()
                            .map(|(k, v)| (k, Value::String(v)))
                            .collect(),
                    ),
                );
            }
            match transport::call(&ctx.client, "window.new", Some(Value::Object(params)), true) {
                Ok(val) => {
                    if ctx.json {
                        let _ = print_json(&val);
                    } else if let Some(id) = val
                        .get("window")
                        .and_then(|w| w.get("id"))
                        .and_then(Value::as_str)
                    {
                        println!("{id}");
                    }
                    Ok(EXIT_OK)
                }
                Err(e) => Ok(handle_transport_error(e, ctx.json)),
            }
        }
        "focus" => {
            let mut window: Option<String> = None;
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--window" => {
                        window = Some(
                            args.get(i + 1)
                                .ok_or_else(|| "--window requires an id".to_owned())?
                                .clone(),
                        );
                        i += 2;
                    }
                    s if s.starts_with("--window=") => {
                        window = Some(s["--window=".len()..].to_owned());
                        i += 1;
                    }
                    s if s.starts_with('-') => {
                        return Err(format!("unknown option `{s}` for window focus"));
                    }
                    pos => {
                        window = Some(pos.to_owned());
                        i += 1;
                    }
                }
            }
            let mut params = Map::new();
            if let Some(w) = window {
                params.insert("window".to_owned(), Value::String(w));
            }
            ctx.anchors.inject_into(&mut params);
            match transport::call(
                &ctx.client,
                "window.focus",
                Some(Value::Object(params)),
                true,
            ) {
                Ok(val) => {
                    if ctx.json {
                        let _ = print_json(&val);
                    }
                    Ok(EXIT_OK)
                }
                Err(e) => Ok(handle_transport_error(e, ctx.json)),
            }
        }
        "close" => {
            let mut window: Option<String> = None;
            let mut force = false;
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--force" | "-f" => {
                        force = true;
                        i += 1;
                    }
                    "--window" => {
                        window = Some(
                            args.get(i + 1)
                                .ok_or_else(|| "--window requires an id".to_owned())?
                                .clone(),
                        );
                        i += 2;
                    }
                    s if s.starts_with("--window=") => {
                        window = Some(s["--window=".len()..].to_owned());
                        i += 1;
                    }
                    s if s.starts_with('-') => {
                        return Err(format!("unknown option `{s}` for window close"));
                    }
                    pos => {
                        window = Some(pos.to_owned());
                        i += 1;
                    }
                }
            }
            let mut params = Map::new();
            if let Some(w) = window {
                params.insert("window".to_owned(), Value::String(w));
            }
            if force {
                params.insert("force".to_owned(), Value::Bool(true));
            }
            ctx.anchors.inject_into(&mut params);
            match transport::call(
                &ctx.client,
                "window.close",
                Some(Value::Object(params)),
                true,
            ) {
                Ok(val) => {
                    if ctx.json {
                        let _ = print_json(&val);
                    }
                    Ok(EXIT_OK)
                }
                Err(e) => Ok(handle_transport_error(e, ctx.json)),
            }
        }
        other => Err(format!(
            "unknown window subcommand `{other}` (expected new, list, focus, close)"
        )),
    }
}

// ---------------------------------------------------------------------------
// tab
// ---------------------------------------------------------------------------

pub fn cmd_tab(args: &[String], ctx: &GlobalContext) -> Result<i32, String> {
    let sub = args.first().map(String::as_str).unwrap_or("list");
    match sub {
        "list" | "ls" => {
            let mut window: Option<String> = None;
            let mut workspace: Option<String> = None;
            let mut all_workspaces = false;
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--window" => {
                        window = Some(
                            args.get(i + 1)
                                .ok_or_else(|| "--window requires an id".to_owned())?
                                .clone(),
                        );
                        i += 2;
                    }
                    s if s.starts_with("--window=") => {
                        window = Some(s["--window=".len()..].to_owned());
                        i += 1;
                    }
                    "--workspace" => {
                        workspace = Some(
                            args.get(i + 1)
                                .ok_or_else(|| "--workspace requires a value".to_owned())?
                                .clone(),
                        );
                        i += 2;
                    }
                    s if s.starts_with("--workspace=") => {
                        workspace = Some(s["--workspace=".len()..].to_owned());
                        i += 1;
                    }
                    "--all-workspaces" => {
                        all_workspaces = true;
                        i += 1;
                    }
                    other => return Err(format!("unknown option `{other}` for tab list")),
                }
            }
            let mut params = Map::new();
            if let Some(w) = window {
                params.insert("window".to_owned(), Value::String(w));
            }
            if let Some(ws) = workspace {
                params.insert("workspace".to_owned(), Value::String(ws));
            }
            if all_workspaces {
                params.insert("all_workspaces".to_owned(), Value::Bool(true));
            }
            match transport::call(&ctx.client, "tab.list", Some(Value::Object(params)), true) {
                Ok(val) => {
                    if ctx.json {
                        let _ = print_json(&val);
                    } else {
                        let list: Vec<Tab> = serde_json::from_value(
                            val.get("tabs").cloned().unwrap_or_else(|| json!([])),
                        )
                        .unwrap_or_default();
                        let _ = print_tabs(&list);
                    }
                    Ok(EXIT_OK)
                }
                Err(e) => Ok(handle_transport_error(e, ctx.json)),
            }
        }
        "new" => {
            let mut window: Option<String> = None;
            let mut workspace: Option<String> = None;
            let mut cwd: Option<String> = None;
            let mut title: Option<String> = None;
            let mut focus: Option<bool> = None;
            let mut env_overrides = BTreeMap::new();
            let mut command: Vec<String> = Vec::new();
            let mut i = 1;
            while i < args.len() {
                if args[i] == "--" {
                    command.extend_from_slice(&args[i + 1..]);
                    break;
                }
                match args[i].as_str() {
                    "--window" => {
                        window = Some(
                            args.get(i + 1)
                                .ok_or_else(|| "--window requires an id".to_owned())?
                                .clone(),
                        );
                        i += 2;
                    }
                    s if s.starts_with("--window=") => {
                        window = Some(s["--window=".len()..].to_owned());
                        i += 1;
                    }
                    "--workspace" => {
                        workspace = Some(
                            args.get(i + 1)
                                .ok_or_else(|| "--workspace requires a value".to_owned())?
                                .clone(),
                        );
                        i += 2;
                    }
                    s if s.starts_with("--workspace=") => {
                        workspace = Some(s["--workspace=".len()..].to_owned());
                        i += 1;
                    }
                    "--cwd" => {
                        cwd = Some(
                            args.get(i + 1)
                                .ok_or_else(|| "--cwd requires a path".to_owned())?
                                .clone(),
                        );
                        i += 2;
                    }
                    s if s.starts_with("--cwd=") => {
                        cwd = Some(s["--cwd=".len()..].to_owned());
                        i += 1;
                    }
                    "--title" => {
                        title = Some(
                            args.get(i + 1)
                                .ok_or_else(|| "--title requires a value".to_owned())?
                                .clone(),
                        );
                        i += 2;
                    }
                    s if s.starts_with("--title=") => {
                        title = Some(s["--title=".len()..].to_owned());
                        i += 1;
                    }
                    "--focus" => {
                        focus = Some(true);
                        i += 1;
                    }
                    "--no-focus" => {
                        focus = Some(false);
                        i += 1;
                    }
                    s if s.starts_with("--focus=") => {
                        focus = Some(parse_bool_value(&s["--focus=".len()..], "--focus")?);
                        i += 1;
                    }
                    "--env" | "-e" => {
                        let pair = args
                            .get(i + 1)
                            .ok_or_else(|| "--env requires K=V".to_owned())?;
                        let (k, v) = parse_env_pair(pair)?;
                        env_overrides.insert(k, v);
                        i += 2;
                    }
                    s if s.starts_with("--env=") => {
                        let (k, v) = parse_env_pair(&s["--env=".len()..])?;
                        env_overrides.insert(k, v);
                        i += 1;
                    }
                    other => return Err(format!("unknown option `{other}` for tab new")),
                }
            }
            let mut params = Map::new();
            if let Some(w) = window {
                params.insert("window".to_owned(), Value::String(w));
            }
            if let Some(ws) = workspace {
                params.insert("workspace".to_owned(), Value::String(ws));
            }
            let resolved_cwd = cwd.clone().unwrap_or_else(current_dir_string);
            if cwd.is_some() || !command.is_empty() {
                params.insert("cwd".to_owned(), Value::String(resolved_cwd.clone()));
            }
            if let Some(t) = title {
                params.insert("title".to_owned(), Value::String(t));
            }
            if let Some(f) = focus {
                params.insert("focus".to_owned(), Value::Bool(f));
            }
            if !command.is_empty() {
                params.insert("command".to_owned(), json!(command));
                params.insert(
                    "env".to_owned(),
                    Value::Object(default_forwarded_env(&resolved_cwd, &env_overrides)),
                );
            } else if !env_overrides.is_empty() {
                params.insert(
                    "env".to_owned(),
                    Value::Object(
                        env_overrides
                            .into_iter()
                            .map(|(k, v)| (k, Value::String(v)))
                            .collect(),
                    ),
                );
            }
            ctx.anchors.inject_into(&mut params);
            match transport::call(&ctx.client, "tab.new", Some(Value::Object(params)), true) {
                Ok(val) => {
                    if ctx.json {
                        let _ = print_json(&val);
                    } else if let Some(id) = val
                        .get("tab")
                        .and_then(|t| t.get("id"))
                        .and_then(Value::as_str)
                    {
                        println!("{id}");
                    }
                    Ok(EXIT_OK)
                }
                Err(e) => Ok(handle_transport_error(e, ctx.json)),
            }
        }
        "focus" => {
            let target = args
                .get(1)
                .ok_or_else(|| "usage: omg tab focus <tab>".to_owned())?;
            if args.len() > 2 {
                return Err(format!("unexpected argument `{}`", args[2]));
            }
            match transport::call(
                &ctx.client,
                "tab.focus",
                Some(json!({ "tab": target })),
                true,
            ) {
                Ok(val) => {
                    if ctx.json {
                        let _ = print_json(&val);
                    }
                    Ok(EXIT_OK)
                }
                Err(e) => Ok(handle_transport_error(e, ctx.json)),
            }
        }
        "close" => {
            let mut tab: Option<String> = None;
            let mut force = false;
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--force" | "-f" => {
                        force = true;
                        i += 1;
                    }
                    "--tab" => {
                        tab = Some(
                            args.get(i + 1)
                                .ok_or_else(|| "--tab requires an id".to_owned())?
                                .clone(),
                        );
                        i += 2;
                    }
                    s if s.starts_with("--tab=") => {
                        tab = Some(s["--tab=".len()..].to_owned());
                        i += 1;
                    }
                    s if s.starts_with('-') => {
                        return Err(format!("unknown option `{s}` for tab close"));
                    }
                    pos => {
                        tab = Some(pos.to_owned());
                        i += 1;
                    }
                }
            }
            let mut params = Map::new();
            if let Some(t) = tab {
                params.insert("tab".to_owned(), Value::String(t));
            }
            if force {
                params.insert("force".to_owned(), Value::Bool(true));
            }
            ctx.anchors.inject_into(&mut params);
            match transport::call(&ctx.client, "tab.close", Some(Value::Object(params)), true) {
                Ok(val) => {
                    if ctx.json {
                        let _ = print_json(&val);
                    }
                    Ok(EXIT_OK)
                }
                Err(e) => Ok(handle_transport_error(e, ctx.json)),
            }
        }
        other => Err(format!(
            "unknown tab subcommand `{other}` (expected new, list, focus, close)"
        )),
    }
}

// ---------------------------------------------------------------------------
// pane
// ---------------------------------------------------------------------------

pub fn cmd_pane(args: &[String], ctx: &GlobalContext) -> Result<i32, String> {
    let sub = args.first().map(String::as_str).unwrap_or("list");
    match sub {
        "list" | "ls" => {
            let mut tab: Option<String> = None;
            let mut window: Option<String> = None;
            let mut workspace: Option<String> = None;
            let mut all_workspaces = false;
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--tab" => {
                        tab = Some(
                            args.get(i + 1)
                                .ok_or_else(|| "--tab requires an id".to_owned())?
                                .clone(),
                        );
                        i += 2;
                    }
                    s if s.starts_with("--tab=") => {
                        tab = Some(s["--tab=".len()..].to_owned());
                        i += 1;
                    }
                    "--window" => {
                        window = Some(
                            args.get(i + 1)
                                .ok_or_else(|| "--window requires an id".to_owned())?
                                .clone(),
                        );
                        i += 2;
                    }
                    s if s.starts_with("--window=") => {
                        window = Some(s["--window=".len()..].to_owned());
                        i += 1;
                    }
                    "--workspace" => {
                        workspace = Some(
                            args.get(i + 1)
                                .ok_or_else(|| "--workspace requires a value".to_owned())?
                                .clone(),
                        );
                        i += 2;
                    }
                    s if s.starts_with("--workspace=") => {
                        workspace = Some(s["--workspace=".len()..].to_owned());
                        i += 1;
                    }
                    "--all-workspaces" => {
                        all_workspaces = true;
                        i += 1;
                    }
                    other => return Err(format!("unknown option `{other}` for pane list")),
                }
            }
            let mut params = Map::new();
            if let Some(t) = tab {
                params.insert("tab".to_owned(), Value::String(t));
            }
            if let Some(w) = window {
                params.insert("window".to_owned(), Value::String(w));
            }
            if let Some(ws) = workspace {
                params.insert("workspace".to_owned(), Value::String(ws));
            }
            if all_workspaces {
                params.insert("all_workspaces".to_owned(), Value::Bool(true));
            }
            match transport::call(&ctx.client, "pane.list", Some(Value::Object(params)), true) {
                Ok(val) => {
                    if ctx.json {
                        let _ = print_json(&val);
                    } else {
                        let list: Vec<Pane> = serde_json::from_value(
                            val.get("panes").cloned().unwrap_or_else(|| json!([])),
                        )
                        .unwrap_or_default();
                        let _ = print_panes(&list);
                    }
                    Ok(EXIT_OK)
                }
                Err(e) => Ok(handle_transport_error(e, ctx.json)),
            }
        }
        "split" => {
            let mut pane: Option<String> = None;
            let mut direction: Option<String> = None;
            let mut ratio: Option<f64> = None;
            let mut focus: Option<bool> = None;
            let mut cwd: Option<String> = None;
            let mut persist = false;
            let mut env_overrides = BTreeMap::new();
            let mut command: Vec<String> = Vec::new();
            let mut i = 1;
            while i < args.len() {
                if args[i] == "--" {
                    command.extend_from_slice(&args[i + 1..]);
                    break;
                }
                match args[i].as_str() {
                    "--pane" | "-p" => {
                        pane = Some(
                            args.get(i + 1)
                                .ok_or_else(|| "--pane requires an id".to_owned())?
                                .clone(),
                        );
                        i += 2;
                    }
                    s if s.starts_with("--pane=") => {
                        pane = Some(s["--pane=".len()..].to_owned());
                        i += 1;
                    }
                    "--direction" | "-d" => {
                        let raw = args
                            .get(i + 1)
                            .ok_or_else(|| "--direction requires right|down|left|up".to_owned())?;
                        direction = Some(validate_direction(raw, "--direction")?);
                        i += 2;
                    }
                    s if s.starts_with("--direction=") => {
                        direction = Some(validate_direction(
                            &s["--direction=".len()..],
                            "--direction",
                        )?);
                        i += 1;
                    }
                    "--ratio" => {
                        let raw = args
                            .get(i + 1)
                            .ok_or_else(|| "--ratio requires a float between 0 and 1".to_owned())?;
                        let r: f64 = raw
                            .parse()
                            .map_err(|_| format!("invalid --ratio `{raw}`"))?;
                        if !r.is_finite() || r <= 0.0 || r >= 1.0 {
                            return Err("--ratio must be between 0.0 and 1.0 (exclusive)".to_owned());
                        }
                        ratio = Some(r);
                        i += 2;
                    }
                    s if s.starts_with("--ratio=") => {
                        let raw = &s["--ratio=".len()..];
                        let r: f64 = raw
                            .parse()
                            .map_err(|_| format!("invalid --ratio `{raw}`"))?;
                        if !r.is_finite() || r <= 0.0 || r >= 1.0 {
                            return Err("--ratio must be between 0.0 and 1.0 (exclusive)".to_owned());
                        }
                        ratio = Some(r);
                        i += 1;
                    }
                    "--focus" => {
                        focus = Some(true);
                        i += 1;
                    }
                    "--no-focus" => {
                        focus = Some(false);
                        i += 1;
                    }
                    s if s.starts_with("--focus=") => {
                        focus = Some(parse_bool_value(&s["--focus=".len()..], "--focus")?);
                        i += 1;
                    }
                    "--cwd" => {
                        cwd = Some(
                            args.get(i + 1)
                                .ok_or_else(|| "--cwd requires a path".to_owned())?
                                .clone(),
                        );
                        i += 2;
                    }
                    s if s.starts_with("--cwd=") => {
                        cwd = Some(s["--cwd=".len()..].to_owned());
                        i += 1;
                    }
                    "--env" | "-e" => {
                        let pair = args
                            .get(i + 1)
                            .ok_or_else(|| "--env requires K=V".to_owned())?;
                        let (k, v) = parse_env_pair(pair)?;
                        env_overrides.insert(k, v);
                        i += 2;
                    }
                    s if s.starts_with("--env=") => {
                        let (k, v) = parse_env_pair(&s["--env=".len()..])?;
                        env_overrides.insert(k, v);
                        i += 1;
                    }
                    "--persist" => {
                        persist = true;
                        i += 1;
                    }
                    other => return Err(format!("unknown option `{other}` for pane split")),
                }
            }
            let mut params = Map::new();
            if let Some(p) = pane {
                params.insert("pane".to_owned(), Value::String(p));
            }
            if let Some(d) = direction {
                params.insert("direction".to_owned(), Value::String(d));
            }
            if let Some(r) = ratio {
                params.insert("ratio".to_owned(), json!(r));
            }
            if let Some(f) = focus {
                params.insert("focus".to_owned(), Value::Bool(f));
            }
            let resolved_cwd = cwd.clone().unwrap_or_else(current_dir_string);
            if cwd.is_some() || !command.is_empty() {
                params.insert("cwd".to_owned(), Value::String(resolved_cwd.clone()));
            }
            if !command.is_empty() {
                params.insert("command".to_owned(), json!(command));
                params.insert(
                    "env".to_owned(),
                    Value::Object(default_forwarded_env(&resolved_cwd, &env_overrides)),
                );
            } else if !env_overrides.is_empty() {
                params.insert(
                    "env".to_owned(),
                    Value::Object(
                        env_overrides
                            .into_iter()
                            .map(|(k, v)| (k, Value::String(v)))
                            .collect(),
                    ),
                );
            }
            if persist {
                params.insert("persist".to_owned(), Value::Bool(true));
            }
            ctx.anchors.inject_into(&mut params);
            match transport::call(&ctx.client, "pane.split", Some(Value::Object(params)), true) {
                Ok(val) => {
                    if ctx.json {
                        let _ = print_json(&val);
                    } else if let Some(id) = val
                        .get("pane")
                        .and_then(|p| p.get("id"))
                        .and_then(Value::as_str)
                    {
                        println!("{id}");
                    }
                    Ok(EXIT_OK)
                }
                Err(e) => Ok(handle_transport_error(e, ctx.json)),
            }
        }
        "focus" => {
            let mut pane: Option<String> = None;
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--pane" | "-p" => {
                        pane = Some(
                            args.get(i + 1)
                                .ok_or_else(|| "--pane requires an id".to_owned())?
                                .clone(),
                        );
                        i += 2;
                    }
                    s if s.starts_with("--pane=") => {
                        pane = Some(s["--pane=".len()..].to_owned());
                        i += 1;
                    }
                    s if s.starts_with('-') => {
                        return Err(format!("unknown option `{s}` for pane focus"));
                    }
                    pos => {
                        pane = Some(pos.to_owned());
                        i += 1;
                    }
                }
            }
            let pane = pane.ok_or_else(|| "usage: omg pane focus <pane>".to_owned())?;
            match transport::call(&ctx.client, "pane.focus", Some(json!({ "pane": pane })), true) {
                Ok(val) => {
                    if ctx.json {
                        let _ = print_json(&val);
                    }
                    Ok(EXIT_OK)
                }
                Err(e) => Ok(handle_transport_error(e, ctx.json)),
            }
        }
        "close" => {
            let mut pane: Option<String> = None;
            let mut force = false;
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--force" | "-f" => {
                        force = true;
                        i += 1;
                    }
                    "--pane" | "-p" => {
                        pane = Some(
                            args.get(i + 1)
                                .ok_or_else(|| "--pane requires an id".to_owned())?
                                .clone(),
                        );
                        i += 2;
                    }
                    s if s.starts_with("--pane=") => {
                        pane = Some(s["--pane=".len()..].to_owned());
                        i += 1;
                    }
                    s if s.starts_with('-') => {
                        return Err(format!("unknown option `{s}` for pane close"));
                    }
                    pos => {
                        pane = Some(pos.to_owned());
                        i += 1;
                    }
                }
            }
            let mut params = Map::new();
            if let Some(p) = pane {
                params.insert("pane".to_owned(), Value::String(p));
            }
            if force {
                params.insert("force".to_owned(), Value::Bool(true));
            }
            ctx.anchors.inject_into(&mut params);
            match transport::call(&ctx.client, "pane.close", Some(Value::Object(params)), true) {
                Ok(val) => {
                    if ctx.json {
                        let _ = print_json(&val);
                    }
                    Ok(EXIT_OK)
                }
                Err(e) => Ok(handle_transport_error(e, ctx.json)),
            }
        }
        "zoom" => {
            let mut pane: Option<String> = None;
            let mut state: Option<String> = None;
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--pane" | "-p" => {
                        pane = Some(
                            args.get(i + 1)
                                .ok_or_else(|| "--pane requires an id".to_owned())?
                                .clone(),
                        );
                        i += 2;
                    }
                    s if s.starts_with("--pane=") => {
                        pane = Some(s["--pane=".len()..].to_owned());
                        i += 1;
                    }
                    "--state" => {
                        let raw = args
                            .get(i + 1)
                            .ok_or_else(|| "--state requires on|off|toggle".to_owned())?;
                        if !matches!(raw.as_str(), "on" | "off" | "toggle") {
                            return Err("--state must be one of: on, off, toggle".to_owned());
                        }
                        state = Some(raw.clone());
                        i += 2;
                    }
                    s if s.starts_with("--state=") => {
                        let raw = &s["--state=".len()..];
                        if !matches!(raw, "on" | "off" | "toggle") {
                            return Err("--state must be one of: on, off, toggle".to_owned());
                        }
                        state = Some(raw.to_owned());
                        i += 1;
                    }
                    s if s.starts_with('-') => {
                        return Err(format!("unknown option `{s}` for pane zoom"));
                    }
                    pos => {
                        pane = Some(pos.to_owned());
                        i += 1;
                    }
                }
            }
            let mut params = Map::new();
            if let Some(p) = pane {
                params.insert("pane".to_owned(), Value::String(p));
            }
            if let Some(st) = state {
                params.insert("state".to_owned(), Value::String(st));
            }
            ctx.anchors.inject_into(&mut params);
            match transport::call(&ctx.client, "pane.zoom", Some(Value::Object(params)), true) {
                Ok(val) => {
                    if ctx.json {
                        let _ = print_json(&val);
                    }
                    Ok(EXIT_OK)
                }
                Err(e) => Ok(handle_transport_error(e, ctx.json)),
            }
        }
        "send" => {
            let mut pane: Option<String> = None;
            let mut enter = false;
            let mut bracketed_paste = false;
            let mut keys: Vec<String> = Vec::new();
            let mut text_parts: Vec<String> = Vec::new();
            let mut i = 1;
            let mut literal = false;
            while i < args.len() {
                if !literal && args[i] == "--" {
                    literal = true;
                    i += 1;
                    continue;
                }
                if literal {
                    text_parts.push(args[i].clone());
                    i += 1;
                    continue;
                }
                match args[i].as_str() {
                    "--pane" | "-p" => {
                        pane = Some(
                            args.get(i + 1)
                                .ok_or_else(|| "--pane requires an id".to_owned())?
                                .clone(),
                        );
                        i += 2;
                    }
                    s if s.starts_with("--pane=") => {
                        pane = Some(s["--pane=".len()..].to_owned());
                        i += 1;
                    }
                    "--enter" => {
                        enter = true;
                        i += 1;
                    }
                    "--bracketed-paste" => {
                        bracketed_paste = true;
                        i += 1;
                    }
                    "--key" => {
                        keys.push(
                            args.get(i + 1)
                                .ok_or_else(|| "--key requires a key name".to_owned())?
                                .clone(),
                        );
                        i += 2;
                    }
                    s if s.starts_with("--key=") => {
                        keys.push(s["--key=".len()..].to_owned());
                        i += 1;
                    }
                    "--keys" => {
                        let raw = args
                            .get(i + 1)
                            .ok_or_else(|| "--keys requires comma-separated key names".to_owned())?;
                        keys.extend(raw.split(',').filter(|k| !k.is_empty()).map(str::to_owned));
                        i += 2;
                    }
                    s if s.starts_with("--keys=") => {
                        keys.extend(
                            s["--keys=".len()..]
                                .split(',')
                                .filter(|k| !k.is_empty())
                                .map(str::to_owned),
                        );
                        i += 1;
                    }
                    s if s.starts_with('-') => {
                        return Err(format!("unknown option `{s}` for pane send"));
                    }
                    pos => {
                        text_parts.push(pos.to_owned());
                        i += 1;
                    }
                }
            }
            if text_parts.is_empty() && keys.is_empty() && !enter {
                return Err("pane send requires text, --key/--keys, or --enter".to_owned());
            }
            let mut params = Map::new();
            if let Some(p) = pane {
                params.insert("pane".to_owned(), Value::String(p));
            }
            if !text_parts.is_empty() {
                params.insert("text".to_owned(), Value::String(text_parts.join(" ")));
            }
            if !keys.is_empty() {
                params.insert("keys".to_owned(), json!(keys));
            }
            if enter {
                params.insert("enter".to_owned(), Value::Bool(true));
            }
            if bracketed_paste {
                params.insert("bracketed_paste".to_owned(), Value::Bool(true));
            }
            ctx.anchors.inject_into(&mut params);
            match transport::call(&ctx.client, "pane.send", Some(Value::Object(params)), true) {
                Ok(val) => {
                    if ctx.json {
                        let _ = print_json(&val);
                    }
                    Ok(EXIT_OK)
                }
                Err(e) => Ok(handle_transport_error(e, ctx.json)),
            }
        }
        "read" => {
            let mut pane: Option<String> = None;
            let mut scope: Option<String> = None;
            let mut lines: Option<u32> = None;
            let mut max_bytes: Option<usize> = None;
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--pane" | "-p" => {
                        pane = Some(
                            args.get(i + 1)
                                .ok_or_else(|| "--pane requires an id".to_owned())?
                                .clone(),
                        );
                        i += 2;
                    }
                    s if s.starts_with("--pane=") => {
                        pane = Some(s["--pane=".len()..].to_owned());
                        i += 1;
                    }
                    "--scope" => {
                        let raw = args
                            .get(i + 1)
                            .ok_or_else(|| "--scope requires viewport|scrollback".to_owned())?;
                        if !matches!(raw.as_str(), "viewport" | "scrollback") {
                            return Err("--scope must be viewport or scrollback".to_owned());
                        }
                        scope = Some(raw.clone());
                        i += 2;
                    }
                    s if s.starts_with("--scope=") => {
                        let raw = &s["--scope=".len()..];
                        if !matches!(raw, "viewport" | "scrollback") {
                            return Err("--scope must be viewport or scrollback".to_owned());
                        }
                        scope = Some(raw.to_owned());
                        i += 1;
                    }
                    "--lines" | "-n" => {
                        let raw = args
                            .get(i + 1)
                            .ok_or_else(|| "--lines requires a number".to_owned())?;
                        lines = Some(
                            raw.parse()
                                .map_err(|_| format!("invalid --lines `{raw}`"))?,
                        );
                        i += 2;
                    }
                    s if s.starts_with("--lines=") => {
                        let raw = &s["--lines=".len()..];
                        lines = Some(
                            raw.parse()
                                .map_err(|_| format!("invalid --lines `{raw}`"))?,
                        );
                        i += 1;
                    }
                    "--max-bytes" => {
                        let raw = args
                            .get(i + 1)
                            .ok_or_else(|| "--max-bytes requires a number".to_owned())?;
                        let v: usize = raw
                            .parse()
                            .map_err(|_| format!("invalid --max-bytes `{raw}`"))?;
                        max_bytes = Some(v.min(MAX_READ_BYTES));
                        i += 2;
                    }
                    s if s.starts_with("--max-bytes=") => {
                        let raw = &s["--max-bytes=".len()..];
                        let v: usize = raw
                            .parse()
                            .map_err(|_| format!("invalid --max-bytes `{raw}`"))?;
                        max_bytes = Some(v.min(MAX_READ_BYTES));
                        i += 1;
                    }
                    s if s.starts_with('-') => {
                        return Err(format!("unknown option `{s}` for pane read"));
                    }
                    pos => {
                        pane = Some(pos.to_owned());
                        i += 1;
                    }
                }
            }
            let mut params = Map::new();
            if let Some(p) = pane {
                params.insert("pane".to_owned(), Value::String(p));
            }
            if let Some(sc) = scope {
                params.insert("scope".to_owned(), Value::String(sc));
            }
            if let Some(l) = lines {
                params.insert("lines".to_owned(), json!(l));
            }
            if let Some(mb) = max_bytes {
                params.insert("max_bytes".to_owned(), json!(mb));
            }
            ctx.anchors.inject_into(&mut params);
            match transport::call(&ctx.client, "pane.read", Some(Value::Object(params)), true) {
                Ok(val) => {
                    if ctx.json {
                        let _ = print_json(&val);
                    } else if let Ok(res) = serde_json::from_value::<ReadResult>(val) {
                        let mut out = io::stdout().lock();
                        let _ = out.write_all(res.text.as_bytes());
                        if !res.text.ends_with('\n') && !res.text.is_empty() {
                            let _ = out.write_all(b"\n");
                        }
                        let _ = out.flush();
                    }
                    Ok(EXIT_OK)
                }
                Err(e) => Ok(handle_transport_error(e, ctx.json)),
            }
        }
        "wait" => {
            let mut pane: Option<String> = None;
            let mut timeout_ms: Option<u64> = None;
            let mut until: Option<String> = None;
            let mut output = false;
            let mut lines: Option<u32> = None;
            let mut max_bytes: Option<usize> = None;
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--pane" | "-p" => {
                        pane = Some(
                            args.get(i + 1)
                                .ok_or_else(|| "--pane requires an id".to_owned())?
                                .clone(),
                        );
                        i += 2;
                    }
                    s if s.starts_with("--pane=") => {
                        pane = Some(s["--pane=".len()..].to_owned());
                        i += 1;
                    }
                    "--timeout" => {
                        let raw = args
                            .get(i + 1)
                            .ok_or_else(|| "--timeout requires a duration".to_owned())?;
                        timeout_ms = Some(parse_duration_ms(raw)?);
                        i += 2;
                    }
                    s if s.starts_with("--timeout=") => {
                        timeout_ms = Some(parse_duration_ms(&s["--timeout=".len()..])?);
                        i += 1;
                    }
                    "--until" => {
                        let raw = args
                            .get(i + 1)
                            .ok_or_else(|| "--until requires exit|command_finished|any".to_owned())?;
                        if !matches!(raw.as_str(), "exit" | "command_finished" | "any") {
                            return Err("--until must be exit, command_finished, or any".to_owned());
                        }
                        until = Some(raw.clone());
                        i += 2;
                    }
                    s if s.starts_with("--until=") => {
                        let raw = &s["--until=".len()..];
                        if !matches!(raw, "exit" | "command_finished" | "any") {
                            return Err("--until must be exit, command_finished, or any".to_owned());
                        }
                        until = Some(raw.to_owned());
                        i += 1;
                    }
                    "--output" => {
                        output = true;
                        i += 1;
                    }
                    "--lines" | "-n" => {
                        let raw = args
                            .get(i + 1)
                            .ok_or_else(|| "--lines requires a number".to_owned())?;
                        lines = Some(
                            raw.parse()
                                .map_err(|_| format!("invalid --lines `{raw}`"))?,
                        );
                        i += 2;
                    }
                    s if s.starts_with("--lines=") => {
                        let raw = &s["--lines=".len()..];
                        lines = Some(
                            raw.parse()
                                .map_err(|_| format!("invalid --lines `{raw}`"))?,
                        );
                        i += 1;
                    }
                    "--max-bytes" => {
                        let raw = args
                            .get(i + 1)
                            .ok_or_else(|| "--max-bytes requires a number".to_owned())?;
                        let v: usize = raw
                            .parse()
                            .map_err(|_| format!("invalid --max-bytes `{raw}`"))?;
                        max_bytes = Some(v.min(MAX_READ_BYTES));
                        i += 2;
                    }
                    s if s.starts_with("--max-bytes=") => {
                        let raw = &s["--max-bytes=".len()..];
                        let v: usize = raw
                            .parse()
                            .map_err(|_| format!("invalid --max-bytes `{raw}`"))?;
                        max_bytes = Some(v.min(MAX_READ_BYTES));
                        i += 1;
                    }
                    s if s.starts_with('-') => {
                        return Err(format!("unknown option `{s}` for pane wait"));
                    }
                    pos => {
                        pane = Some(pos.to_owned());
                        i += 1;
                    }
                }
            }
            let mut params = Map::new();
            if let Some(p) = pane {
                params.insert("pane".to_owned(), Value::String(p));
            }
            if let Some(t) = timeout_ms {
                params.insert("timeout_ms".to_owned(), json!(t));
            }
            if let Some(u) = until {
                params.insert("until".to_owned(), Value::String(u));
            }
            if output {
                params.insert("output".to_owned(), Value::Bool(true));
            }
            if let Some(l) = lines {
                params.insert("lines".to_owned(), json!(l));
            }
            if let Some(mb) = max_bytes {
                params.insert("max_bytes".to_owned(), json!(mb));
            }
            ctx.anchors.inject_into(&mut params);
            match transport::call(&ctx.client, "pane.wait", Some(Value::Object(params)), true) {
                Ok(val) => {
                    let parsed: Option<WaitResult> = serde_json::from_value(val.clone()).ok();
                    if ctx.json {
                        let _ = print_json(&val);
                    } else if let Some(ref w) = parsed {
                        if let Some(ref text) = w.output {
                            let mut out = io::stdout().lock();
                            let _ = out.write_all(text.as_bytes());
                            if !text.ends_with('\n') && !text.is_empty() {
                                let _ = out.write_all(b"\n");
                            }
                            let _ = out.flush();
                        }
                    }
                    Ok(parsed
                        .as_ref()
                        .map(|w| map_wait_exit_code(w, ctx.json))
                        .unwrap_or(EXIT_OK))
                }
                Err(e) => Ok(handle_transport_error(e, ctx.json)),
            }
        }
        "events" => {
            let mut pane: Option<String> = None;
            let mut events: Vec<String> = Vec::new();
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--pane" | "-p" => {
                        pane = Some(
                            args.get(i + 1)
                                .ok_or_else(|| "--pane requires an id".to_owned())?
                                .clone(),
                        );
                        i += 2;
                    }
                    s if s.starts_with("--pane=") => {
                        pane = Some(s["--pane=".len()..].to_owned());
                        i += 1;
                    }
                    "--event" => {
                        events.push(
                            args.get(i + 1)
                                .ok_or_else(|| "--event requires an event name".to_owned())?
                                .clone(),
                        );
                        i += 2;
                    }
                    s if s.starts_with("--event=") => {
                        events.push(s["--event=".len()..].to_owned());
                        i += 1;
                    }
                    "--events" => {
                        let raw = args
                            .get(i + 1)
                            .ok_or_else(|| "--events requires comma-separated event names".to_owned())?;
                        events.extend(raw.split(',').filter(|e| !e.is_empty()).map(str::to_owned));
                        i += 2;
                    }
                    s if s.starts_with("--events=") => {
                        events.extend(
                            s["--events=".len()..]
                                .split(',')
                                .filter(|e| !e.is_empty())
                                .map(str::to_owned),
                        );
                        i += 1;
                    }
                    other => return Err(format!("unknown option `{other}` for pane events")),
                }
            }
            let mut params = Map::new();
            if let Some(p) = pane {
                params.insert("pane".to_owned(), Value::String(p));
            }
            if !events.is_empty() {
                params.insert("events".to_owned(), json!(events));
            }
            let stop = install_sigint_flag();
            let json_mode = ctx.json;
            match transport::stream_events(
                &ctx.client,
                Some(Value::Object(params)),
                true,
                stop,
                |notif| {
                    let mut out = io::stdout().lock();
                    if json_mode {
                        let payload = notif.params.unwrap_or(Value::Null);
                        serde_json::to_writer(&mut out, &payload)
                            .map_err(|e| io::Error::other(e.to_string()))?;
                        out.write_all(b"\n")?;
                    } else if let Some(p) = notif.params {
                        let ev = p.get("event").and_then(Value::as_str).unwrap_or("event");
                        let pid = p.get("pane_id").and_then(Value::as_str).unwrap_or("-");
                        let ts = p.get("timestamp_ms").and_then(Value::as_u64).unwrap_or(0);
                        write!(out, "{ts}\t{ev}\tpane={pid}")?;
                        if let Some(code) = p.get("exit_code").and_then(Value::as_i64) {
                            write!(out, "\texit_code={code}")?;
                        }
                        if let Some(sig) = p.get("signal").and_then(Value::as_i64) {
                            write!(out, "\tsignal={sig}")?;
                        }
                        if let Some(title) = p.get("title").and_then(Value::as_str) {
                            write!(out, "\ttitle={title}")?;
                        }
                        if let Some(cwd) = p.get("cwd").and_then(Value::as_str) {
                            write!(out, "\tcwd={cwd}")?;
                        }
                        out.write_all(b"\n")?;
                    }
                    out.flush()?;
                    Ok(true)
                },
            ) {
                Ok(()) => Ok(EXIT_OK),
                Err(e) => Ok(handle_transport_error(e, ctx.json)),
            }
        }
        other => Err(format!(
            "unknown pane subcommand `{other}` (expected split, list, focus, close, zoom, send, read, wait, events)"
        )),
    }
}

static SIGINT_STOP: AtomicBool = AtomicBool::new(false);

extern "C" fn handle_sigint(_sig: libc::c_int) {
    SIGINT_STOP.store(true, Ordering::Relaxed);
}

fn install_sigint_flag() -> Arc<AtomicBool> {
    SIGINT_STOP.store(false, Ordering::Relaxed);
    unsafe {
        libc::signal(
            libc::SIGINT,
            handle_sigint as *const () as libc::sighandler_t,
        );
        libc::signal(libc::SIGPIPE, libc::SIG_IGN);
    }
    let stop = Arc::new(AtomicBool::new(false));
    let stop_clone = Arc::clone(&stop);
    std::thread::spawn(move || {
        while !SIGINT_STOP.load(Ordering::Relaxed) {
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        stop_clone.store(true, Ordering::Relaxed);
    });
    stop
}

// ---------------------------------------------------------------------------
// run
// ---------------------------------------------------------------------------

pub fn cmd_run(args: &[String], ctx: &GlobalContext) -> Result<i32, String> {
    let mut placement: Option<String> = None;
    let mut pane: Option<String> = None;
    let mut window: Option<String> = None;
    let mut workspace: Option<String> = None;
    let mut cwd: Option<String> = None;
    let mut env_overrides = BTreeMap::new();
    let mut ratio: Option<f64> = None;
    let mut focus: Option<bool> = None;
    let mut wait = false;
    let mut output = false;
    let mut timeout_ms: Option<u64> = None;
    let mut keep_open: Option<bool> = None;
    let mut close_on_exit = false;
    let mut persist = false;
    let mut command: Vec<String> = Vec::new();

    let mut i = 0;
    while i < args.len() {
        if args[i] == "--" {
            command.extend_from_slice(&args[i + 1..]);
            break;
        }
        match args[i].as_str() {
            "--split" => {
                let raw = args
                    .get(i + 1)
                    .ok_or_else(|| "--split requires right|down|left|up".to_owned())?;
                placement = Some(validate_direction(raw, "--split")?);
                i += 2;
            }
            s if s.starts_with("--split=") => {
                placement = Some(validate_direction(&s["--split=".len()..], "--split")?);
                i += 1;
            }
            "--tab" => {
                placement = Some("tab".to_owned());
                i += 1;
            }
            "--window" => {
                if let Some(next) = args.get(i + 1) {
                    if !next.starts_with('-') {
                        window = Some(next.clone());
                        i += 2;
                        continue;
                    }
                }
                placement = Some("window".to_owned());
                i += 1;
            }
            s if s.starts_with("--window=") => {
                window = Some(s["--window=".len()..].to_owned());
                i += 1;
            }
            "--pane" | "-p" => {
                pane = Some(
                    args.get(i + 1)
                        .ok_or_else(|| "--pane requires an id".to_owned())?
                        .clone(),
                );
                i += 2;
            }
            s if s.starts_with("--pane=") => {
                pane = Some(s["--pane=".len()..].to_owned());
                i += 1;
            }
            "--workspace" => {
                workspace = Some(
                    args.get(i + 1)
                        .ok_or_else(|| "--workspace requires a value".to_owned())?
                        .clone(),
                );
                i += 2;
            }
            s if s.starts_with("--workspace=") => {
                workspace = Some(s["--workspace=".len()..].to_owned());
                i += 1;
            }
            "--cwd" => {
                cwd = Some(
                    args.get(i + 1)
                        .ok_or_else(|| "--cwd requires a path".to_owned())?
                        .clone(),
                );
                i += 2;
            }
            s if s.starts_with("--cwd=") => {
                cwd = Some(s["--cwd=".len()..].to_owned());
                i += 1;
            }
            "--env" | "-e" => {
                let pair = args
                    .get(i + 1)
                    .ok_or_else(|| "--env requires K=V".to_owned())?;
                let (k, v) = parse_env_pair(pair)?;
                env_overrides.insert(k, v);
                i += 2;
            }
            s if s.starts_with("--env=") => {
                let (k, v) = parse_env_pair(&s["--env=".len()..])?;
                env_overrides.insert(k, v);
                i += 1;
            }
            "--ratio" => {
                let raw = args
                    .get(i + 1)
                    .ok_or_else(|| "--ratio requires a float between 0 and 1".to_owned())?;
                let r: f64 = raw
                    .parse()
                    .map_err(|_| format!("invalid --ratio `{raw}`"))?;
                if !r.is_finite() || r <= 0.0 || r >= 1.0 {
                    return Err("--ratio must be between 0.0 and 1.0 (exclusive)".to_owned());
                }
                ratio = Some(r);
                i += 2;
            }
            s if s.starts_with("--ratio=") => {
                let raw = &s["--ratio=".len()..];
                let r: f64 = raw
                    .parse()
                    .map_err(|_| format!("invalid --ratio `{raw}`"))?;
                if !r.is_finite() || r <= 0.0 || r >= 1.0 {
                    return Err("--ratio must be between 0.0 and 1.0 (exclusive)".to_owned());
                }
                ratio = Some(r);
                i += 1;
            }
            "--focus" => {
                focus = Some(true);
                i += 1;
            }
            "--no-focus" => {
                focus = Some(false);
                i += 1;
            }
            s if s.starts_with("--focus=") => {
                focus = Some(parse_bool_value(&s["--focus=".len()..], "--focus")?);
                i += 1;
            }
            "--wait" | "-w" => {
                wait = true;
                i += 1;
            }
            "--output" => {
                output = true;
                wait = true;
                i += 1;
            }
            "--timeout" => {
                let raw = args
                    .get(i + 1)
                    .ok_or_else(|| "--timeout requires a duration".to_owned())?;
                timeout_ms = Some(parse_duration_ms(raw)?);
                i += 2;
            }
            s if s.starts_with("--timeout=") => {
                timeout_ms = Some(parse_duration_ms(&s["--timeout=".len()..])?);
                i += 1;
            }
            "--keep-open" => {
                keep_open = Some(true);
                close_on_exit = false;
                i += 1;
            }
            "--close-on-exit" => {
                close_on_exit = true;
                keep_open = Some(false);
                i += 1;
            }
            "--persist" => {
                persist = true;
                i += 1;
            }
            s if s.starts_with('-') => {
                return Err(format!("unknown option `{s}` for run"));
            }
            _ => {
                command.extend_from_slice(&args[i..]);
                break;
            }
        }
    }

    if command.is_empty() {
        return Err("usage: omg run [options] -- <cmd...>".to_owned());
    }

    let resolved_cwd = cwd.unwrap_or_else(current_dir_string);
    let mut params = Map::new();
    params.insert("command".to_owned(), json!(command));
    params.insert("cwd".to_owned(), Value::String(resolved_cwd.clone()));
    params.insert(
        "env".to_owned(),
        Value::Object(default_forwarded_env(&resolved_cwd, &env_overrides)),
    );
    if let Some(pl) = placement {
        params.insert("placement".to_owned(), Value::String(pl));
    }
    if let Some(p) = pane {
        params.insert("pane".to_owned(), Value::String(p));
    }
    if let Some(w) = window {
        params.insert("window".to_owned(), Value::String(w));
    }
    if let Some(ws) = workspace {
        params.insert("workspace".to_owned(), Value::String(ws));
    }
    if let Some(r) = ratio {
        params.insert("ratio".to_owned(), json!(r));
    }
    if let Some(f) = focus {
        params.insert("focus".to_owned(), Value::Bool(f));
    }
    if wait {
        params.insert("wait".to_owned(), Value::Bool(true));
    }
    if output {
        params.insert("output".to_owned(), Value::Bool(true));
    }
    if let Some(t) = timeout_ms {
        params.insert("timeout_ms".to_owned(), json!(t));
    }
    if let Some(ko) = keep_open {
        params.insert("keep_open".to_owned(), Value::Bool(ko));
    }
    if close_on_exit {
        params.insert("close_on_exit".to_owned(), Value::Bool(true));
    }
    if persist {
        params.insert("persist".to_owned(), Value::Bool(true));
    }
    ctx.anchors.inject_into(&mut params);

    match transport::call(&ctx.client, "run", Some(Value::Object(params)), true) {
        Ok(val) => {
            if wait {
                let parsed: Option<WaitResult> = serde_json::from_value(val.clone()).ok();
                if ctx.json {
                    let _ = print_json(&val);
                } else if let Some(ref w) = parsed {
                    if let Some(ref text) = w.output {
                        let mut out = io::stdout().lock();
                        let _ = out.write_all(text.as_bytes());
                        if !text.ends_with('\n') && !text.is_empty() {
                            let _ = out.write_all(b"\n");
                        }
                        let _ = out.flush();
                    }
                }
                Ok(parsed
                    .as_ref()
                    .map(|w| map_wait_exit_code(w, ctx.json))
                    .unwrap_or(EXIT_OK))
            } else {
                if ctx.json {
                    let _ = print_json(&val);
                } else if let Some(id) = val
                    .get("pane")
                    .and_then(|p| p.get("id"))
                    .and_then(Value::as_str)
                {
                    println!("{id}");
                }
                Ok(EXIT_OK)
            }
        }
        Err(e) => Ok(handle_transport_error(e, ctx.json)),
    }
}

// ---------------------------------------------------------------------------
// edit / view
// ---------------------------------------------------------------------------

pub fn cmd_open(is_edit: bool, args: &[String], ctx: &GlobalContext) -> Result<i32, String> {
    let mut destination: Option<String> = None;
    let mut wait = false;
    let mut paths: Vec<String> = Vec::new();
    let mut literal = false;
    let mut i = 0;

    while i < args.len() {
        let arg = &args[i];
        if literal || !arg.starts_with('-') || arg == "-" {
            paths.push(arg.clone());
            i += 1;
            continue;
        }
        match arg.as_str() {
            "--" => {
                literal = true;
                i += 1;
            }
            "--wait" | "-w" => {
                if !is_edit {
                    return Err("--wait applies to edit only".to_owned());
                }
                wait = true;
                i += 1;
            }
            "--tab" => {
                destination = Some("tab".to_owned());
                i += 1;
            }
            "--current" | "--preview" => {
                destination = Some("current".to_owned());
                i += 1;
            }
            "--split" => {
                let dir = args
                    .get(i + 1)
                    .ok_or_else(|| "--split needs right, down, left, or up".to_owned())?;
                destination = Some(validate_direction(dir, "--split")?);
                i += 2;
            }
            s if s.starts_with("--split=") => {
                destination = Some(validate_direction(&s["--split=".len()..], "--split")?);
                i += 1;
            }
            other => return Err(format!("unknown option `{other}`")),
        }
    }

    if paths.is_empty() {
        return Err("no file given".to_owned());
    }

    let method = if is_edit {
        "editor.open"
    } else {
        "viewer.open"
    };
    let cwd = current_dir_string();
    let mut batch = Vec::with_capacity(paths.len());
    for p in &paths {
        let mut params = Map::new();
        params.insert("path".to_owned(), Value::String(p.clone()));
        params.insert("cwd".to_owned(), Value::String(cwd.clone()));
        if let Some(ref pane) = ctx.anchors.pane {
            params.insert("pane".to_owned(), Value::String(pane.clone()));
            params.insert("caller_pane".to_owned(), Value::String(pane.clone()));
        }
        if let Some(ref tab) = ctx.anchors.tab {
            params.insert("tab".to_owned(), Value::String(tab.clone()));
            params.insert("caller_tab".to_owned(), Value::String(tab.clone()));
        }
        if let Some(ref dest) = destination {
            params.insert("destination".to_owned(), Value::String(dest.clone()));
        }
        if wait {
            params.insert("wait".to_owned(), Value::Bool(true));
        }
        batch.push((method, Some(Value::Object(params))));
    }

    match transport::call_batch(&ctx.client, batch, true) {
        Ok(results) => {
            let mut status = EXIT_OK;
            let mut json_results = Vec::new();
            for (res, file) in results.into_iter().zip(paths.iter()) {
                match res {
                    Ok(v) => json_results.push(v),
                    Err(e) => {
                        if ctx.json {
                            json_results.push(json!({ "error": e.to_string(), "path": file }));
                        } else {
                            eprintln!("omg {}: {file}: {e}", if is_edit { "edit" } else { "view" });
                        }
                        status = EXIT_ERR;
                    }
                }
            }
            if ctx.json {
                let out = if json_results.len() == 1 {
                    json_results.into_iter().next().unwrap()
                } else {
                    json!({ "results": json_results })
                };
                let _ = print_json(&out);
            }
            Ok(status)
        }
        Err(e) => Ok(handle_transport_error(e, ctx.json)),
    }
}

// ---------------------------------------------------------------------------
// quick-terminal
// ---------------------------------------------------------------------------

pub fn cmd_quick_terminal(args: &[String], ctx: &GlobalContext) -> Result<i32, String> {
    let sub = args.first().map(String::as_str).unwrap_or("toggle");
    let method = match sub {
        "toggle" => "quick_terminal.toggle",
        "show" => "quick_terminal.show",
        "hide" => "quick_terminal.hide",
        other => {
            return Err(format!(
                "unknown quick-terminal subcommand `{other}` (expected toggle, show, hide)"
            ))
        }
    };
    if args.len() > 1 {
        return Err(format!("unexpected argument `{}`", args[1]));
    }
    match transport::call(&ctx.client, method, Some(json!({})), true) {
        Ok(val) => {
            if ctx.json {
                let _ = print_json(&val);
            }
            Ok(EXIT_OK)
        }
        Err(e) => Ok(handle_transport_error(e, ctx.json)),
    }
}

// ---------------------------------------------------------------------------
// doctor / version / install-cli
// ---------------------------------------------------------------------------

pub fn cmd_doctor(args: &[String], ctx: &GlobalContext) -> Result<i32, String> {
    if !args.is_empty() {
        return Err(format!("unexpected argument `{}` for doctor", args[0]));
    }
    match transport::call(&ctx.client, "doctor", Some(json!({})), false) {
        Ok(val) => {
            if ctx.json {
                let _ = print_json(&val);
            } else if let Ok(doc) = serde_json::from_value::<DoctorResult>(val.clone()) {
                let _ = print_doctor(&doc);
            } else {
                let _ = print_json(&val);
            }
            Ok(EXIT_OK)
        }
        Err(e) => Ok(handle_transport_error(e, ctx.json)),
    }
}

pub fn cmd_version(args: &[String], ctx: &GlobalContext) -> Result<i32, String> {
    if !args.is_empty() {
        return Err(format!("unexpected argument `{}` for version", args[0]));
    }
    let channel = detect_channel(&ctx.client);
    let app_version = env::current_exe()
        .ok()
        .and_then(|e| enclosing_app_bundle(&e))
        .and_then(|b| read_bundle_version(&b));
    let cli_version = env!("CARGO_PKG_VERSION");
    let socket = resolve_socket_path(&ctx.client);
    if ctx.json {
        let _ = print_json(&json!({
            "cli_version": cli_version,
            "runtime_protocol": "omg-session-runtime/2",
            "control_protocol": 1,
            "channel": channel,
            "app_version": app_version,
            "socket_path": socket.to_string_lossy(),
        }));
    } else {
        if let Some(app_v) = app_version {
            println!("omg {app_v} (cli {cli_version}, channel: {channel})");
        } else {
            println!("omg cli {cli_version} (channel: {channel})");
        }
    }
    Ok(EXIT_OK)
}

pub fn cmd_install_cli(args: &[String], ctx: &GlobalContext) -> Result<i32, String> {
    let mut target_dir: Option<PathBuf> = None;
    let mut force = false;
    let mut uninstall = false;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--dir" => {
                target_dir =
                    Some(PathBuf::from(args.get(i + 1).ok_or_else(|| {
                        "--dir requires a directory path".to_owned()
                    })?));
                i += 2;
            }
            s if s.starts_with("--dir=") => {
                target_dir = Some(PathBuf::from(&s["--dir=".len()..]));
                i += 1;
            }
            "--force" | "-f" => {
                force = true;
                i += 1;
            }
            "--uninstall" => {
                uninstall = true;
                i += 1;
            }
            other => return Err(format!("unknown option `{other}` for install-cli")),
        }
    }

    let dir = target_dir.unwrap_or_else(|| {
        let usr_local = PathBuf::from("/usr/local/bin");
        if usr_local.is_dir() && is_writable_dir(&usr_local) {
            usr_local
        } else if let Some(home) = env::var_os("HOME") {
            PathBuf::from(home).join(".local/bin")
        } else {
            usr_local
        }
    });
    let link_path = dir.join("omg");

    if uninstall {
        if link_path.symlink_metadata().is_ok() {
            if let Err(e) = fs::remove_file(&link_path) {
                eprintln!(
                    "omg install-cli: failed to remove {}: {e}",
                    link_path.display()
                );
                return Ok(EXIT_ERR);
            }
            if ctx.json {
                let _ = print_json(&json!({ "uninstalled": true, "path": link_path }));
            } else {
                println!("Removed {}", link_path.display());
            }
        } else if ctx.json {
            let _ = print_json(&json!({ "uninstalled": false, "path": link_path }));
        } else {
            println!("Nothing to remove at {}", link_path.display());
        }
        return Ok(EXIT_OK);
    }

    let exe = env::current_exe()
        .and_then(fs::canonicalize)
        .map_err(|e| format!("failed to locate omg executable: {e}"))?;

    if let Err(e) = fs::create_dir_all(&dir) {
        eprintln!("omg install-cli: failed to create {}: {e}", dir.display());
        return Ok(EXIT_ERR);
    }

    if let Ok(meta) = link_path.symlink_metadata() {
        if meta.file_type().is_symlink() || force {
            if let Err(e) = fs::remove_file(&link_path) {
                eprintln!(
                    "omg install-cli: failed to replace {}: {e}",
                    link_path.display()
                );
                return Ok(EXIT_ERR);
            }
        } else {
            eprintln!(
                "omg install-cli: {} already exists (use --force to overwrite)",
                link_path.display()
            );
            return Ok(EXIT_ERR);
        }
    }

    if let Err(e) = symlink(&exe, &link_path) {
        eprintln!(
            "omg install-cli: failed to symlink {} -> {}: {e}",
            link_path.display(),
            exe.display()
        );
        return Ok(EXIT_ERR);
    }

    if ctx.json {
        let _ = print_json(&json!({
            "installed": true,
            "link": link_path,
            "target": exe,
        }));
    } else {
        println!("Installed {} -> {}", link_path.display(), exe.display());
    }
    Ok(EXIT_OK)
}

fn is_writable_dir(dir: &Path) -> bool {
    let probe = dir.join(format!(".omg-write-probe-{}", std::process::id()));
    if fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe)
        .is_ok()
    {
        let _ = fs::remove_file(&probe);
        true
    } else {
        false
    }
}

// ---------------------------------------------------------------------------
// ssh / +ssh
// ---------------------------------------------------------------------------

pub fn cmd_ssh(args: &[String]) -> i32 {
    // Parse OMG ssh flags while preserving all original args for potential sibling +ssh delegation.
    let mut ssh_bin = "ssh".to_owned();
    let mut remote_cwd: Option<String> = None;
    let mut remote_agent: Option<String> = None;
    let mut terminfo = true;
    let mut ssh_args: Vec<String> = Vec::new();

    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        if arg == "--" {
            ssh_args.extend_from_slice(&args[i + 1..]);
            break;
        }
        if let Some(v) = arg.strip_prefix("--ssh=") {
            ssh_bin = v.to_owned();
            i += 1;
        } else if let Some(v) = arg.strip_prefix("--remote-working-directory=") {
            remote_cwd = Some(v.to_owned());
            i += 1;
        } else if let Some(v) = arg.strip_prefix("--remote-agent=") {
            remote_agent = Some(v.to_owned());
            i += 1;
        } else if let Some(v) = arg.strip_prefix("--terminfo=") {
            terminfo = v != "false" && v != "0";
            i += 1;
        } else if arg == "--terminfo" {
            terminfo = true;
            i += 1;
        } else if arg.starts_with("--forward-env")
            || arg.starts_with("--cache")
            || arg.starts_with("--remote-agent-session")
            || arg == "--remote-agent-fork"
            || arg == "--verbose"
        {
            i += 1;
        } else {
            ssh_args.extend_from_slice(&args[i..]);
            break;
        }
    }

    if ssh_args.is_empty() {
        eprintln!("Usage: omg ssh [flags] [--] <ssh args...>");
        return EXIT_USAGE;
    }

    // 1. Direct in-process interactive pane handoff when running inside an OMG pane.
    if remote_agent.is_none() {
        let token = env::var("OMG_SSH_HANDOFF_TOKEN").unwrap_or_default();
        let dir = env::var("OMG_SSH_HANDOFF_DIRECTORY").unwrap_or_default();
        if !token.is_empty()
            && !dir.is_empty()
            && unsafe { libc::isatty(libc::STDIN_FILENO) } == 1
            && unsafe { libc::isatty(libc::STDOUT_FILENO) } == 1
            && crate::handoff::interactive(&ssh_args)
        {
            match crate::handoff::request(&ssh_bin, &ssh_args, remote_cwd.as_deref()) {
                Ok(64) => {
                    // Explicit decline from host -> fall through.
                }
                Ok(code) => {
                    return if code < 0 {
                        128i32.saturating_sub(code)
                    } else {
                        code
                    }
                    .clamp(0, 255);
                }
                Err(_) => {
                    // Fall through to sibling +ssh or system ssh.
                }
            }
        }
    }

    // 2. If bundled inside an OMG `.app`, delegate full Zig terminfo / remote-agent bootstrap
    //    to sibling `Contents/MacOS/omg +ssh ...` so `test_ssh_agent_wrappers.py` and remote
    //    shell integration stay 100% byte-for-byte identical.
    if let Ok(exe) = env::current_exe() {
        if let Some(app) = enclosing_app_bundle(&exe) {
            let gui_bin = app.join("Contents/MacOS/omg");
            if gui_bin.is_file() {
                let err = Command::new(&gui_bin).arg("+ssh").args(args).exec();
                eprintln!("omg ssh: failed to exec {}: {err}", gui_bin.display());
                return EXIT_ERR;
            }
        }
    }

    // 3. Fallback outside an app bundle: exec system `ssh` directly.
    let mut cmd = Command::new(&ssh_bin);
    if !terminfo || env::var("TERM").ok().as_deref() == Some("xterm-ghostty") {
        cmd.env("TERM", "xterm-256color");
    }
    let err = cmd.args(&ssh_args).exec();
    eprintln!("omg ssh: failed to exec `{ssh_bin}`: {err}");
    EXIT_ERR
}

// ---------------------------------------------------------------------------
// config
// ---------------------------------------------------------------------------

pub fn cmd_config(args: &[String], ctx: &GlobalContext) -> Result<i32, String> {
    let Some(sub) = args.first().map(String::as_str) else {
        return Err("missing config subcommand (expected path, check, reload, status)".to_owned());
    };
    let rest = &args[1..];
    match sub {
        "path" => {
            if !rest.is_empty() {
                return Err(format!("unexpected argument `{}` for config path", rest[0]));
            }
            let channel = detect_channel(&ctx.client);
            let path = resolve_init_lua_path(&ctx.client);
            if ctx.json {
                let _ = print_json(&json!({
                    "channel": channel,
                    "path": path.to_string_lossy(),
                    "exists": path.is_file(),
                }));
            } else {
                println!("{}", path.display());
            }
            Ok(EXIT_OK)
        }
        "check" => {
            let mut target_path: Option<PathBuf> = None;
            let mut live = false;
            let mut i = 0;
            while i < rest.len() {
                match rest[i].as_str() {
                    "--live" => {
                        live = true;
                        i += 1;
                    }
                    other if other.starts_with('-') => {
                        return Err(format!("unknown option `{other}` for config check"));
                    }
                    positional => {
                        if target_path.is_some() {
                            return Err(format!(
                                "unexpected extra path `{positional}` for config check"
                            ));
                        }
                        target_path = Some(PathBuf::from(positional));
                        i += 1;
                    }
                }
            }
            let path = target_path.unwrap_or_else(|| resolve_init_lua_path(&ctx.client));
            let Some(lua_bin) = resolve_lua_binary() else {
                return Ok(handle_transport_error(
                    TransportError::Unavailable(
                        "bundled `omg-lua` binary not found (set OMG_LUA_BIN or install OMG)"
                            .to_owned(),
                    ),
                    ctx.json,
                ));
            };

            let output = Command::new(&lua_bin)
                .arg("check")
                .arg(&path)
                .output()
                .map_err(|e| format!("failed to run `{}`: {e}", lua_bin.display()))?;
            let check_ok = output.status.success();
            let check_code =
                output
                    .status
                    .code()
                    .unwrap_or(if check_ok { EXIT_OK } else { EXIT_ERR });
            let stdout_str = String::from_utf8_lossy(&output.stdout).into_owned();
            let stderr_str = String::from_utf8_lossy(&output.stderr).into_owned();

            if !live {
                if ctx.json {
                    let _ = print_json(&json!({
                        "ok": check_ok,
                        "path": path.to_string_lossy(),
                        "exit_code": check_code,
                        "stdout": stdout_str,
                        "stderr": stderr_str,
                    }));
                } else {
                    if !stdout_str.is_empty() {
                        print!("{stdout_str}");
                    }
                    if !stderr_str.is_empty() {
                        eprint!("{stderr_str}");
                    }
                    if check_ok && stdout_str.is_empty() && stderr_str.is_empty() {
                        println!("ok: {}", path.display());
                    }
                }
                return Ok(if check_ok {
                    EXIT_OK
                } else {
                    check_code.clamp(1, 255)
                });
            }

            // --live: also query running host `config.status`, `api.list`, and `keymap.check`.
            let host_status =
                match transport::call(&ctx.client, "config.status", Some(json!({})), false) {
                    Ok(v) => v,
                    Err(e) => return Ok(handle_transport_error(e, ctx.json)),
                };
            let api_list =
                match transport::call(&ctx.client, method::API_LIST, Some(json!({})), false) {
                    Ok(v) => v,
                    Err(e) => return Ok(handle_transport_error(e, ctx.json)),
                };
            let keymap_check =
                match transport::call(&ctx.client, method::KEYMAP_CHECK, Some(json!({})), false) {
                    Ok(v) => v,
                    Err(e) => return Ok(handle_transport_error(e, ctx.json)),
                };

            let method_count = api_list
                .get("methods")
                .and_then(Value::as_array)
                .map_or(0, Vec::len);
            let live_error = host_status
                .get("last_error")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty());
            let conflicts = keymap_check
                .get("conflicts")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let unknown_actions = keymap_check
                .get("unknown_actions")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let keymap_warnings = keymap_check
                .get("warnings")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let keymap_ok = keymap_check
                .get("ok")
                .and_then(Value::as_bool)
                .unwrap_or(unknown_actions.is_empty());
            let overall_ok =
                check_ok && live_error.is_none() && keymap_ok && unknown_actions.is_empty();

            if ctx.json {
                let _ = print_json(&json!({
                    "ok": overall_ok,
                    "path": path.to_string_lossy(),
                    "exit_code": check_code,
                    "stdout": stdout_str,
                    "stderr": stderr_str,
                    "live": {
                        "config_status": host_status,
                        "api_method_count": method_count,
                        "api": api_list,
                        "keymap_check": keymap_check,
                    }
                }));
            } else {
                if !stdout_str.is_empty() {
                    print!("{stdout_str}");
                }
                if !stderr_str.is_empty() {
                    eprint!("{stderr_str}");
                }
                if check_ok && stdout_str.is_empty() && stderr_str.is_empty() {
                    println!("check: ok ({})", path.display());
                }
                let state = host_status
                    .get("state")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown");
                let gen = host_status
                    .get("generation")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                println!(
                    "live: state={state} generation={gen} methods={method_count} conflicts={} unknown_actions={}",
                    conflicts.len(),
                    unknown_actions.len()
                );
                if let Some(err) = live_error {
                    eprintln!("live error: {err}");
                }
                print_keymap_check_issues(&conflicts, &unknown_actions, &keymap_warnings);
            }
            Ok(if overall_ok {
                EXIT_OK
            } else if !check_ok {
                check_code.clamp(1, 255)
            } else {
                EXIT_ERR
            })
        }
        "reload" => {
            if !rest.is_empty() {
                return Err(format!(
                    "unexpected argument `{}` for config reload",
                    rest[0]
                ));
            }
            match transport::call(&ctx.client, "config.reload", Some(json!({})), false) {
                Ok(val) => {
                    if ctx.json {
                        let _ = print_json(&val);
                    } else {
                        let ok = val.get("ok").and_then(Value::as_bool).unwrap_or(true);
                        let gen = val.get("generation").and_then(Value::as_u64);
                        if let Some(err) = val.get("error").and_then(Value::as_str) {
                            eprintln!("omg config reload: {err}");
                            return Ok(EXIT_ERR);
                        }
                        match (ok, gen) {
                            (true, Some(g)) => println!("reloaded (generation {g})"),
                            (true, None) => println!("reloaded"),
                            (false, _) => {
                                let _ = print_json(&val);
                                return Ok(EXIT_ERR);
                            }
                        }
                    }
                    let ok = val.get("ok").and_then(Value::as_bool).unwrap_or(true);
                    Ok(if ok { EXIT_OK } else { EXIT_ERR })
                }
                Err(e) => Ok(handle_transport_error(e, ctx.json)),
            }
        }
        "status" => {
            if !rest.is_empty() {
                return Err(format!(
                    "unexpected argument `{}` for config status",
                    rest[0]
                ));
            }
            match transport::call(&ctx.client, "config.status", Some(json!({})), false) {
                Ok(val) => {
                    if ctx.json {
                        let _ = print_json(&val);
                    } else {
                        let state = val
                            .get("state")
                            .and_then(Value::as_str)
                            .unwrap_or("unknown");
                        let gen = val.get("generation").and_then(Value::as_u64).unwrap_or(0);
                        println!("state: {state}");
                        println!("generation: {gen}");
                        if let Some(p) = val.get("config_path").and_then(Value::as_str) {
                            println!("config_path: {p}");
                        }
                        if let Some(err) = val
                            .get("last_error")
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                        {
                            println!("last_error: {err}");
                        }
                    }
                    Ok(EXIT_OK)
                }
                Err(e) => Ok(handle_transport_error(e, ctx.json)),
            }
        }
        other => Err(format!(
            "unknown config subcommand `{other}` (expected path, check, reload, status)"
        )),
    }
}

// ---------------------------------------------------------------------------
// do
// ---------------------------------------------------------------------------

pub fn cmd_do(args: &[String], ctx: &GlobalContext) -> Result<i32, String> {
    let mut script: Option<String> = None;
    let mut action: Option<String> = None;
    let mut script_args: Vec<String> = Vec::new();
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        if arg == "--" {
            script_args.extend_from_slice(&args[i + 1..]);
            break;
        }
        if arg == "--action" {
            let val = args
                .get(i + 1)
                .ok_or_else(|| "--action requires an action name".to_owned())?;
            action = Some(val.clone());
            i += 2;
            continue;
        }
        if let Some(val) = arg.strip_prefix("--action=") {
            if val.is_empty() {
                return Err("--action requires a non-empty action name".to_owned());
            }
            action = Some(val.to_owned());
            i += 1;
            continue;
        }
        if script.is_none() {
            if arg.starts_with('-') {
                return Err(format!("unknown option `{arg}` for do"));
            }
            script = Some(arg.clone());
        } else {
            script_args.push(arg.clone());
        }
        i += 1;
    }

    let Some(script_path) = script else {
        return Err("missing <script> argument for do".to_owned());
    };
    let Some(lua_bin) = resolve_lua_binary() else {
        return Ok(handle_transport_error(
            TransportError::Unavailable(
                "bundled `omg-lua` binary not found (set OMG_LUA_BIN or install OMG)".to_owned(),
            ),
            ctx.json,
        ));
    };

    let socket_path = resolve_socket_path(&ctx.client);
    let mut cmd = Command::new(&lua_bin);
    cmd.arg("run").arg(&script_path);
    if let Some(ref act) = action {
        cmd.arg("--action").arg(act);
    }
    cmd.arg("--socket").arg(&socket_path);
    if !script_args.is_empty() {
        cmd.arg("--").args(&script_args);
    }

    let status = cmd
        .status()
        .map_err(|e| format!("failed to run `{}`: {e}", lua_bin.display()))?;
    Ok(status
        .code()
        .unwrap_or(if status.success() { EXIT_OK } else { EXIT_ERR })
        .clamp(0, 255))
}

// ---------------------------------------------------------------------------
// api
// ---------------------------------------------------------------------------

pub fn cmd_api(args: &[String], ctx: &GlobalContext) -> Result<i32, String> {
    let Some(sub) = args.first().map(String::as_str) else {
        return Err("missing api subcommand (expected list, describe, call)".to_owned());
    };
    let rest = &args[1..];
    match sub {
        "list" => {
            let mut family: Option<String> = None;
            let mut i = 0;
            while i < rest.len() {
                match rest[i].as_str() {
                    "--family" => {
                        let val = rest
                            .get(i + 1)
                            .ok_or_else(|| "--family requires a family name".to_owned())?;
                        family = Some(val.clone());
                        i += 2;
                    }
                    s if s.starts_with("--family=") => {
                        family = Some(s["--family=".len()..].to_owned());
                        i += 1;
                    }
                    other => return Err(format!("unknown option `{other}` for api list")),
                }
            }
            let mut params = Map::new();
            if let Some(f) = family {
                params.insert("family".to_owned(), Value::String(f));
            }
            match transport::call(
                &ctx.client,
                method::API_LIST,
                Some(Value::Object(params)),
                false,
            ) {
                Ok(val) => {
                    if ctx.json {
                        let _ = print_json(&val);
                    } else if let Some(methods) = val.get("methods").and_then(Value::as_array) {
                        for item in methods {
                            let name = item.get("name").and_then(Value::as_str).unwrap_or("-");
                            let fam = item.get("family").and_then(Value::as_str).unwrap_or("-");
                            let cap = item
                                .get("capability")
                                .and_then(Value::as_str)
                                .unwrap_or("-");
                            let summary = item.get("summary").and_then(Value::as_str).unwrap_or("");
                            println!("{name}\t{fam}\t{cap}\t{summary}");
                        }
                    } else {
                        let _ = print_json(&val);
                    }
                    Ok(EXIT_OK)
                }
                Err(e) => Ok(handle_transport_error(e, ctx.json)),
            }
        }
        "describe" => {
            let Some(target) = rest.first() else {
                return Err("api describe requires a <method> name".to_owned());
            };
            if rest.len() > 1 {
                return Err(format!(
                    "unexpected argument `{}` for api describe",
                    rest[1]
                ));
            }
            match transport::call(
                &ctx.client,
                method::API_DESCRIBE,
                Some(json!({ "name": target })),
                false,
            ) {
                Ok(val) => {
                    let _ = print_json(&val);
                    Ok(EXIT_OK)
                }
                Err(e) => Ok(handle_transport_error(e, ctx.json)),
            }
        }
        "call" => {
            let Some(rpc_method) = rest.first() else {
                return Err("api call requires a <method> name".to_owned());
            };
            if rest.len() > 2 {
                return Err(format!("unexpected argument `{}` for api call", rest[2]));
            }
            let params = if let Some(raw_json) = rest.get(1) {
                let parsed: Value = serde_json::from_str(raw_json)
                    .map_err(|e| format!("invalid JSON params for api call: {e}"))?;
                Some(parsed)
            } else {
                Some(json!({}))
            };
            match transport::call(&ctx.client, rpc_method, params, false) {
                Ok(val) => {
                    let _ = print_json(&val);
                    Ok(EXIT_OK)
                }
                Err(e) => Ok(handle_transport_error(e, ctx.json)),
            }
        }
        other => Err(format!(
            "unknown api subcommand `{other}` (expected list, describe, call)"
        )),
    }
}

// ---------------------------------------------------------------------------
// events (v2)
// ---------------------------------------------------------------------------

pub fn cmd_events(args: &[String], ctx: &GlobalContext) -> Result<i32, String> {
    let mut topics: Vec<String> = Vec::new();
    let mut snapshot = false;
    let mut filter = Map::new();
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--topic" => {
                let val = args
                    .get(i + 1)
                    .ok_or_else(|| "--topic requires a topic name".to_owned())?;
                topics.push(val.clone());
                i += 2;
            }
            s if s.starts_with("--topic=") => {
                let val = &s["--topic=".len()..];
                if val.is_empty() {
                    return Err("--topic requires a non-empty topic name".to_owned());
                }
                topics.push(val.to_owned());
                i += 1;
            }
            "--topics" => {
                let raw = args
                    .get(i + 1)
                    .ok_or_else(|| "--topics requires comma-separated topic names".to_owned())?;
                topics.extend(raw.split(',').filter(|t| !t.is_empty()).map(str::to_owned));
                i += 2;
            }
            s if s.starts_with("--topics=") => {
                topics.extend(
                    s["--topics=".len()..]
                        .split(',')
                        .filter(|t| !t.is_empty())
                        .map(str::to_owned),
                );
                i += 1;
            }
            "--snapshot" => {
                snapshot = true;
                i += 1;
            }
            "--pane" => {
                let val = args
                    .get(i + 1)
                    .ok_or_else(|| "--pane requires a pane id".to_owned())?;
                filter.insert("pane_id".to_owned(), Value::String(val.clone()));
                i += 2;
            }
            "--tab" => {
                let val = args
                    .get(i + 1)
                    .ok_or_else(|| "--tab requires a tab id".to_owned())?;
                filter.insert("tab_id".to_owned(), Value::String(val.clone()));
                i += 2;
            }
            "--window" => {
                let val = args
                    .get(i + 1)
                    .ok_or_else(|| "--window requires a window id".to_owned())?;
                filter.insert("window_id".to_owned(), Value::String(val.clone()));
                i += 2;
            }
            other => return Err(format!("unknown option `{other}` for events")),
        }
    }

    if topics.is_empty() {
        topics = ALL_TOPICS.iter().map(|s| (*s).to_owned()).collect();
    }
    let filter_val = if filter.is_empty() {
        None
    } else {
        Some(Value::Object(filter))
    };

    let stop = install_sigint_flag();
    let json_mode = ctx.json;
    match transport::stream_v2_events(
        &ctx.client,
        &topics,
        filter_val,
        snapshot,
        false,
        stop,
        |snap| {
            let mut out = io::stdout().lock();
            if json_mode {
                let payload = json!({ "snapshot": snap });
                serde_json::to_writer(&mut out, &payload)
                    .map_err(|e| io::Error::other(e.to_string()))?;
                out.write_all(b"\n")?;
            } else {
                let compact = serde_json::to_string(&snap).unwrap_or_else(|_| "{}".to_owned());
                writeln!(out, "snapshot\t{compact}")?;
            }
            out.flush()?;
            Ok(())
        },
        |notif| {
            let mut out = io::stdout().lock();
            if json_mode {
                let payload = notif.params.unwrap_or(Value::Null);
                serde_json::to_writer(&mut out, &payload)
                    .map_err(|e| io::Error::other(e.to_string()))?;
                out.write_all(b"\n")?;
            } else if notif.method == method::EVENTS_OVERFLOW {
                if let Some(p) = notif.params {
                    let sub = p.get("subscription").and_then(Value::as_str).unwrap_or("-");
                    let dropped = p.get("dropped").and_then(Value::as_u64).unwrap_or(0);
                    let last_seq = p.get("last_seq").and_then(Value::as_u64).unwrap_or(0);
                    writeln!(
                        out,
                        "overflow\tsubscription={sub}\tdropped={dropped}\tlast_seq={last_seq}"
                    )?;
                }
            } else if let Some(p) = notif.params {
                let ts = p.get("ts_ms").and_then(Value::as_u64).unwrap_or(0);
                let seq = p.get("seq").and_then(Value::as_u64).unwrap_or(0);
                let topic = p.get("topic").and_then(Value::as_str).unwrap_or("event");
                let data = p.get("data").cloned().unwrap_or(Value::Null);
                let compact = serde_json::to_string(&data).unwrap_or_else(|_| "null".to_owned());
                writeln!(out, "{ts}\t#{seq}\t{topic}\t{compact}")?;
            }
            out.flush()?;
            Ok(true)
        },
    ) {
        Ok(()) => Ok(EXIT_OK),
        Err(e) => Ok(handle_transport_error(e, ctx.json)),
    }
}

// ---------------------------------------------------------------------------
// keymap
// ---------------------------------------------------------------------------

pub fn cmd_keymap(args: &[String], ctx: &GlobalContext) -> Result<i32, String> {
    let mut sub = "all";
    let mut rest = args;
    if let Some(first) = args.first().map(String::as_str) {
        match first {
            "list" | "ls" => {
                sub = "list";
                rest = &args[1..];
            }
            "check" => {
                sub = "check";
                rest = &args[1..];
            }
            s if s.starts_with('-') => {}
            other => {
                return Err(format!(
                    "unknown keymap subcommand `{other}` (expected list or check)"
                ));
            }
        }
    }

    let mut mode_filter: Option<String> = None;
    let mut i = 0;
    while i < rest.len() {
        match rest[i].as_str() {
            "--mode" => {
                let val = rest
                    .get(i + 1)
                    .ok_or_else(|| "--mode requires a mode name".to_owned())?;
                mode_filter = Some(val.clone());
                i += 2;
            }
            s if s.starts_with("--mode=") => {
                mode_filter = Some(s["--mode=".len()..].to_owned());
                i += 1;
            }
            other => {
                return Err(format!("unknown option `{other}` for keymap"));
            }
        }
    }

    if sub == "check" {
        if mode_filter.is_some() {
            return Err("--mode is not supported with `omg keymap check`".to_owned());
        }
        return match transport::call(&ctx.client, method::KEYMAP_CHECK, Some(json!({})), false) {
            Ok(check_val) => {
                let conflicts = check_val
                    .get("conflicts")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let unknown_actions = check_val
                    .get("unknown_actions")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let warnings = check_val
                    .get("warnings")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let ok = check_val
                    .get("ok")
                    .and_then(Value::as_bool)
                    .unwrap_or(unknown_actions.is_empty());

                if ctx.json {
                    let _ = print_json(&check_val);
                } else if conflicts.is_empty() && unknown_actions.is_empty() && warnings.is_empty()
                {
                    println!("keymap: ok (no conflicts or unknown actions)");
                } else {
                    print_keymap_check_issues(&conflicts, &unknown_actions, &warnings);
                }
                Ok(if ok && unknown_actions.is_empty() {
                    EXIT_OK
                } else {
                    EXIT_ERR
                })
            }
            Err(e) => Ok(handle_transport_error(e, ctx.json)),
        };
    }

    let mut list_params = Map::new();
    if let Some(m) = mode_filter {
        list_params.insert("mode".to_owned(), Value::String(m));
    }
    let list_val = match transport::call(
        &ctx.client,
        method::KEYMAP_LIST,
        Some(Value::Object(list_params)),
        false,
    ) {
        Ok(v) => v,
        Err(e) => return Ok(handle_transport_error(e, ctx.json)),
    };

    if sub == "list" {
        if ctx.json {
            let _ = print_json(&list_val);
        } else {
            print_keymap_list(&list_val);
        }
        return Ok(EXIT_OK);
    }

    // Default `omg keymap`: merge `keymap.list` and `keymap.check`.
    let check_val = match transport::call(&ctx.client, method::KEYMAP_CHECK, Some(json!({})), false)
    {
        Ok(v) => v,
        Err(e) => return Ok(handle_transport_error(e, ctx.json)),
    };

    let conflicts = check_val
        .get("conflicts")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let unknown_actions = check_val
        .get("unknown_actions")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let warnings = check_val
        .get("warnings")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let ok = check_val
        .get("ok")
        .and_then(Value::as_bool)
        .unwrap_or(unknown_actions.is_empty());

    if ctx.json {
        let _ = print_json(&json!({
            "ok": ok,
            "generation": list_val.get("generation").cloned().unwrap_or(Value::Null),
            "active_modes": list_val.get("active_modes").cloned().unwrap_or_else(|| json!([])),
            "bindings": list_val.get("bindings").cloned().unwrap_or_else(|| json!([])),
            "modes": list_val.get("modes").cloned().unwrap_or_else(|| json!([])),
            "conflicts": conflicts,
            "unknown_actions": unknown_actions,
            "warnings": warnings,
        }));
    } else {
        print_keymap_list(&list_val);
        if !conflicts.is_empty() || !unknown_actions.is_empty() || !warnings.is_empty() {
            println!();
            print_keymap_check_issues(&conflicts, &unknown_actions, &warnings);
        }
    }
    Ok(EXIT_OK)
}

fn print_keymap_list(list_val: &Value) {
    let bindings = list_val
        .get("bindings")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    println!("KEY\tTARGET\tWHEN\tSOURCE\tSTATUS");
    for b in bindings {
        let key = b.get("key").and_then(Value::as_str).unwrap_or("-");
        let target = if let Some(act) = b.get("action").and_then(Value::as_str) {
            act.to_owned()
        } else if let Some(cb) = b.get("callback_id").and_then(Value::as_str) {
            format!("lua:{cb}")
        } else {
            "-".to_owned()
        };
        let when = b
            .get("when")
            .and_then(Value::as_str)
            .unwrap_or("terminal_or_layer");
        let source = b
            .get("source")
            .and_then(Value::as_str)
            .or_else(|| b.get("source_kind").and_then(Value::as_str))
            .unwrap_or("-");
        let status = if b.get("shadowed").and_then(Value::as_bool).unwrap_or(false) {
            "shadowed"
        } else {
            "active"
        };
        println!("{key}\t{target}\t{when}\t{source}\t{status}");
    }

    if let Some(modes) = list_val.get("modes").and_then(Value::as_array) {
        if !modes.is_empty() {
            println!();
            println!("MODE\tEXCLUSIVE\tSOURCE");
            for m in modes {
                let name = m.get("name").and_then(Value::as_str).unwrap_or("-");
                let exclusive = m.get("exclusive").and_then(Value::as_bool).unwrap_or(false);
                let source = m.get("source").and_then(Value::as_str).unwrap_or("-");
                println!("{name}\t{exclusive}\t{source}");
            }
        }
    }
}

fn print_keymap_check_issues(conflicts: &[Value], unknown_actions: &[Value], warnings: &[Value]) {
    for c in conflicts {
        let key = c.get("key").and_then(Value::as_str).unwrap_or("-");
        if let Some(msg) = c.get("message").and_then(Value::as_str) {
            println!("conflict: {key}: {msg}");
        } else {
            let winner = c
                .get("winner")
                .and_then(|w| w.get("source").and_then(Value::as_str))
                .unwrap_or("unknown");
            let shadowed = c
                .get("shadowed")
                .and_then(|s| s.get("source").and_then(Value::as_str))
                .unwrap_or("unknown");
            println!("conflict: {key} ({winner} shadows {shadowed})");
        }
    }
    for u in unknown_actions {
        let key = u.get("key").and_then(Value::as_str).unwrap_or("-");
        let action = u.get("action").and_then(Value::as_str).unwrap_or("-");
        let source = u.get("source").and_then(Value::as_str).unwrap_or("-");
        if let Some(msg) = u.get("message").and_then(Value::as_str) {
            eprintln!("unknown action: {key} -> {action} ({source}): {msg}");
        } else {
            eprintln!("unknown action: {key} -> {action} ({source})");
        }
    }
    for w in warnings {
        let source = w.get("source").and_then(Value::as_str).unwrap_or("-");
        let msg = w.get("message").and_then(Value::as_str).unwrap_or("-");
        eprintln!("warning: {source}: {msg}");
    }
}
