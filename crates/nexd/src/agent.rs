//! The `rex` commands agents (and people) use in an OMG pane: `ls`, `whoami`,
//! `new`, `run`, `send`, `send-key`, `capture`, `wait`, `block ls`, and the
//! agent integration (`skill`, `__internal`). They speak Rex's control
//! protocol to the session server (`REX_SERVER`), so they work with no Rex
//! installed and without the app open. The plugin commands in rex.rs go
//! through the app.

use crate::rexwire::{Client, Refused};
use serde_json::{Value as Json, json};
use std::io::{IsTerminal, Read};
use std::time::{Duration, Instant};

pub mod omg;

pub const GUIDE: &str = include_str!("guide.md");

const USAGE: &str = "\
Rex-compatible commands for the OMG terminal. For the OMG agent CLI, run `omg --help`.

Usage:
  rex ls [--json] [-q]                       list sessions
  rex whoami [--json]                        the server, and where this pane is
  rex new [LABEL] [-c DIR] [-- COMMAND...]   create a session
  rex run [flags] -- COMMAND...              run a command in a new tab or pane
      --split right|left|above|below  -b BLOCK  -s SESSION  -c DIR  --ratio PCT
      --label TEXT  --focus=false  --keep-open  --wait  --json
      --env NAME=VALUE  --interactive  --shell SHELL|none
  rex send [-b BLOCK] [--submit] [TEXT]      type text (stdin when TEXT is omitted)
  rex send-key [-b BLOCK] KEY...             press keys: enter, escape, ctrl+c, up …
  rex capture [-b BLOCK] [--trim] [--format text|html|vt]
  rex wait [--for DURATION] [--json] TARGET  wait for a block's program to end
  rex block ls [-s SESSION] [-A] [--json] [-q]
  rex skill show                            read the OMG agent guide

Plugin commands: do, window new, split, focus, api call, block close|inspect|call,
config check|reload.

Blocks are given by ID, number (REX_BLOCK), label or ID suffix. Run
`rex skill show` for the guide agents read.
";

type Fail = (String, i32);

fn fail<T>(message: impl Into<String>, code: i32) -> Result<T, Fail> {
    Err((message.into(), code))
}

fn refused(r: Refused) -> Fail {
    let code = match r.code.as_str() {
        "not_found" | "session_not_found" => 3,
        "bad_request" => 2,
        _ => 1,
    };
    (r.message, code)
}

/// Whether `words` (the command line after global options) is one of these
/// commands.
pub fn handles(words: &[String]) -> bool {
    let w: Vec<&str> = words.iter().map(String::as_str).collect();
    matches!(
        w.as_slice(),
        ["ls" | "list" | "whoami" | "new" | "run" | "send" | "send-key" | "capture" | "wait" | "skill" | "__internal" | "help" | "--help" | "-h", ..]
            | ["block", "ls" | "list", ..]
    )
}

/// Runs a command `handles` accepted; the exit status.
pub fn run(words: &[String], server: Option<String>, json_flag: bool) -> Result<i32, Fail> {
    let w: Vec<&str> = words.iter().map(String::as_str).collect();
    let (command, rest): (&str, &[String]) = match w.as_slice() {
        ["block", _, ..] => ("block ls", &words[2..]),
        [first, ..] => (first, &words[1..]),
        [] => return fail("no command", 2),
    };
    // `send`'s text is the rest of the line from its first word on, as
    // written (`rex send -b 7 ls -l`).
    let args = if command == "send" { Args::parse_send(rest)? } else { Args::parse(rest, VALUE_OPTIONS) };
    if args.has("-h") || args.has("--help") || matches!(command, "help" | "--help" | "-h") {
        print!("{USAGE}");
        return Ok(0);
    }
    if let Some(name) = empty_target(&args) {
        return fail(format!("rex {command}: {name} is empty"), 2);
    }
    // A misplaced Rex server flag used to be silently discarded. An
    // explicit destination must never turn into a local invocation.
    if args.has("-S") || args.has("--server") || args.has("--host") {
        return fail("put a Rex endpoint before the command, or use omg exec for a managed SSH pane", 2);
    }
    let json = json_flag || args.has("--json");
    match command {
        "skill" if args.words.first().map(String::as_str) == Some("show") => return skill(&args),
        "skill" => return fail("Use `omg skill` for OMG. Manage Rex in a Rex terminal.", 2),
        // An existing upstream hook may also run in OMG. The opt-in OMG
        // hook owns startup context. Never inject it twice or after opt-out.
        "__internal" if args.words.first().map(String::as_str) == Some("session-start") => return Ok(0),
        "__internal" if args.words.first().map(String::as_str) == Some("skill") => {
            print!("{GUIDE}");
            return Ok(0);
        }
        "__internal" => return fail("rex __internal: skill or session-start", 2),
        _ => {}
    }
    let mut cx = Cx::connect(server, json)?;
    match command {
        "ls" | "list" => cx.ls(&args),
        "whoami" => cx.whoami(),
        "new" => cx.new_session(&args),
        "run" => cx.run(&args),
        "send" => cx.send(&args),
        "send-key" => cx.send_key(&args),
        "capture" => cx.capture(&args),
        "wait" => cx.wait(&args),
        "block ls" => cx.block_ls(&args),
        other => fail(format!("OMG's rex command does not support `{other}`"), 2),
    }
}

/// Options that take a value.
const VALUE_OPTIONS: &[&str] = &[
    "-b", "--block", "-s", "--session", "-w", "--window", "-c", "--cwd", "--split", "--ratio", "--label", "--shell",
    "--env", "--format", "--for", "--action", "--agent", "-S", "--server", "--timeout", "--color",
];

/// A command line after the command: options, words, and what follows `--`.
#[derive(Debug, Default)]
struct Args {
    options: Vec<(String, Option<String>)>,
    words: Vec<String>,
    command: Vec<String>,
}

