//! `nexd rex …`: Nex's `rex` command. Nex puts it first on the PATH of its
//! panes and of the programs plugins run, and nowhere else.
//!
//! The commands agents use (`run`, `send`, `capture`, `wait`, `ls`, …) talk
//! to the session server: see agent.rs. The ones below, for Rex plugins'
//! programs, go to the app's plugins.
//!
//! ```text
//! rex do <action> [key=value …]     run an action, print what it returns
//! rex do <file.lua> [key=value …]   run a script (rex.args, timers, sleep)
//! rex do -e <code> [key=value …]
//! rex window new [-s S] [LABEL] [-c DIR] [--shell SH] [--interactive] [--json] [-- CMD …]
//! rex block close [BLOCK]
//! rex block inspect [BLOCK] [--json]
//! rex block call [-s S] [-b BLOCK] <process|pwd>
//! rex config check | reload
//! rex api call [-s S] <method> [JSON]
//! rex split [-s S] [-b BLOCK] [--split left|right|up|down] [--focus=false]
//!           [--ratio N] [--label L] [-c DIR] [--json] [-- CMD …]
//! rex focus [-s S] <BLOCK>
//! ```

use nex_core::rexid::ids_as_text;
use serde_json::{Map, Value as Json, json};
use std::io::{BufRead, BufReader, Write};

pub fn main(args: Vec<String>) -> ! {
    match run(args) {
        Ok(()) => std::process::exit(0),
        Err((message, code)) => {
            if !message.is_empty() {
                eprintln!("rex: {message}");
            }
            std::process::exit(code)
        }
    }
}

type Fail = (String, i32);

fn usage<T>(what: &str) -> Result<T, Fail> {
    Err((
        format!(
            "{what}\nRun `rex --help` for the commands Nex's rex runs."
        ),
        2,
    ))
}

/// What a command line asks for: the request for the app and how to print
/// the answer.
#[derive(Debug, PartialEq)]
pub struct Ask {
    pub request: Json,
    pub print: Print,
}

#[derive(Debug, PartialEq, Clone, Copy)]
pub enum Print {
    /// The value as JSON (nothing for null) with ids as text, as Rex
    /// answers (`"block_id": "7"`): programs written for Rex read them so.
    Api,
    /// `path: …` and whether init.lua exists.
    ConfigCheck,
    Nothing,
}

/// Global options: `-S SERVER`, `--json` before the command, and ones Nex
/// has nothing to do with (`--autostart`, `-C`, `--timeout`, `--color`,
/// `-v`). The rest is the command line.
fn globals(args: &[String]) -> (Option<String>, bool, Vec<String>) {
    let mut server = None;
    let mut json = false;
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        match a {
            "-S" | "--server" => {
                i += 1;
                server = args.get(i).cloned();
            }
            "-C" | "--client" | "--timeout" | "--color" => i += 1,
            "--json" => json = true,
            "-v" | "-vv" | "--verbose" => {}
            _ if a.starts_with("--autostart") || a.starts_with("--timeout=") || a.starts_with("--color=") => {}
            _ if a.starts_with("--server=") => server = Some(a["--server=".len()..].to_owned()),
            _ => break,
        }
        i += 1;
    }
    (server, json, args[i.min(args.len())..].to_vec())
}

