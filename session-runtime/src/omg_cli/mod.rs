//! Standalone lightweight `omg` CLI entrypoint and subcommand dispatcher.
pub mod commands;
pub mod format;
pub mod protocol;
pub mod transport;

use std::env;

use commands::{
    cmd_api, cmd_config, cmd_do, cmd_doctor, cmd_events, cmd_install_cli, cmd_keymap, cmd_open,
    cmd_pane, cmd_quick_terminal, cmd_run, cmd_ssh, cmd_tab, cmd_version, cmd_window,
    cmd_workspace, parse_global_flags, GlobalContext,
};

pub const EXIT_OK: i32 = 0;
pub const EXIT_ERR: i32 = 1;
pub const EXIT_USAGE: i32 = 2;
pub const EXIT_UNAVAILABLE: i32 = 69;
pub const EXIT_TIMEOUT: i32 = 124;

pub const MAIN_HELP: &str = "\
omg — Oh My Ghostty CLI

Usage:
  omg [global options] <command> [options] [args...]

Global options:
  --json              Emit machine-readable JSON output
  --socket <path>     Override control socket path (or OMG_CONTROL_SOCKET)
  --channel <name>    Target OMG channel (release|debug|debug-workspace|debug-pty)
  --no-launch         Do not auto-launch OMG if not running

Commands:
  workspace           Manage workspaces (list, switch, new)
  window              Manage windows (new, list, focus, close)
  tab                 Manage tabs (new, list, focus, close)
  pane                Manage panes (split, list, focus, close, zoom, send, read, wait, events)
  run                 Run a command in a split, tab, or window
  edit                Open files in the OMG editor
  view                Preview files or open URLs in OMG
  quick-terminal      Control the quick terminal (toggle, show, hide)
  config              Manage Lua configuration (path, check, reload, status)
  do                  Execute a one-shot Lua script via omg-lua
  api                 Inspect or call Control Plane v2 APIs (list, describe, call)
  events              Stream Control Plane v2 events
  keymap              Inspect merged keybindings, modes, sources, and conflicts
  session             Manage persistent sessions (alias: sessions)
  mobile              Manage mobile access
  ssh                 Connect over SSH with OMG pane handoff
  doctor              Inspect OMG control plane health
  version             Show CLI and OMG version
  install-cli         Install `omg` symlink into PATH
  help [command]      Show help for a command
";

pub fn command_help(topic: Option<&str>) -> &'static str {
    match topic {
        Some("workspace") => "\
Usage:
  omg workspace list
  omg workspace switch <workspace>
  omg workspace new [name] [--no-switch]
",
        Some("window") => "\
Usage:
  omg window list [--workspace <ws>] [--all-workspaces]
  omg window new [--cwd <dir>] [--title <title>] [--workspace <ws>] [--focus=false] [-- <cmd...>]
  omg window focus [window]
  omg window close [window] [--force]
",
        Some("tab") => "\
Usage:
  omg tab list [--window <id>] [--workspace <ws>] [--all-workspaces]
  omg tab new [--window <id>] [--workspace <ws>] [--cwd <dir>] [--title <title>] [--focus=false] [-- <cmd...>]
  omg tab focus <tab>
  omg tab close [tab] [--force]
",
        Some("pane") => "\
Usage:
  omg pane list [--tab <id>] [--window <id>] [--workspace <ws>] [--all-workspaces]
  omg pane split [--pane <id>] [--direction right|down|left|up] [--ratio <f>] [--focus=false] [--cwd <dir>] [--env K=V] [--persist] [-- <cmd...>]
  omg pane focus <pane>
  omg pane close [pane] [--force]
  omg pane zoom [pane] [--state on|off|toggle]
  omg pane send [--pane <id>] [--enter] [--bracketed-paste] [--key <k>] [--keys <k1,k2>] [text...]
  omg pane read [pane] [--scope viewport|scrollback] [--lines <n>] [--max-bytes <n>]
  omg pane wait [pane] [--timeout <dur>] [--until exit|command_finished|any] [--output] [--lines <n>]
  omg pane events [--pane <id>] [--event <name>] [--events <e1,e2>]
",
        Some("run") => "\
Usage:
  omg run [--split right|down|left|up | --tab | --window] [--pane <id>] [--window <id>] [--workspace <ws>]
          [--cwd <dir>] [--env K=V] [--ratio <f>] [--focus=false] [--wait] [--output]
          [--timeout <dur>] [--keep-open | --close-on-exit] [--persist] [--json] -- <cmd...>
",
        Some("edit") => "\
Usage:
  omg edit [--split right|down|left|up | --tab | --current] [--wait] <path[:line[:column]]...>
",
        Some("view") => "\
Usage:
  omg view [--split right|down|left|up | --tab | --current] <path|url...>
",
        Some("quick-terminal") => "\
Usage:
  omg quick-terminal toggle|show|hide
",
        Some("config") => "\
Usage:
  omg config path
  omg config check [path] [--live]
  omg config reload
  omg config status
",
        Some("do") => "\
Usage:
  omg do <script> [--action <name>] [--] [args...]
",
        Some("api") => "\
Usage:
  omg api list [--family <name>]
  omg api describe <method>
  omg api call <method> [json]
",
        Some("events") => "\
Usage:
  omg events [--topic <topic>...] [--topics <t1,t2>] [--snapshot] [--pane <id>] [--tab <id>] [--window <id>]
",
        Some("keymap") => "\
Usage:
  omg keymap [--mode <name>]
  omg keymap list [--mode <name>]
  omg keymap check
",
        Some("ssh") => "\
Usage:
  omg ssh [flags] [--] <ssh args...>
",
        Some("install-cli") => "\
Usage:
  omg install-cli [--dir <path>] [--force] [--uninstall]
",
        _ => MAIN_HELP,
    }
}