impl Args {
    fn parse(args: &[String], with_value: &[&str]) -> Args {
        let mut out = Args::default();
        let mut i = 0;
        while i < args.len() {
            let a = &args[i];
            if a == "--" {
                out.command = args[i + 1..].to_vec();
                break;
            }
            if a.starts_with("--") && a.len() > 2 {
                if let Some((k, v)) = a.split_once('=') {
                    out.options.push((k.to_owned(), Some(v.to_owned())));
                } else if with_value.contains(&a.as_str()) {
                    i += 1;
                    out.options.push((a.clone(), args.get(i).cloned()));
                } else {
                    out.options.push((a.clone(), None));
                }
            } else if a.starts_with('-') && a.len() == 2 {
                if with_value.contains(&a.as_str()) {
                    i += 1;
                    out.options.push((a.clone(), args.get(i).cloned()));
                } else {
                    out.options.push((a.clone(), None));
                }
            } else {
                out.words.push(a.clone());
            }
            i += 1;
        }
        out
    }

    /// `rex send`'s line: its own options, then the text, which is the
    /// rest from the first word on as written (`rex send -b 7 ls -l`), or
    /// all after `--`. Any other option is refused, so text that starts with
    /// `-` is never taken for one and dropped: it goes after `--`.
    fn parse_send(args: &[String]) -> Result<Args, Fail> {
        const VALUE: &[&str] = &["-b", "--block", "-s", "--session"];
        const FLAGS: &[&str] = &["--submit", "--json", "-h", "--help"];
        let mut out = Args::default();
        let mut i = 0;
        while i < args.len() {
            let a = args[i].as_str();
            if a == "--" {
                out.command = args[i + 1..].to_vec();
                break;
            }
            if !a.starts_with('-') || a == "-" {
                out.words = args[i..].to_vec();
                break;
            }
            let (name, value) = match a.split_once('=') {
                Some((k, v)) if k.starts_with("--") => (k, Some(v.to_owned())),
                _ => (a, None),
            };
            if VALUE.contains(&name) {
                let value = match value {
                    Some(v) => Some(v),
                    None => {
                        i += 1;
                        args.get(i).cloned()
                    }
                };
                if value.is_none() {
                    return fail(format!("rex send: {name} takes a value"), 2);
                }
                out.options.push((name.to_owned(), value));
            } else if FLAGS.contains(&name) {
                out.options.push((name.to_owned(), value));
            } else {
                return fail(format!("rex send: unknown option {a} (put text that starts with - after --)"), 2);
            }
            i += 1;
        }
        Ok(out)
    }

    fn has(&self, name: &str) -> bool {
        self.options.iter().any(|(k, _)| k == name)
    }

    /// The last value of any of `names`.
    fn get(&self, names: &[&str]) -> Option<&str> {
        self.options.iter().rev().find(|(k, _)| names.contains(&k.as_str())).and_then(|(_, v)| v.as_deref())
    }

    fn all(&self, name: &str) -> Vec<&str> {
        self.options.iter().filter(|(k, _)| k == name).filter_map(|(_, v)| v.as_deref()).collect()
    }

    /// A boolean option: `--x`, `--x=true`, `--x=false`.
    fn flag(&self, name: &str, default: bool) -> bool {
        match self.options.iter().rev().find(|(k, _)| k == name) {
            None => default,
            Some((_, None)) => true,
            Some((_, Some(v))) => !matches!(v.as_str(), "false" | "0" | "no"),
        }
    }
}

fn wire_id(kind: &str, n: u64) -> String {
    format!("{kind}:00000000-0000-4000-8000-{n:012x}")
}

/// `block:…` for a number or an ID, else `None` (a label or a suffix).
pub fn full_id(prefix: &str, s: &str) -> Option<String> {
    if !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()) {
        return s.parse::<u64>().ok().map(|n| wire_id(prefix, n));
    }
    s.strip_prefix(prefix).and_then(|r| r.strip_prefix(':')).map(|_| s.to_owned())
}

/// The number at the end of a Nex ID (`block:…-000000000007` → `7`).
pub fn short(id: &str) -> String {
    id.rsplit('-')
        .next()
        .and_then(|tail| u64::from_str_radix(tail, 16).ok())
        .map(|n| n.to_string())
        .unwrap_or_else(|| id.to_owned())
}

/// The endpoint `rex` talks to: `-S`, `REX_SERVER`, else the local server's
/// first Rex listener.
fn endpoint(server: Option<String>) -> Result<String, Fail> {
    if let Some(s) = server.filter(|s| !s.is_empty()) {
        return Ok(s);
    }
    if let Ok(s) = std::env::var("REX_SERVER")
        && !s.is_empty()
    {
        return Ok(s);
    }
    nex_core::paths::read_endpoint()
        .and_then(|ep| ep.rex_listeners.into_iter().next())
        .ok_or_else(|| ("OMG's server is unavailable or too old for rex. Restart OMG.".to_owned(), 1))
}

/// Whether there is a server endpoint to talk to (`-S`, `REX_SERVER` or a
/// Rex listener of the local server).
pub fn has_endpoint(server: Option<String>) -> bool {
    endpoint(server).is_ok()
}

struct Cx {
    client: Client,
    json: bool,
    /// This pane, when the command runs in one (`REX_BLOCK`).
    me: Option<String>,
}

fn print_json(v: &Json) {
    println!("{}", serde_json::to_string_pretty(v).unwrap_or_default());
}

impl Cx {
    fn connect(server: Option<String>, json: bool) -> Result<Cx, Fail> {
        let explicit_server = server.is_some();
        let endpoint = endpoint(server)?;
        let client = Client::connect(&endpoint).map_err(|e| (format!("could not reach the server at {endpoint}: {e}"), 1))?;
        let me = if explicit_server {
            None
        } else {
            std::env::var("REX_BLOCK").ok().and_then(|b| full_id("block", &b))
        };
        Ok(Cx { client, json, me })
    }

    fn call(&mut self, method: &str, payload: Json) -> Result<Json, Fail> {
        self.client.request(method, payload).map_err(refused)
    }

    fn status(&mut self, block: &str) -> Result<Json, Fail> {
        self.call("nex.block_status", json!({ "block_id": block }))
    }