fn run(args: Vec<String>) -> Result<(), Fail> {
    let (server, json, words) = globals(&args);
    if server.as_deref().is_some_and(|s| s.trim().is_empty()) {
        return usage("an explicit server cannot be empty");
    }
    // `send` and `capture` go to the server, or to the app as before when
    // the server has no Rex listener to reach (none by default on Windows).
    let through_app = matches!(words.first().map(String::as_str), Some("send" | "capture")) && !crate::agent::has_endpoint(server.clone());
    if through_app {
        let request = match crate::agent::app_ask(&words, std::env::var("REX_BLOCK").ok())? {
            None => return Ok(()),
            Some(crate::agent::AppAsk::Send { block, text }) => {
                json!({ "host": "send_text", "params": { "block_id": block_json(Some(&block)), "text": text } })
            }
            Some(crate::agent::AppAsk::Capture { block, trim }) => {
                json!({ "host": "block_text", "params": { "block_id": block_json(Some(&block)), "trim": trim } })
            }
        };
        let answer = send(&request)?;
        if let Some(text) = answer.as_str() {
            print!("{text}");
            if !text.is_empty() && !text.ends_with('\n') {
                println!();
            }
        }
        return Ok(());
    }
    if words.is_empty() || crate::agent::handles(&words) {
        let words = if words.is_empty() { vec!["help".to_owned()] } else { words };
        let code = crate::agent::run(&words, server, json)?;
        std::process::exit(code);
    }
    let ask = parse(&args, std::env::var("REX_BLOCK").ok().as_deref(), &|p| {
        std::fs::read_to_string(p).ok()
    })?;
    let answer = send(&ask.request)?;
    match ask.print {
        Print::Nothing => {}
        Print::Api if answer.is_null() => {}
        Print::Api => {
            println!(
                "{}",
                serde_json::to_string_pretty(&ids_as_text(answer)).unwrap_or_default()
            );
        }
        Print::ConfigCheck => {
            println!("path: {}", answer["path"].as_str().unwrap_or(""));
            println!(
                "{}",
                if answer["exists"] == true {
                    "ok"
                } else {
                    "no init.lua yet"
                }
            );
        }
    }
    Ok(())
}

/// `key=value` pairs (Rex's `rex do` arguments): numbers and booleans as
/// themselves, the rest as text.
pub fn kv_args(items: &[String]) -> Result<Map<String, Json>, Fail> {
    let mut out = Map::new();
    for item in items {
        // `--all`: a flag, as Rex's scripts read it (`rex.args.all`).
        if let Some(flag) = item.strip_prefix("--").filter(|f| !f.is_empty() && !f.contains('=')) {
            out.insert(flag.to_owned(), Json::Bool(true));
            continue;
        }
        let Some((k, v)) = item.split_once('=') else {
            return usage(&format!("expected key=value, got {item}"));
        };
        let value = match v {
            "true" => Json::Bool(true),
            "false" => Json::Bool(false),
            v => v
                .parse::<i64>()
                .map(Json::from)
                .unwrap_or_else(|_| Json::String(v.to_owned())),
        };
        out.insert(k.to_owned(), value);
    }
    Ok(out)
}

/// The value after `-x`, `--x VALUE` or `--x=VALUE`, from `more[*j]`;
/// moves `j` past what it read.
fn option_value<'a>(more: &[&'a str], j: &mut usize, names: &[&str]) -> Option<Option<&'a str>> {
    let a = more[*j];
    for n in names {
        if a == *n {
            *j += 1;
            return Some(more.get(*j).copied());
        }
        if let Some(v) = a.strip_prefix(n).and_then(|r| r.strip_prefix('=')) {
            return Some(Some(v));
        }
    }
    None
}

/// The block `-b BLOCK` or a bare word names (`-s SESSION` is skipped),
/// else the pane the command runs in.
fn named_block<'a>(more: &[&'a str], block: Option<&'a str>) -> Option<&'a str> {
    let mut target = block;
    let mut j = 0;
    while j < more.len() {
        if let Some(v) = option_value(more, &mut j, &["-b", "--block"]) {
            target = v;
        } else if option_value(more, &mut j, &["-s", "--session"]).is_some() {
        } else if !more[j].starts_with('-') {
            target = Some(more[j]);
        }
        j += 1;
    }
    target
}

fn block_json(block: Option<&str>) -> Json {
    match block {
        Some(b) => b
            .parse::<u64>()
            .map(Json::from)
            .unwrap_or_else(|_| Json::String(b.to_owned())),
        None => Json::Null,
    }
}