pub fn run_from_env() -> i32 {
    let args: Vec<String> = env::args().skip(1).collect();
    run(&args)
}

pub fn run(args: &[String]) -> i32 {
    // Pass-through subcommands that own their entire argument vector (when first arg).
    if let Some(first) = args.first().map(String::as_str) {
        match first {
            "session" | "sessions" => {
                return match crate::session_cli::run(&args[1..]) {
                    Ok(code) => code as i32,
                    Err(err) => {
                        eprintln!("omg session: {err}");
                        EXIT_ERR
                    }
                };
            }
            "mobile" => {
                return match crate::mobile::run(&args[1..]) {
                    Ok(()) => EXIT_OK,
                    Err(err) => {
                        eprintln!("omg mobile: {err}");
                        EXIT_ERR
                    }
                };
            }
            "ssh" | "+ssh" => {
                return cmd_ssh(&args[1..]);
            }
            _ => {}
        }
    }

    let mut ctx = GlobalContext::from_env();
    let rest = match parse_global_flags(args, &mut ctx) {
        Ok(r) => r,
        Err(msg) => {
            eprintln!("omg: {msg}");
            return EXIT_USAGE;
        }
    };

    let Some(cmd) = rest.first().map(String::as_str) else {
        print!("{MAIN_HELP}");
        return EXIT_OK;
    };

    if matches!(cmd, "-h" | "--help") {
        print!("{MAIN_HELP}");
        return EXIT_OK;
    }
    if cmd == "--version" || cmd == "-V" {
        return match cmd_version(&[], &ctx) {
            Ok(code) => code,
            Err(msg) => {
                eprintln!("omg: {msg}");
                EXIT_USAGE
            }
        };
    }
    if cmd == "help" {
        print!("{}", command_help(rest.get(1).map(String::as_str)));
        return EXIT_OK;
    }

    let sub_args = &rest[1..];
    if sub_args
        .iter()
        .take_while(|a| a.as_str() != "--")
        .any(|a| a == "-h" || a == "--help")
    {
        let topic = cmd.strip_prefix('+').unwrap_or(cmd);
        print!("{}", command_help(Some(topic)));
        return EXIT_OK;
    }

    let result = match cmd {
        "workspace" => cmd_workspace(sub_args, &ctx),
        "window" => cmd_window(sub_args, &ctx),
        "tab" => cmd_tab(sub_args, &ctx),
        "pane" => cmd_pane(sub_args, &ctx),
        "run" => cmd_run(sub_args, &ctx),
        "edit" | "+edit" => cmd_open(true, sub_args, &ctx),
        "view" | "+view" => cmd_open(false, sub_args, &ctx),
        "quick-terminal" => cmd_quick_terminal(sub_args, &ctx),
        "config" => cmd_config(sub_args, &ctx),
        "do" => cmd_do(sub_args, &ctx),
        "api" => cmd_api(sub_args, &ctx),
        "events" => cmd_events(sub_args, &ctx),
        "keymap" => cmd_keymap(sub_args, &ctx),
        "doctor" => cmd_doctor(sub_args, &ctx),
        "version" => cmd_version(sub_args, &ctx),
        "install-cli" => cmd_install_cli(sub_args, &ctx),
        "session" | "sessions" => {
            return match crate::session_cli::run(sub_args) {
                Ok(code) => code as i32,
                Err(err) => {
                    eprintln!("omg session: {err}");
                    EXIT_ERR
                }
            };
        }
        "mobile" => {
            return match crate::mobile::run(sub_args) {
                Ok(()) => EXIT_OK,
                Err(err) => {
                    eprintln!("omg mobile: {err}");
                    EXIT_ERR
                }
            };
        }
        "ssh" | "+ssh" => return cmd_ssh(sub_args),
        other => Err(format!(
            "unknown command `{other}` (run `omg help` for usage)"
        )),
    };

    match result {
        Ok(code) => code,
        Err(msg) => {
            eprintln!("omg: {msg}");
            EXIT_USAGE
        }
    }
}