    /// This pane's session, if the command runs in a live pane.
    fn my_session(&mut self) -> Option<String> {
        let me = self.me.clone()?;
        let st = self.status(&me).ok()?;
        st["session_id"].as_str().map(str::to_owned)
    }

    fn sessions(&mut self) -> Result<Vec<Json>, Fail> {
        Ok(self.call("session.list", Json::Null)?["sessions"].as_array().cloned().unwrap_or_default())
    }

    /// `-s SESSION`, else this pane's session, else the first one.
    fn session(&mut self, query: Option<&str>) -> Result<String, Fail> {
        match query {
            Some(q) => self.find_session(q)?.ok_or_else(|| (format!("no session {q}"), 3)),
            None => {
                if let Some(s) = self.my_session() {
                    return Ok(s);
                }
                self.sessions()?
                    .first()
                    .and_then(|s| s["session_id"].as_str().map(str::to_owned))
                    .ok_or_else(|| ("there are no sessions".to_owned(), 3))
            }
        }
    }

    fn find_session(&mut self, q: &str) -> Result<Option<String>, Fail> {
        if let Some(id) = full_id("session", q) {
            let known = self.sessions()?.iter().any(|s| s["session_id"] == id.as_str());
            return Ok(known.then_some(id));
        }
        let res = self.call("target.resolve", json!({ "kinds": ["session"], "queries": [q] }))?;
        let r = &res["results"][0];
        match r["status"].as_str() {
            Some("resolved") => Ok(r["target"]["session_id"].as_str().map(str::to_owned)),
            Some("ambiguous") => fail(format!("{q} names more than one session; use its ID"), 2),
            _ => Ok(None),
        }
    }

    /// `(session, block)` for `-b`/a word: by ID or number, else by label or
    /// ID suffix in `session` (this pane's by default), then everywhere.
    /// Without one: this pane, else the focused block of the session.
    fn block(&mut self, query: Option<&str>, session: Option<&str>) -> Result<(String, String), Fail> {
        let Some(q) = query.filter(|q| !q.is_empty()) else {
            if session.is_none()
                && let Some(me) = self.me.clone()
                && let Ok(st) = self.status(&me)
                && st["state"] == "running"
                && let Some(sid) = st["session_id"].as_str()
            {
                return Ok((sid.to_owned(), me));
            }
            let sid = self.session(session)?;
            return self.resolve_block("", Some(&sid))?.ok_or_else(|| ("the session has no focused block".to_owned(), 3));
        };
        if let Some(id) = full_id("block", q) {
            let st = self.status(&id)?;
            return match st["session_id"].as_str() {
                Some(sid) => {
                    if let Some(scope) = session && self.session(Some(scope))? != sid {
                        return fail(format!("block {q} is not in session {scope}"), 3);
                    }
                    Ok((sid.to_owned(), id))
                }
                None => fail(format!("no block {q}"), 3),
            };
        }
        let scope = match session {
            Some(s) => Some(self.session(Some(s))?),
            None => self.my_session(),
        };
        if let Some(found) = self.resolve_block(q, scope.as_deref())? {
            return Ok(found);
        }
        if session.is_none()
            && scope.is_some()
            && let Some(found) = self.resolve_block(q, None)?
        {
            return Ok(found);
        }
        fail(format!("no block {q}"), 3)
    }

    fn resolve_block(&mut self, q: &str, session: Option<&str>) -> Result<Option<(String, String)>, Fail> {
        let mut payload = json!({ "kinds": ["block"], "queries": [q] });
        if let Some(s) = session {
            payload["scope"] = json!({ "session": s });
            payload["context"] = json!({ "session_id": s });
        }
        let res = self.call("target.resolve", payload)?;
        let r = &res["results"][0];
        match r["status"].as_str() {
            Some("resolved") => Ok(Some((
                r["target"]["session_id"].as_str().unwrap_or_default().to_owned(),
                r["target"]["block_id"].as_str().unwrap_or_default().to_owned(),
            ))),
            Some("ambiguous") => {
                let ids: Vec<String> = r["candidates"]
                    .as_array()
                    .map(|c| c.iter().filter_map(|c| c["block_id"].as_str().map(short)).collect())
                    .unwrap_or_default();
                fail(format!("{q} names more than one block ({}); use its number", ids.join(", ")), 2)
            }
            _ => Ok(None),
        }
    }

    fn ls(&mut self, args: &Args) -> Result<i32, Fail> {
        let sessions = self.sessions()?;
        if self.json {
            print_json(&json!({ "sessions": sessions }));
        } else if args.has("-q") || args.has("--quiet") {
            for s in &sessions {
                println!("{}", s["session_id"].as_str().unwrap_or(""));
            }
        } else {
            let mine = self.my_session();
            let width = sessions.iter().map(|s| s["label"].as_str().unwrap_or("").len()).max().unwrap_or(0).max(5);
            println!("  {:width$}  ID", "LABEL");
            for s in &sessions {
                let id = s["session_id"].as_str().unwrap_or("");
                let mark = if mine.as_deref() == Some(id) { "*" } else { " " };
                println!("{mark} {:width$}  {}", s["label"].as_str().unwrap_or(""), short(id));
            }
        }
        Ok(0)
    }

    fn whoami(&mut self) -> Result<i32, Fail> {
        let status = self.call("server.status", Json::Null)?;
        let mut out = json!({
            "endpoint": self.client.endpoint,
            "pid": status["pid"],
            "version": format!("nex {}", nex_core::server::VERSION),
            "api_revision": status["api_revision"],
            "session_count": status["session_count"],
        });
        if let Some(me) = self.me.clone()
            && let Ok(st) = self.status(&me)
            && st["session_id"].is_string()
        {
            out["session_id"] = st["session_id"].clone();
            out["window_id"] = st["window_id"].clone();
            out["block_id"] = json!(me);
        }
        if self.json {
            print_json(&out);
        } else {
            println!("endpoint: {}", out["endpoint"].as_str().unwrap_or(""));
            println!("server: {} (pid {})", out["version"].as_str().unwrap_or(""), out["pid"]);
            println!("sessions: {}", out["session_count"]);
            for key in ["session", "window", "block"] {
                if let Some(id) = out[format!("{key}_id")].as_str() {
                    println!("{key}: {id}");
                }
            }
            if out["block_id"].is_null() {
                println!("block: none (not running in an OMG pane)");
            }
        }
        Ok(0)
    }