/// Reads a command line into the request for the app.
pub fn parse(
    args: &[String],
    rex_block: Option<&str>,
    read: &dyn Fn(&str) -> Option<String>,
) -> Result<Ask, Fail> {
    // Global options Nex has nothing to do with: `--autostart=…`, `-C <client>`
    // (Nex has one app). `-s`/`-b` go after the command.
    let mut rest: Vec<String> = Vec::new();
    let mut json_flag = false;
    let mut i = 0;
    while i < args.len() {
        let a = &args[i];
        if a.starts_with("--autostart") {
        } else if a == "-C" || a == "--client" {
            i += 1;
        } else if a == "--json" && rest.is_empty() {
            json_flag = true;
        } else if a == "-V" || a == "--version" {
            return Ok(Ask {
                request: json!({ "version": true }),
                print: Print::Api,
            });
        } else {
            rest.extend(args[i..].iter().cloned());
            break;
        }
        i += 1;
    }
    let _ = json_flag;
    let words: Vec<&str> = rest.iter().map(String::as_str).collect();
    let block = rex_block.filter(|b| !b.is_empty());
    match words.as_slice() {
        ["do", "-e", code, more @ ..] => {
            let more: Vec<String> = more
                .iter()
                .filter(|a| **a != "--json")
                .map(|s| s.to_string())
                .collect();
            Ok(Ask {
                request: json!({ "script": code, "chunk": "=(rex do -e)", "args": kv_args(&more)?, "block_id": block_json(block) }),
                print: Print::Api,
            })
        }
        ["do", target, more @ ..] => {
            let more: Vec<String> = more
                .iter()
                .filter(|a| **a != "--json")
                .map(|s| s.to_string())
                .collect();
            let args = kv_args(&more)?;
            let is_file = target.ends_with(".lua") || target.contains('/') || target.contains('\\');
            if is_file {
                let code = read(target).ok_or_else(|| (format!("could not read {target}"), 1))?;
                return Ok(Ask {
                    request: json!({ "script": code, "chunk": format!("@{target}"), "args": args, "block_id": block_json(block) }),
                    print: Print::Api,
                });
            }
            if let Some(method) = target
                .strip_prefix("session.")
                .map(|m| format!("session.{m}"))
                .or_else(|| target.strip_prefix("block.").map(|m| format!("block.{m}")))
            {
                // `rex do session.select …`: a server method, as `rex.call`.
                return Ok(Ask {
                    request: json!({ "call": method, "params": args }),
                    print: Print::Api,
                });
            }
            Ok(Ask {
                request: json!({ "do": target, "args": args, "ctx": { "block_id": block_json(block), "origin": "rex do" } }),
                print: Print::Api,
            })
        }
        ["window", "new", more @ ..] => window_new(more, block),
        ["block", "close", more @ ..] => {
            let target = named_block(more, block);
            let Some(target) = target else {
                return usage("which block? (no REX_BLOCK here)");
            };
            Ok(Ask {
                request: json!({ "host": "block_close", "params": { "block_id": block_json(Some(target)) } }),
                print: Print::Nothing,
            })
        }
        ["block", "inspect", more @ ..] => {
            let target = named_block(more, block);
            let Some(target) = target else {
                return usage("which block? (no REX_BLOCK here)");
            };
            Ok(Ask {
                request: json!({ "inspect": block_json(Some(target)) }),
                print: Print::Api,
            })
        }
        ["block", "call", more @ ..] => {
            let mut target = block;
            let mut method = None;
            let mut j = 0;
            while j < more.len() {
                match more[j] {
                    "-b" | "--block" => {
                        j += 1;
                        target = more.get(j).copied();
                    }
                    "-s" | "--session" => j += 1,
                    "--json" => {}
                    m if method.is_none() => method = Some(m),
                    _ => {}
                }
                j += 1;
            }
            let (Some(target), Some(method)) = (target, method) else {
                return usage("rex block call [-b BLOCK] <method>");
            };
            Ok(Ask {
                request: json!({ "host": "block_method", "params": { "block_id": block_json(Some(target)), "method": method } }),
                print: Print::Api,
            })
        }
        ["api", "call", more @ ..] => {
            let mut scope = None;
            let mut method = None;
            let mut body = None;
            let mut j = 0;
            while j < more.len() {
                if let Some(v) = option_value(more, &mut j, &["-s", "--session"]) {
                    scope = v;
                } else if more[j] == "--json" {
                } else if method.is_none() {
                    method = Some(more[j]);
                } else if body.is_none() {
                    body = Some(more[j]);
                }
                j += 1;
            }
            let Some(method) = method else {
                return usage("rex api call [-s S] <method> [JSON]");
            };
            let mut params = match body {
                Some(b) => serde_json::from_str::<Json>(b)
                    .map_err(|e| (format!("the parameters are not JSON: {e}"), 2))?,
                None => json!({}),
            };
            if !params.is_object() {
                return usage("the parameters are a JSON object");
            }
            // `-s` names where the call is made: a session or a block in it.
            if let Some(s) = scope
                && params.get("block_id").is_none()
                && params.get("session_id").is_none()
            {
                params["scope"] = block_json(Some(s));
            }
            Ok(Ask {
                request: json!({ "call": method, "params": params }),
                print: Print::Api,
            })
        }
        ["split", more @ ..] => split(more, block),
        ["focus", more @ ..] => {
            let mut target = None;
            let mut j = 0;
            while j < more.len() {
                if let Some(v) = option_value(more, &mut j, &["-b", "--block"]) {
                    target = v;
                } else if option_value(more, &mut j, &["-s", "--session"]).is_some() {
                } else if !more[j].starts_with('-') {
                    target = Some(more[j]);
                }
                j += 1;
            }
            let Some(target) = target.or(block) else {
                return usage("rex focus [-s S] <BLOCK>");
            };
            Ok(Ask {
                request: json!({ "host": "focus_block", "params": { "block_id": block_json(Some(target)) } }),
                print: Print::Nothing,
            })
        }
        ["config", "check", ..] => Ok(Ask {
            request: json!({ "config": "check" }),
            print: Print::ConfigCheck,
        }),
        ["config", "reload", ..] => Ok(Ask {
            request: json!({ "config": "reload" }),
            print: Print::Nothing,
        }),
        [] => usage("no command"),
        _ => Err((
            format!("Nex's rex does not support `{}` yet", words.join(" ")),
            2,
        )),
    }
}

