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
        error_code, DoctorResult, Pane, ReadResult, Tab, WaitResult, Window, Workspace,
        MAX_READ_BYTES,
    },
    transport::{
        self, detect_channel, enclosing_app_bundle, read_bundle_version, resolve_socket_path,
        CallerAnchors, ClientOptions, TransportError,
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