    fn new_session(&mut self, args: &Args) -> Result<i32, Fail> {
        let label = args.words.first().cloned();
        let block = block_layout(args, None)?;
        let created = self.call(
            "session.create",
            json!({ "label": label, "initial_windows": [{ "layout": { "block": block } }] }),
        )?;
        if self.json {
            print_json(&created);
        } else {
            println!("{}", created["session_id"].as_str().unwrap_or(""));
        }
        Ok(0)
    }

    fn run(&mut self, args: &Args) -> Result<i32, Fail> {
        if !args.words.is_empty() || args.command.is_empty() {
            return fail("run: give the command after --, as in run -- make", 2);
        }
        if args.get(&["-b", "--block"]).is_some() && !args.has("--split") {
            return fail("run: a block target requires --split", 2);
        }
        let label = args.get(&["--label"]);
        let block = block_layout(args, label)?;
        let focus = args.flag("--focus", true);
        let session_q = args.get(&["-s", "--session"]);
        let (sid, created) = match session_q {
            Some(q) => match self.find_session(q)? {
                Some(sid) => (sid, None),
                None if !args.has("--split") && full_id("session", q).is_none() => {
                    // A session that doesn't exist yet: create it, running
                    // the command.
                    let created = self.call(
                        "session.create",
                        json!({ "label": q, "initial_windows": [{ "layout": { "block": block.clone() } }] }),
                    )?;
                    let sid = created["session_id"].as_str().unwrap_or_default().to_owned();
                    let window = created["initial_windows"][0].clone();
                    (sid, Some(window))
                }
                None => return fail(format!("no session {q}"), 3),
            },
            None => (self.session(None)?, None),
        };
        let result = if let Some(window) = created {
            window
        } else if let Some(side) = args.get(&["--split"]) {
            let (direction, before) = match side {
                "left" => ("horizontal", true),
                "right" => ("horizontal", false),
                "up" | "top" | "above" => ("vertical", true),
                "down" | "bottom" | "below" => ("vertical", false),
                other => return fail(format!("run: --split is right, left, above or below, not {other}"), 2),
            };
            let mut payload = json!({
                "session_id": sid,
                "direction": direction,
                "side": if before { "before" } else { "after" },
                "focus": focus,
                "layout": { "block": block },
            });
            if let Some(b) = args.get(&["-b", "--block"]) {
                payload["anchor_id"] = json!(self.block(Some(b), Some(&sid))?.1);
            } else if let Some(me) = self.me.clone()
                && session_q.is_none()
                && self.status(&me).is_ok_and(|s| s["session_id"] == sid.as_str() && s["window_id"].is_string())
            {
                payload["anchor_id"] = json!(me);
            }
            if let Some(r) = args.get(&["--ratio"]) {
                let pct: f64 = r.trim_end_matches('%').parse().map_err(|_| (format!("run: --ratio takes a percent, not {r}"), 2))?;
                if !(pct > 0.0 && pct < 100.0) {
                    return fail("run: --ratio is between 1 and 99", 2);
                }
                payload["ratio"] = json!(split_ratio(pct, before));
            }
            self.call("session.new_split", payload)?
        } else {
            let mut payload = json!({ "session_id": sid, "focus": focus, "layout": { "block": block } });
            if let Some(l) = label {
                payload["window_label"] = json!(l);
            }
            self.call("session.new_window", payload)?
        };
        let bid = result["block_ids"][0].as_str().unwrap_or_default().to_owned();
        if self.json {
            print_json(&result);
        } else {
            println!("{bid}");
        }
        if args.flag("--wait", false) {
            return self.wait_block(&bid, None, false);
        }
        Ok(0)
    }

    fn send(&mut self, args: &Args) -> Result<i32, Fail> {
        let (sid, bid) = self.block(args.get(&["-b", "--block"]), args.get(&["-s", "--session"]))?;
        let text = send_text(args)?;
        if args.flag("--submit", false) {
            self.call(
                "block.method",
                json!({ "session_id": sid, "block_id": bid, "method": "paste", "args": { "text": text, "submit": true } }),
            )?;
        } else {
            self.call("block.method", json!({ "session_id": sid, "block_id": bid, "method": "write", "args": { "data": text } }))?;
        }
        Ok(0)
    }

    fn send_key(&mut self, args: &Args) -> Result<i32, Fail> {
        if args.words.is_empty() {
            return fail("rex send-key: name a key, as in rex send-key enter", 2);
        }
        if args.get(&["--action"]) == Some("release") {
            return Ok(0);
        }
        let (sid, bid) = self.block(args.get(&["-b", "--block"]), args.get(&["-s", "--session"]))?;
        let parts: Vec<Json> = args.words.iter().map(|k| key_part(k)).collect::<Result<_, _>>()?;
        self.call("block.method", json!({ "session_id": sid, "block_id": bid, "method": "input", "args": { "parts": parts } }))?;
        Ok(0)
    }

    fn capture(&mut self, args: &Args) -> Result<i32, Fail> {
        if args.has("--unwrap") {
            return fail("OMG's rex capture has no --unwrap", 2);
        }
        let (sid, bid) = self.block(args.get(&["-b", "--block"]).or(args.words.first().map(String::as_str)), args.get(&["-s", "--session"]))?;
        let format = args.get(&["--format"]).unwrap_or("text");
        let res = self.call(
            "block.method",
            json!({ "session_id": sid, "block_id": bid, "method": "format", "args": { "format": format, "max_bytes": 48 * 1024 * 1024 } }),
        )?;
        let mut text = res["content"].as_str().unwrap_or_default().to_owned();
        if args.has("--trim") {
            text = trim_blank_tail(&text);
        }
        print!("{text}");
        if !text.ends_with('\n') {
            println!();
        }
        Ok(0)
    }