/// `rex split`: a pane beside `-b` (this one by default), running the
/// command after `--`.
fn split(more: &[&str], block: Option<&str>) -> Result<Ask, Fail> {
    let mut anchor = block;
    let mut side = "right";
    let mut focus = true;
    let mut ratio: Option<f64> = None;
    let mut label = None;
    let mut cwd = None;
    let mut command: Vec<String> = Vec::new();
    let mut j = 0;
    while j < more.len() {
        if more[j] == "--" {
            command = more[j + 1..].iter().map(|s| s.to_string()).collect();
            break;
        } else if let Some(v) = option_value(more, &mut j, &["-b", "--block"]) {
            anchor = v;
        } else if option_value(more, &mut j, &["-s", "--session", "--shell"]).is_some() {
        } else if let Some(v) = option_value(more, &mut j, &["--split", "--side"]) {
            side = v.unwrap_or("right");
        } else if let Some(v) = option_value(more, &mut j, &["--ratio"]) {
            ratio = v.and_then(|r| r.parse::<f64>().ok());
        } else if let Some(v) = option_value(more, &mut j, &["--label"]) {
            label = v;
        } else if let Some(v) = option_value(more, &mut j, &["-c", "--cwd"]) {
            cwd = v;
        } else if more[j] == "--focus=false" || more[j] == "--no-focus" {
            focus = false;
        } else if more[j] == "--focus" || more[j] == "--focus=true" {
            focus = true;
        } else if !matches!(more[j], "--json" | "--interactive") {
            return usage(&format!("rex split: unknown option {}", more[j]));
        }
        j += 1;
    }
    let (direction, before) = match side {
        "left" => ("horizontal", true),
        "right" => ("horizontal", false),
        "up" | "top" | "above" => ("vertical", true),
        "down" | "bottom" | "below" => ("vertical", false),
        other => return usage(&format!("rex split: --split is left, right, up or down, not {other}")),
    };
    let mut options = Map::new();
    if let Some(cwd) = cwd {
        options.insert("cwd".into(), json!(cwd));
    }
    if !command.is_empty() {
        options.insert("command".into(), json!(command));
    }
    let mut layout = json!({ "type": "block", "options": options });
    if let Some(l) = label {
        layout["label"] = json!(l);
    }
    let mut params = json!({
        "anchor_id": block_json(anchor),
        "direction": direction,
        "side": if before { "before" } else { "after" },
        "focus": focus,
        "layout": layout,
    });
    // `--ratio` is the new pane's share, in percent; Rex's `ratio` is what
    // the anchor keeps.
    if let Some(r) = ratio.filter(|r| *r > 0.0 && *r < 100.0) {
        let share = if r > 1.0 { r / 100.0 } else { r };
        params["ratio"] = json!(1.0 - share);
    }
    Ok(Ask {
        request: json!({ "host": "new_split", "params": params }),
        print: Print::Api,
    })
}

