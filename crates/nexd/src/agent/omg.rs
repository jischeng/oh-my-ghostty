//! The OMG agent entry point. Keep plugin actions and Rex's host selection
//! out of this CLI. Local jobs and capture share Nex's Rex-compatible client.
//! Managed operations use the authenticated app connection and its pane model.
use super::{Args, Cx, Fail, GUIDE, VALUE_OPTIONS, fail, full_id, print_json, short, skill, wire_id};
use nex_core::{
    client::{ClientEvent, Connection},
    paths::{self, Endpoint},
    proto::{
        ClientMsg, ConnectionState, InputResult, Model, PaneInfo, PaneLocation, PaneSubmission, Reply, Request,
        ServerMsg, SplitDirection,
    },
};
use serde_json::{Value as Json, json};
use std::{
    env,
    io::{self, Write},
    sync::mpsc::{Receiver, channel},
    time::{Duration, Instant},
};

const USAGE: &str = "\
OMG terminal commands
  omg skill show | status [--json] | setup|remove [--dry-run]
  omg whoami [--json]
  omg ls [--json]
  omg block ls (-s SESSION | -A) [--json]
  omg new --local [LABEL] [-c DIR] [--json] [-- COMMAND...]
  omg run --local -s SESSION [--split DIR -b BLOCK] [OPTIONS] -- COMMAND...
      --label NAME  --keep-open  --focus=false  --wait  --json  --ratio PCT
      -c DIR  --shell SHELL|none  --interactive  --env NAME=VALUE
  omg wait [--for 30s] [--json] BLOCK
  omg capture -s SESSION -b BLOCK [--trim] [--format text|html|vt]
  omg ssh -s SESSION HOST [--json]
  omg split TARGET right|left|above|below [--json]
  omg exec TARGET [--timeout-ms 1..30000] -- COMMAND...
  omg send TARGET --submit -- TEXT

TARGET = -s SESSION -b BLOCK (--host HOST | --local) --generation GENERATION
Use IDs and context.generation from omg block ls --json. Read omg skill show
for examples. Only omg ssh opens a new managed SSH connection by host name.
";

pub fn run(words: &[String]) -> Result<i32, Fail> {
    let (command, rest) = match words {
        [a, b, rest @ ..] if a == "block" && b == "ls" => ("block ls", rest),
        [a, rest @ ..] => (a.as_str(), rest),
        [] => ("help", &[][..]),
    };
    let mut values = VALUE_OPTIONS.to_vec();
    values.extend(["--host", "--generation", "--timeout-ms"]);
    let args = Args::parse(rest, &values);
    if matches!(command, "help" | "--help" | "-h") || args.has("--help") || args.has("-h") {
        print!("{USAGE}");
        return Ok(0);
    }
    match command {
        "skill" => return skill(&args),
        "__internal" => return internal(&args),
        _ => {}
    }
    validate(command, &args, &values)?;
    let ep = endpoint()?;
    match command {
        "new" | "run" | "capture" | "wait" | "ls" => compatibility(&ep, command, &args),
        _ => native::run(&ep, command, &args),
    }
}

fn internal(args: &Args) -> Result<i32, Fail> {
    match args.words.first().map(String::as_str) {
        Some("skill") => print!("{GUIDE}"),
        Some("session-start") => {
            // A shared agent process may have inherited another pane's
            // environment. Do not claim an ID, even when it is still live.
            if env::var("TERM_PROGRAM").as_deref() == Ok("OMG")
                && env::var("OMG_PANE_ID")
                    .ok()
                    .and_then(|p| p.parse::<u64>().ok())
                    .is_some()
                && env::var_os("OMG_SERVER_PID").is_some()
                && endpoint().is_ok()
            {
                println!(
                    "This shell has an OMG (Oh My Ghostty) controller. Read the omg skill or run `\"$OMG_CLI\" skill show`. Use explicit session and block IDs from `\"$OMG_CLI\" block ls -A --json`. A shared background agent's inherited pane and whoami may belong to another session. Confirm the target before acting. Managed SSH commands use omg exec with the exact host and generation. Stop on an unknown or disconnected target. Never retry remotely requested work locally."
                );
            }
        }
        _ => return fail("expected skill or session-start", 2),
    }
    Ok(0)
}

fn endpoint() -> Result<Endpoint, Fail> {
    let ep = paths::read_endpoint().ok_or_else(|| ("No running OMG server in this profile".into(), 1))?;
    if let Some(pid) = env::var_os("OMG_SERVER_PID")
        && pid.to_str() != Some(&ep.pid.to_string())
    {
        return fail("The OMG server changed. Check the originating pane.", 1);
    }
    Ok(ep)
}

fn id(kind: &str, text: &str) -> Result<u64, Fail> {
    let number = if text.starts_with(kind) {
        short(text)
    } else {
        text.to_owned()
    };
    if let Ok(n) = number.parse::<u64>()
        && n != 0
        && (n.to_string() == text || wire_id(kind, n) == text)
    {
        return Ok(n);
    }
    fail(format!("expected a complete OMG {kind} ID or number"), 2)
}

fn required<'a>(args: &'a Args, name: &str) -> Result<&'a str, Fail> {
    args.get(&[name])
        .filter(|s| !s.is_empty())
        .ok_or_else(|| (format!("{name} is required"), 2))
}