    fn wait(&mut self, args: &Args) -> Result<i32, Fail> {
        let Some(target) = args.words.first().or(args.command.first()).map(String::as_str) else {
            return fail("wait: name a block or session", 2);
        };
        let limit = match args.get(&["--for"]) {
            Some(d) => Some(parse_duration(d).ok_or_else(|| (format!("wait: --for takes a duration like 30s or 10m, not {d}"), 2))?),
            None => None,
        };
        let session = args.get(&["-s", "--session"]);
        // A block that ended is in no session any more, but the server keeps
        // how it ended: ask it by ID.
        if let Some(id) = full_id("block", target)
            && self.status(&id)?["state"] != "unknown"
        {
            return self.wait_block(&id, limit, args.has("--json") || self.json);
        }
        match self.block(Some(target), session) {
            Ok((_, bid)) => self.wait_block(&bid, limit, args.has("--json") || self.json),
            Err((_, 3)) => match self.find_session(target)? {
                Some(sid) => self.wait_session(&sid, limit, args.has("--json") || self.json),
                None => fail(format!("no block or session {target}"), 3),
            },
            Err(e) => Err(e),
        }
    }

    fn wait_block(&mut self, bid: &str, limit: Option<Duration>, json: bool) -> Result<i32, Fail> {
        let start = Instant::now();
        let first = self.status(bid)?;
        if first["state"] == "unknown" {
            return fail(format!("no block {bid}"), 3);
        }
        loop {
            let st = self.status(bid)?;
            match st["state"].as_str() {
                Some("exited") => {
                    let code = st["exit_code"].as_i64();
                    if json {
                        println!("{}", json!({ "block_id": bid, "exit_code": code }));
                    }
                    return Ok(match code {
                        Some(c) if c >= 0 => (c % 256) as i32,
                        _ => 1,
                    });
                }
                Some("unknown") => {
                    if json {
                        println!("{}", json!({ "block_id": bid, "closed": true }));
                    }
                    return Ok(1);
                }
                _ => {}
            }
            if limit.is_some_and(|l| start.elapsed() >= l) {
                return fail("timed out", 1);
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    fn wait_session(&mut self, sid: &str, limit: Option<Duration>, json: bool) -> Result<i32, Fail> {
        let start = Instant::now();
        loop {
            if !self.sessions()?.iter().any(|s| s["session_id"] == sid) {
                if json {
                    println!("{}", json!({ "session_id": sid, "closed": true }));
                }
                return Ok(0);
            }
            if limit.is_some_and(|l| start.elapsed() >= l) {
                return fail("timed out", 1);
            }
            std::thread::sleep(Duration::from_millis(200));
        }
    }

    fn block_ls(&mut self, args: &Args) -> Result<i32, Fail> {
        let sessions: Vec<(String, String)> = if args.has("-A") || args.has("--all") {
            self.sessions()?
                .iter()
                .map(|s| (s["session_id"].as_str().unwrap_or("").to_owned(), s["label"].as_str().unwrap_or("").to_owned()))
                .collect()
        } else {
            let sid = self.session(args.get(&["-s", "--session"]))?;
            let label = self.sessions()?.iter().find(|s| s["session_id"] == sid.as_str()).and_then(|s| s["label"].as_str().map(str::to_owned));
            vec![(sid, label.unwrap_or_default())]
        };
        let mut rows = Vec::new();
        for (sid, label) in &sessions {
            let attached = self.call("session.attach", json!({ "session_id": sid }))?;
            let windows: Vec<String> = attached["view"]["windows"]
                .as_array()
                .map(|w| w.iter().filter_map(|w| w["window_id"].as_str().map(str::to_owned)).collect())
                .unwrap_or_default();
            let blocks = self.call("session.list_blocks", json!({ "session_id": sid }))?;
            for b in blocks["blocks"].as_array().cloned().unwrap_or_default() {
                let bid = b["block_id"].as_str().unwrap_or_default().to_owned();
                let call = |cx: &mut Cx, method: &str| {
                    cx.call("block.method", json!({ "session_id": sid, "block_id": bid, "method": method })).unwrap_or(Json::Null)
                };
                let process = call(self, "process");
                let title = call(self, "title");
                let pwd = call(self, "pwd");
                let window = b["window_id"].as_str().and_then(|w| windows.iter().position(|x| x == w)).map(|i| i + 1);
                rows.push(json!({
                    "session_id": sid,
                    "session": label,
                    "window": window,
                    "window_id": b["window_id"],
                    "block_id": bid,
                    "label": b["label"],
                    "program": process["program"],
                    "pid": process["pid"],
                    "title": title["title"],
                    "cwd": pwd["pwd"],
                    "me": self.me.as_deref() == Some(bid.as_str()),
                }));
            }
            let _ = self.call("session.detach", json!({ "session_id": sid }));
        }
        if self.json {
            print_json(&json!({ "blocks": rows }));
        } else if args.has("-q") || args.has("--quiet") {
            for r in &rows {
                println!("{}", r["block_id"].as_str().unwrap_or(""));
            }
        } else {
            let all = sessions.len() > 1;
            let text = |v: &Json| v.as_str().map(str::to_owned).unwrap_or_else(|| if v.is_null() { "-".into() } else { v.to_string() });
            let mut table: Vec<Vec<String>> = vec![];
            let mut head = vec![];
            if all {
                head.push("SESSION".to_owned());
            }
            head.extend(["WINDOW", "ID", "PROGRAM", "LABEL", "TITLE"].map(str::to_owned));
            table.push(head);
            for r in &rows {
                let mut row = vec![];
                if all {
                    row.push(text(&r["session"]));
                }
                let id = short(r["block_id"].as_str().unwrap_or(""));
                row.push(text(&r["window"]));
                row.push(if r["me"] == true { format!("{id}*") } else { id });
                row.push(text(&r["program"]));
                row.push(text(&r["label"]));
                row.push(text(&r["title"]));
                table.push(row);
            }
            let cols = table[0].len();
            let widths: Vec<usize> = (0..cols).map(|c| table.iter().map(|r| r[c].chars().count()).max().unwrap_or(0)).collect();
            for row in &table {
                let line: Vec<String> = row
                    .iter()
                    .enumerate()
                    .map(|(c, cell)| if c + 1 == cols { cell.clone() } else { format!("{cell:w$}", w = widths[c]) })
                    .collect();
                println!("{}", line.join("  ").trim_end());
            }
            if rows.iter().any(|r| r["me"] == true) {
                println!("(* is this pane)");
            }
        }
        Ok(0)
    }
}

/// The block a new tab or pane holds: the command through the login
/// shell (unless `--shell=none`), its directory, label and options.
fn block_layout(args: &Args, label: Option<&str>) -> Result<Json, Fail> {
    let mut options = serde_json::Map::new();
    let cwd = match args.get(&["-c", "--cwd"]) {
        Some(c) => Some(std::path::absolute(c).map_err(|e| (e.to_string(), 2))?.display().to_string()),
        None => std::env::current_dir().ok().map(|d| d.display().to_string()),
    };
    if let Some(cwd) = cwd {
        options.insert("cwd".into(), json!(cwd));
    }
    let env: Vec<String> = args
        .all("--env")
        .into_iter()
        .map(|e| match e.split_once('=') {
            Some(_) => e.to_owned(),
            None => format!("{e}={}", std::env::var(e).unwrap_or_default()),
        })
        .collect();
    if !args.command.is_empty() {
        options.insert("command".into(), json!(wrap_command(&args.command, &env, args.get(&["--shell"]), args.has("--interactive"))));
    }
    if args.flag("--keep-open", false) {
        options.insert("keep_open".into(), json!(true));
    }
    let mut block = json!({ "flavor": "com.superlogical.terminal.shell", "options": options });
    if let Some(l) = label {
        block["label"] = json!(l);
    }
    Ok(block)
}

/// `$SHELL -l -c 'exec "$@"' rex [env NAME=VALUE…] COMMAND…`: the command
/// with the login environment, as Rex runs it.
fn wrap_command(command: &[String], env: &[String], shell: Option<&str>, interactive: bool) -> Vec<String> {
    let mut inner = Vec::new();
    if !env.is_empty() {
        inner.push("env".to_owned());
        inner.extend(env.iter().cloned());
    }
    inner.extend(command.iter().cloned());
    if cfg!(windows) || shell == Some("none") {
        return inner;
    }
    let shell = shell
        .map(str::to_owned)
        .or_else(|| std::env::var("SHELL").ok().filter(|s| !s.is_empty()))
        .unwrap_or_else(|| "/bin/sh".to_owned());
    let mut out = vec![shell, "-l".to_owned()];
    if interactive {
        out.push("-i".to_owned());
    }
    out.extend(["-c".to_owned(), "exec \"$@\"".to_owned(), "rex".to_owned()]);
    out.extend(inner);
    out
}

/// A `-b` or `-s` given an empty value (`-b "$B"` with `B` unset), which
/// must not fall back to this pane.
fn empty_target(args: &Args) -> Option<&str> {
    args.options
        .iter()
        .find(|(k, v)| matches!(k.as_str(), "-b" | "--block" | "-s" | "--session" | "--split") && v.as_deref().is_none_or(str::is_empty))
        .map(|(k, _)| k.as_str())
}

/// `rex send`'s text: its words, else what is piped in.
fn send_text(args: &Args) -> Result<String, Fail> {
    let mut words = args.words.clone();
    words.extend(args.command.iter().cloned());
    if !words.is_empty() {
        return Ok(words.join(" "));
    }
    let stdin = std::io::stdin();
    if stdin.is_terminal() {
        return fail("rex send: give the text, or pipe it in", 2);
    }
    let mut buf = String::new();
    stdin.lock().read_to_string(&mut buf).map_err(|e| (e.to_string(), 1))?;
    Ok(buf)
}

/// `send` or `capture` for the app, when the server has no Rex listener
/// (Windows): read as the server's are, and refused where the app can't do
/// what was asked.
pub enum AppAsk {
    Send { block: String, text: String },
    Capture { block: String, trim: bool },
}

/// `words` from `send` or `capture` on; `None` for `--help` (printed).
pub fn app_ask(words: &[String], my_block: Option<String>) -> Result<Option<AppAsk>, Fail> {
    let (command, rest) = words.split_first().ok_or_else(|| ("no command".to_owned(), 2))?;
    let args = if command == "send" { Args::parse_send(rest)? } else { Args::parse(rest, VALUE_OPTIONS) };
    if args.has("-h") || args.has("--help") {
        print!("{USAGE}");
        return Ok(None);
    }
    if let Some(name) = empty_target(&args) {
        return fail(format!("rex {command}: {name} is empty"), 2);
    }
    let named = args.get(&["-b", "--block"]).map(str::to_owned);
    // The app finds blocks only: a session can't choose one here.
    if named.is_none() && args.get(&["-s", "--session"]).is_some() {
        return fail(format!("rex {command} -s needs an OMG server that accepts Rex clients. Name the block with -b."), 2);
    }
    if command == "send" {
        if args.flag("--submit", false) {
            return fail("rex send --submit needs an OMG server that accepts Rex clients (NEX_REX_LISTEN)", 2);
        }
        let block = named.or(my_block).ok_or_else(|| ("rex send: name a block with -b".to_owned(), 2))?;
        return Ok(Some(AppAsk::Send { block, text: send_text(&args)? }));
    }
    if let Some(format) = args.get(&["--format"]).filter(|f| *f != "text") {
        return fail(format!("rex capture --format {format} needs an OMG server that accepts Rex clients"), 2);
    }
    if args.has("--unwrap") {
        return fail("OMG's rex capture has no --unwrap", 2);
    }
    let block = named
        .or_else(|| args.words.first().cloned())
        .or(my_block)
        .ok_or_else(|| ("rex capture: name a block with -b".to_owned(), 2))?;
    Ok(Some(AppAsk::Capture { block, trim: args.has("--trim") }))
}

/// The server's `ratio` for `--ratio PCT`, the new block's share: the
/// server's is the first child's (`layout::split` gives the new block
/// `ratio` before the anchor, `1 - ratio` after it).
fn split_ratio(pct: f64, before: bool) -> f64 {
    let share = pct / 100.0;
    if before { share } else { 1.0 - share }
}

/// One key for `block.method input`: a named key, a control key, or text.
fn key_part(key: &str) -> Result<Json, Fail> {
    let lower = key.to_ascii_lowercase();
    let named = [
        "enter", "return", "tab", "escape", "esc", "backspace", "space", "up", "down", "left", "right", "home", "end",
        "pageup", "pagedown", "delete",
    ];
    if named.contains(&lower.as_str()) {
        return Ok(json!({ "key": lower }));
    }
    if let Some(rest) = lower.strip_prefix("ctrl+")
        && rest.len() == 1
        && rest.as_bytes()[0].is_ascii_alphabetic()
    {
        return Ok(json!({ "key": lower }));
    }
    let named_alias = [("arrow_up", "up"), ("arrow_down", "down"), ("arrow_left", "left"), ("arrow_right", "right"), ("page_up", "pageup"), ("page_down", "pagedown")];
    if let Some((_, k)) = named_alias.iter().find(|(a, _)| *a == lower) {
        return Ok(json!({ "key": k }));
    }
    if lower == "shift+tab" {
        return Ok(json!({ "text": "\u{1b}[Z" }));
    }
    if let Some(n) = ["alt+", "option+"].iter().find(|p| lower.starts_with(**p)).map(|p| p.len())
        && key[n..].chars().count() == 1
    {
        return Ok(json!({ "text": format!("\u{1b}{}", &key[n..]) }));
    }
    if let Some(rest) = key.strip_prefix("shift+").or_else(|| key.strip_prefix("Shift+"))
        && rest.chars().count() == 1
    {
        return Ok(json!({ "text": rest.to_uppercase() }));
    }
    if key.chars().count() == 1 {
        return Ok(json!({ "text": key }));
    }
    fail(format!("OMG does not recognize the key {key}. Use rex send for text."), 2)
}

fn trim_blank_tail(text: &str) -> String {
    let mut lines: Vec<&str> = text.lines().collect();
    while lines.last().is_some_and(|l| l.trim().is_empty()) {
        lines.pop();
    }
    lines.join("\n")
}

fn parse_duration(s: &str) -> Option<Duration> {
    let s = s.trim();
    let (num, unit) = s.find(|c: char| !c.is_ascii_digit() && c != '.').map(|i| s.split_at(i)).unwrap_or((s, "s"));
    let n: f64 = num.parse().ok()?;
    let secs = match unit {
        "ms" => n / 1000.0,
        "s" | "" => n,
        "m" => n * 60.0,
        "h" => n * 3600.0,
        _ => return None,
    };
    Duration::try_from_secs_f64(secs).ok()
}

fn skill(args: &Args) -> Result<i32, Fail> {
    let action = args.words.first().map(String::as_str);
    let preview = args.has("--dry-run");
    if !args.command.is_empty() || args.words.len() > 1 || args.options.iter().any(|(key, value)| {
        value.is_some() || !matches!((action, key.as_str()), (Some("setup" | "remove"), "--dry-run") | (None | Some("status"), "--json"))
    }) {
        return fail("usage: omg skill show | status [--json] | setup|remove [--dry-run]", 2);
    }
    if args.words.first().is_some_and(|w| w == "show") {
        print!("{GUIDE}");
        return Ok(0);
    }
    let dirs = nex_core::agents::AgentDirs::current().ok_or_else(|| ("no home folder".to_owned(), 1))?;
    match action {
        Some("status") | None => {
            let status = nex_core::agents::status(&dirs);
            if args.has("--json") {
                let agents: Vec<_> = status.iter().map(|s| json!({
                    "name": s.name, "skill": s.skill, "hook": s.hook, "installed": s.installed()
                })).collect();
                print_json(&json!({"agents": agents, "installed": status.iter().all(|s| s.installed())}));
                return Ok(0);
            }
            for s in status {
                let hook = match s.hook {
                    Some(true) => "hook installed",
                    Some(false) => "hook missing",
                    None => "no hook",
                };
                let skill = if s.skill { "skill installed" } else { "skill missing" };
                println!("{}: {skill}, {hook}", s.name);
            }
            Ok(0)
        }
        Some("setup" | "remove") => {
            use nex_core::agents::{Action, configure};
            let op = if action == Some("setup") { Action::Setup } else { Action::Remove };
            let changes = configure(&dirs, op, preview).map_err(|e| (e, 1))?;
            if changes.is_empty() {
                println!("No changes.");
            }
            for change in changes {
                if preview { println!("Would {change}"); } else { println!("{change}"); }
            }
            Ok(0)
        }
        Some(other) => fail(format!("omg skill: show, status, setup or remove, not {other}"), 2),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn a(line: &str) -> Args {
        let v: Vec<String> = line.split_whitespace().map(str::to_owned).collect();
        Args::parse(&v, VALUE_OPTIONS)
    }

    #[test]
    fn agent_instructions_identify_the_host_application() {
        assert!(USAGE.contains("OMG terminal"));
        assert!(GUIDE.contains("Oh My Ghostty (OMG 1.x)"));
        assert!(GUIDE.contains("$OMG_CLI"));
    }

    #[test]
    fn parses_options_words_and_command() {
        let x = a("--split=below --ratio 30 -b 7 --focus=false --keep-open -- tail -f log");
        assert_eq!(x.get(&["--split"]), Some("below"));
        assert_eq!(x.get(&["--ratio"]), Some("30"));
        assert_eq!(x.get(&["-b", "--block"]), Some("7"));
        assert!(!x.flag("--focus", true));
        assert!(x.flag("--keep-open", false));
        assert_eq!(x.command, vec!["tail", "-f", "log"]);
        let y = a("--submit -b agent hello there");
        assert!(y.flag("--submit", false));
        assert_eq!(y.words, vec!["hello", "there"]);
    }

    #[test]
    fn send_text_is_the_rest_of_the_line() {
        let t = |line: &str| {
            let v: Vec<String> = line.split_whitespace().map(str::to_owned).collect();
            Args::parse_send(&v)
        };
        let x = t("-b c ls -l --color").unwrap();
        assert_eq!(x.get(&["-b", "--block"]), Some("c"));
        assert_eq!(x.words, vec!["ls", "-l", "--color"]);
        let y = t("--submit -b c -- ---front matter").unwrap();
        assert!(y.flag("--submit", false));
        assert_eq!(y.command, vec!["---front", "matter"]);
        let z = t("--block=c --submit=false hi").unwrap();
        assert_eq!(z.get(&["-b", "--block"]), Some("c"));
        assert!(!z.flag("--submit", true));
        assert_eq!(z.words, vec!["hi"]);
        // Text that looks like an option is refused, never dropped.
        for line in ["--submit -b c ---front matter", "--submit -b c -la foo", "--submit -b=c hello", "-b", "-S unix:///x -b c hi"] {
            assert_eq!(t(line).err().map(|e| e.1), Some(2), "{line}");
        }
        let v = vec!["--submit".to_owned(), "-b".to_owned(), "c".to_owned(), "- item one".to_owned(), "two".to_owned()];
        assert!(Args::parse_send(&v).is_err());
    }

    #[test]
    fn the_app_gets_only_what_it_can_do() {
        let w = |line: &str| line.split_whitespace().map(str::to_owned).collect::<Vec<_>>();
        let me = Some("42".to_owned());
        match app_ask(&w("send -b 7 make test"), me.clone()).unwrap() {
            Some(AppAsk::Send { block, text }) => assert_eq!((block.as_str(), text.as_str()), ("7", "make test")),
            _ => panic!("not a send"),
        }
        assert_eq!(app_ask(&w("send --submit -b 7 make test"), me.clone()).err().map(|e| e.1), Some(2));
        match app_ask(&w("capture -b label --trim"), me.clone()).unwrap() {
            Some(AppAsk::Capture { block, trim }) => assert_eq!((block.as_str(), trim), ("label", true)),
            _ => panic!("not a capture"),
        }
        assert_eq!(app_ask(&w("capture -b label --format html"), me.clone()).err().map(|e| e.1), Some(2));
        assert_eq!(app_ask(&w("send -s work hi"), me.clone()).err().map(|e| e.1), Some(2));
        assert_eq!(app_ask(&w("capture -s work"), me.clone()).err().map(|e| e.1), Some(2));
        let empty = vec!["send".to_owned(), "-b".to_owned(), String::new(), "hi".to_owned()];
        assert_eq!(app_ask(&empty, me.clone()).err().map(|e| e.1), Some(2));
        assert_eq!(empty_target(&Args::parse_send(&empty[1..]).unwrap()), Some("-b"));
        match app_ask(&w("capture"), me).unwrap() {
            Some(AppAsk::Capture { block, .. }) => assert_eq!(block, "42"),
            _ => panic!("not a capture"),
        }
    }

    #[test]
    fn ids_numbers_and_short_forms() {
        assert_eq!(full_id("block", "7").as_deref(), Some("block:00000000-0000-4000-8000-000000000007"));
        assert_eq!(full_id("block", "26").as_deref(), Some("block:00000000-0000-4000-8000-00000000001a"));
        assert_eq!(full_id("block", "block:x").as_deref(), Some("block:x"));
        assert_eq!(full_id("block", "agent"), None);
        assert_eq!(short("block:00000000-0000-4000-8000-00000000001a"), "26");
    }

    // Windows has no login shell: a command runs as it is.
    #[cfg(not(windows))]
    #[test]
    fn commands_run_through_the_login_shell() {
        let cmd = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let w = wrap_command(&cmd(&["npm", "test"]), &[], Some("/bin/zsh"), false);
        assert_eq!(w, cmd(&["/bin/zsh", "-l", "-c", "exec \"$@\"", "rex", "npm", "test"]));
        let w = wrap_command(&cmd(&["x"]), &["A=1".into()], Some("none"), false);
        assert_eq!(w, cmd(&["env", "A=1", "x"]));
    }

    #[test]
    fn keys_and_durations() {
        assert_eq!(key_part("Enter").unwrap(), json!({ "key": "enter" }));
        assert_eq!(key_part("ctrl+c").unwrap(), json!({ "key": "ctrl+c" }));
        assert_eq!(key_part("y").unwrap(), json!({ "text": "y" }));
        assert_eq!(key_part("G").unwrap(), json!({ "text": "G" }));
        assert_eq!(key_part("alt+B").unwrap(), json!({ "text": "\u{1b}B" }));
        assert_eq!(key_part("ESC").unwrap(), json!({ "key": "esc" }));
        assert_eq!(key_part("shift+tab").unwrap(), json!({ "text": "\u{1b}[Z" }));
        assert!(key_part("f13").is_err());
        assert!((split_ratio(30.0, false) - 0.7).abs() < 1e-9); // right, below: the anchor first
        assert!((split_ratio(30.0, true) - 0.3).abs() < 1e-9); // left, above: the new block first
        assert_eq!(parse_duration("10m"), Some(Duration::from_secs(600)));
        assert_eq!(parse_duration("1.5s"), Some(Duration::from_millis(1500)));
        assert_eq!(parse_duration("250ms"), Some(Duration::from_millis(250)));
        assert_eq!(parse_duration("5"), Some(Duration::from_secs(5)));
    }

    #[test]
    fn handles_agent_commands_only() {
        let w = |s: &str| s.split_whitespace().map(str::to_owned).collect::<Vec<_>>();
        assert!(handles(&w("run -- make")));
        assert!(handles(&w("block ls")));
        assert!(!handles(&w("block close 3")));
        assert!(!handles(&w("do foo")));
        assert!(!handles(&w("split")));
    }
}