fn window_new(more: &[&str], block: Option<&str>) -> Result<Ask, Fail> {
    let mut session = Json::Null;
    let mut label = None;
    let mut cwd = None;
    let mut command: Vec<String> = Vec::new();
    let mut j = 0;
    while j < more.len() {
        match more[j] {
            "-s" | "--session" => {
                j += 1;
                session = more
                    .get(j)
                    .map(|s| block_json(Some(s)))
                    .unwrap_or(Json::Null);
            }
            "-c" | "--cwd" => {
                j += 1;
                cwd = more.get(j).map(|s| s.to_string());
            }
            // Nex types the command into the pane's shell, which is the
            // login shell already.
            "--shell" => j += 1,
            "--interactive" | "--json" | "--focus" => {}
            "--" => {
                command = more[j + 1..].iter().map(|s| s.to_string()).collect();
                break;
            }
            l if label.is_none() && !l.starts_with('-') => label = Some(l.to_owned()),
            other => return usage(&format!("rex window new: unknown option {other}")),
        }
        j += 1;
    }
    let mut options = Map::new();
    if let Some(cwd) = cwd {
        options.insert("cwd".into(), Json::String(cwd));
    }
    if !command.is_empty() {
        options.insert("command".into(), json!(command));
    }
    let mut layout = json!({ "type": "block", "options": options });
    if let Some(l) = &label {
        layout["label"] = json!(l);
    }
    let _ = block;
    Ok(Ask {
        request: json!({ "host": "new_window", "params": { "session_id": session, "window_label": label, "layout": layout } }),
        print: Print::Api,
    })
}