// Rex tolerates unrelated flags. Dropping an unknown host, target or mode
// option could execute on the wrong machine, so check the OMG surface first.
fn validate(command: &str, args: &Args, values: &[&str]) -> Result<(), Fail> {
    let allowed: &[&str] = match command {
        "ls" | "whoami" => &["--json"],
        "block ls" => &["-s", "-A", "--json"],
        "ssh" => &["-s", "--json"],
        "new" => &[
            "--local",
            "-c",
            "--shell",
            "--interactive",
            "--env",
            "--keep-open",
            "--json",
        ],
        "run" => &[
            "--local",
            "-s",
            "-b",
            "--split",
            "--ratio",
            "--label",
            "--focus",
            "--keep-open",
            "--wait",
            "--json",
            "-c",
            "--env",
            "--shell",
            "--interactive",
        ],
        "capture" => &["-s", "-b", "--trim", "--format"],
        "wait" => &["--for", "--json"],
        "exec" => &["-s", "-b", "--local", "--host", "--generation", "--timeout-ms"],
        "split" => &["-s", "-b", "--local", "--host", "--generation", "--json"],
        "send" => &["-s", "-b", "--local", "--host", "--generation", "--submit"],
        _ => return fail(format!("unsupported command {command}. Run omg --help"), 2),
    };
    for (i, (key, value)) in args.options.iter().enumerate() {
        if !allowed.contains(&key.as_str()) || key != "--env" && args.options[..i].iter().any(|(k, _)| k == key) {
            return fail(format!("unexpected or repeated option {key} for {command}"), 2);
        }
        if values.contains(&key.as_str()) {
            if value.as_deref().is_none_or(|s| s.is_empty() || s.starts_with('-')) {
                return fail(format!("expected a value for {key}"), 2);
            }
        } else if let Some(v) = value
            && !(key == "--focus" && matches!(v.as_str(), "true" | "false"))
        {
            return fail(format!("invalid value for {key}"), 2);
        }
    }
    let words = args.words.len();
    if !match command {
        "ssh" | "split" | "wait" => words == 1,
        "new" => words <= 1 && args.words.iter().all(|s| !s.starts_with('-')),
        _ => words == 0,
    } || (!args.command.is_empty() && !matches!(command, "new" | "run" | "exec" | "send"))
    {
        return fail(format!("unexpected arguments for {command}. Run omg --help"), 2);
    }
    if matches!(command, "new" | "run") && !args.has("--local") {
        return fail("local jobs require --local. Use omg exec for a managed SSH pane", 2);
    }
    if let Some(cwd) = args.get(&["-c"])
        && !std::path::Path::new(cwd).is_dir()
    {
        return fail("local working directory is unavailable", 2);
    }
    if command == "run" && (args.has("--split") != args.has("-b") || args.has("--ratio") && !args.has("--split")) {
        return fail("use --split with -b to anchor a split", 2);
    }
    if command == "block ls" && args.has("-A") == args.has("-s") {
        return fail("choose -s SESSION or -A", 2);
    }
    if allowed.contains(&"-s") && !args.has("-A") {
        id("session", required(args, "-s")?)?;
    }
    if allowed.contains(&"-b") && (command != "run" || args.has("--split")) {
        id("block", required(args, "-b")?)?;
    }
    if matches!(command, "exec" | "split" | "send") {
        required(args, "--generation")?;
        if args.has("--local") == args.has("--host") {
            return fail("choose --host HOST or --local", 2);
        }
    }
    if matches!(command, "exec" | "run") && args.command.is_empty() {
        return fail("give a command after --", 2);
    }
    if command == "send" && (!args.has("--submit") || args.command.len() != 1) {
        return fail("send requires --submit -- TEXT (one quoted argument)", 2);
    }
    Ok(())
}

fn compatibility(ep: &Endpoint, command: &str, args: &Args) -> Result<i32, Fail> {
    // Never use the launching shell's REX_SERVER or REX_BLOCK, or fall
    // through to the app's plugin interface on a missing listener.
    let listener = ep
        .rex_listeners
        .first()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ("OMG compatibility listener is disabled".into(), 1))?;
    let endpoint = match listener.strip_prefix("unix://") {
        Some(path) => paths::unix_endpoint(std::path::Path::new(path)),
        None => listener.clone(),
    };
    let mut cx = Cx::connect(Some(endpoint), args.has("--json"))?;
    cx.me = env::var("OMG_PANE_ID").ok().and_then(|b| full_id("block", &b));
    if cx.call("server.status", Json::Null)?["pid"] != ep.pid {
        return fail("OMG server changed", 1);
    }
    match command {
        "ls" => cx.ls(args),
        "new" => cx.new_session(args),
        "run" => cx.run(args),
        "capture" => cx.capture(args),
        "wait" => {
            let bid = wire_id("block", id("block", &args.words[0])?);
            let limit = args
                .get(&["--for"])
                .map(|s| super::parse_duration(s).ok_or_else(|| ("invalid duration".into(), 2)))
                .transpose()?;
            cx.wait_block(&bid, limit, cx.json)
        }
        _ => unreachable!(),
    }
}

mod native;