/// Sends `request` to the app's plugins and returns the answer's value;
/// prints what a script logs on the way.
fn send(request: &Json) -> Result<Json, Fail> {
    if request.get("version").is_some() {
        return Ok(json!(format!("nex {}", nex_core::server::VERSION)));
    }
    let file = nex_core::paths::plugins_file();
    let info: Json = std::fs::read_to_string(&file)
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .ok_or_else(|| {
            (
                "Nex is not running (its rex command works while the app is open)".to_owned(),
                1,
            )
        })?;
    let address = info["address"].as_str().unwrap_or_default();
    let mut stream = std::net::TcpStream::connect(address).map_err(|_| {
        (
            "Nex is not running (its rex command works while the app is open)".to_owned(),
            1,
        )
    })?;
    let mut request = request.clone();
    request["token"] = info["token"].clone();
    writeln!(stream, "{request}").map_err(|e| (e.to_string(), 1))?;
    for line in BufReader::new(stream).lines() {
        let line = line.map_err(|e| (e.to_string(), 1))?;
        let Ok(msg) = serde_json::from_str::<Json>(&line) else {
            continue;
        };
        if let Some(text) = msg.get("log").and_then(Json::as_str) {
            eprintln!("{text}");
            continue;
        }
        if let Some(e) = msg.get("error") {
            let code = msg.get("code").and_then(Json::as_i64).unwrap_or(1) as i32;
            return Err((e.as_str().unwrap_or_default().to_owned(), code));
        }
        return Ok(msg.get("value").cloned().unwrap_or(Json::Null));
    }
    Err(("Nex closed the connection".into(), 1))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(line: &str, block: Option<&str>) -> Result<Ask, Fail> {
        let args: Vec<String> = line.split_whitespace().map(str::to_owned).collect();
        parse(&args, block, &|path| {
            (path == "s.lua").then(|| "return 1".to_owned())
        })
    }

    #[test]
    fn do_runs_an_action_with_typed_args() {
        let a = p(
            "--autostart=false do clickup_show id=86abc n=3 on=true --json",
            Some("7"),
        )
        .unwrap();
        assert_eq!(a.request["do"], "clickup_show");
        assert_eq!(
            a.request["args"],
            json!({ "id": "86abc", "n": 3, "on": true })
        );
        assert_eq!(a.request["ctx"]["block_id"], 7);
    }

    #[test]
    fn do_runs_scripts_from_files_and_code() {
        let a = p("do s.lua self=4", None).unwrap();
        assert_eq!(a.request["script"], "return 1");
        assert_eq!(a.request["chunk"], "@s.lua");
        let a = p("do -e return self=4 --json", Some("2")).unwrap();
        assert_eq!(a.request["script"], "return");
        assert_eq!(a.request["args"]["self"], 4);
        assert_eq!(a.request["block_id"], 2);
        assert_eq!(p("do missing.lua", None).unwrap_err().1, 1);
    }

    #[test]
    fn do_with_a_method_name_calls_it() {
        let a = p("-C c1 do session.select session_id=1 window_id=2", None).unwrap();
        assert_eq!(
            a.request,
            json!({ "call": "session.select", "params": { "session_id": 1, "window_id": 2 } })
        );
    }

    #[test]
    fn window_new_builds_a_block_layout() {
        let a = p(
            "window new -s 1 Codex -c /tmp --shell /bin/zsh --interactive --json -- codex hi",
            None,
        )
        .unwrap();
        let params = &a.request["params"];
        assert_eq!(a.request["host"], "new_window");
        assert_eq!(params["session_id"], 1);
        assert_eq!(params["window_label"], "Codex");
        assert_eq!(
            params["layout"]["options"],
            json!({ "cwd": "/tmp", "command": ["codex", "hi"] })
        );
    }

    #[test]
    fn block_commands_default_to_this_pane() {
        assert_eq!(
            p("block close", Some("9")).unwrap().request["params"]["block_id"],
            9
        );
        assert_eq!(
            p("block close 3", Some("9")).unwrap().request["params"]["block_id"],
            3
        );
        assert_eq!(p("block close", None).unwrap_err().1, 2);
        let a = p("block call -s 1 -b 5 process", None).unwrap();
        assert_eq!(
            a.request["params"],
            json!({ "block_id": 5, "method": "process" })
        );
        assert_eq!(
            p("block inspect --json", Some("4")).unwrap().request["inspect"],
            4
        );
    }

    #[test]
    fn config_and_unknown_commands() {
        assert_eq!(p("config check", None).unwrap().print, Print::ConfigCheck);
        assert_eq!(
            p("config reload", None).unwrap().request["config"],
            "reload"
        );
        let e = p("layer new", None).unwrap_err();
        assert_eq!(e.1, 2);
        assert!(e.0.contains("does not support `layer"), "{e:?}");
        assert_eq!(p("do x", None).unwrap().print, Print::Api);
        assert_eq!(p("do clickup_list oops", None).unwrap_err().1, 2);
        assert_eq!(p("do s.lua --all", None).unwrap().request["args"], json!({ "all": true }));
    }

    #[test]
    fn api_call_passes_the_method_and_its_json() {
        let args: Vec<String> = ["api", "call", "-s", "7", "block.method", r#"{"block_id":"7","method":"process"}"#]
            .map(str::to_owned)
            .to_vec();
        let a = parse(&args, None, &|_| None).unwrap();
        assert_eq!(a.print, Print::Api);
        assert_eq!(
            a.request,
            json!({ "call": "block.method", "params": { "block_id": "7", "method": "process" } })
        );
        let a = p("api call -s 7 session.view", None).unwrap();
        assert_eq!(a.request["params"], json!({ "scope": 7 }));
        assert_eq!(p("api call client.list", None).unwrap().request["params"], json!({}));
        assert_eq!(p("api call x.y nope", None).unwrap_err().1, 2);
        assert_eq!(p("api call", None).unwrap_err().1, 2);
    }

    #[test]
    fn split_follows_rex_trees_command() {
        let a = p(
            "split -s 4 -b 4 --split left --focus=false --ratio 25 --label files -c /src --json -- /bin/rextree --claude-block 4 /src",
            None,
        )
        .unwrap();
        assert_eq!(a.request["host"], "new_split");
        let params = &a.request["params"];
        assert_eq!(params["anchor_id"], 4);
        assert_eq!(params["direction"], "horizontal");
        assert_eq!(params["side"], "before");
        assert_eq!(params["focus"], false);
        assert_eq!(params["ratio"], 0.75);
        assert_eq!(params["layout"]["label"], "files");
        assert_eq!(
            params["layout"]["options"],
            json!({ "cwd": "/src", "command": ["/bin/rextree", "--claude-block", "4", "/src"] })
        );
        let a = p("split --split=down", Some("2")).unwrap();
        assert_eq!(a.request["params"]["anchor_id"], 2);
        assert_eq!(a.request["params"]["direction"], "vertical");
        assert_eq!(a.request["params"]["side"], "after");
        assert_eq!(a.request["params"]["focus"], true);
        assert!(a.request["params"].get("ratio").is_none());
        assert_eq!(p("split --split sideways", None).unwrap_err().1, 2);
    }

    #[test]
    fn block_close_and_inspect_skip_the_session() {
        assert_eq!(p("block close -s 2 -b 7", None).unwrap().request["params"]["block_id"], 7);
        assert_eq!(p("block close 9", Some("3")).unwrap().request["params"]["block_id"], 9);
        assert_eq!(p("block close", Some("3")).unwrap().request["params"]["block_id"], 3);
        assert_eq!(p("block inspect -s 2 --json 5", None).unwrap().request, json!({ "inspect": 5 }));
        assert_eq!(p("block inspect --session=2", Some("4")).unwrap().request, json!({ "inspect": 4 }));
    }

    #[test]
    fn focus_names_a_block() {
        assert_eq!(
            p("focus -s 1 6", None).unwrap().request,
            json!({ "host": "focus_block", "params": { "block_id": 6 } })
        );
        assert_eq!(p("focus", Some("3")).unwrap().request["params"]["block_id"], 3);
        assert_eq!(p("focus", None).unwrap_err().1, 2);
    }

    #[test]
    fn api_answers_have_text_ids() {
        assert_eq!(
            ids_as_text(json!({ "block_ids": [3, 4], "block": { "block_id": 3, "rows": 24 }, "sessions": [{ "session_id": 1, "label": "a" }] })),
            json!({ "block_ids": ["3", "4"], "block": { "block_id": "3", "rows": 24 }, "sessions": [{ "session_id": "1", "label": "a" }] })
        );
    }
}
