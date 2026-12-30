//! `nexd`: the Rex NSH server.
//!
//! ```text
//! nexd                 run in the foreground
//! nexd --listen ADDR   listen on ADDR (default 127.0.0.1:0, a free port)
//! nexd --rex-listen EP also accept Rex clients on EP (`unix://PATH` or `HOST:PORT`)
//! nexd --status        say whether a server runs, and where
//! nexd omg-ssh HOST    run an omgd viewer in this terminal (Unix)
//! nexd --stop          ask the running server to stop (its programs end)
//! nexd omg …           OMG's agent CLI (including skill setup)
//! nexd rex …           Nex's `rex` command for Rex plugins (see rex.rs)
//! ```
//!
//! A local client starts it on demand (`--detach-child`) when none runs; it
//! then keeps running after the client quits, so programs keep running too.

use nex_core::client::Connection;
use nex_core::paths;
use nex_core::proto::Request;
use nex_core::server::{self, ServerConfig};

mod agent;
mod rex;
mod rexwire;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    #[cfg(unix)]
    if args.first().is_some_and(|arg| arg == "omg-ssh") {
        match nex_core::remote::run(&args[1..]) {
            Ok(code) => std::process::exit(code),
            Err(error) => {
                eprintln!("OMG SSH: {error}");
                std::process::exit(1);
            }
        }
    }
    if args.first().is_some_and(|arg| arg == "omg") {
        match agent::omg::run(&args[1..]) {
            Ok(code) => std::process::exit(code),
            Err((message, code)) => {
                eprintln!("omg: {message}");
                std::process::exit(code);
            }
        }
    }
    // `nexd rex …`: Nex's `rex` command (see rex.rs).
    if args.first().is_some_and(|a| a == "rex") {
        rex::main(args[1..].to_vec());
    }
    // Not for `nexd rex`: it opens panes in the folder it is run in.
    paths::leave_start_folder();
    let mut config = ServerConfig::default();
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--listen" => {
                i += 1;
                config.listen = args.get(i).cloned().unwrap_or_else(|| usage());
            }
            "--shell" => {
                i += 1;
                let s = args.get(i).cloned().unwrap_or_else(|| usage());
                config.shell = Some(s.split_whitespace().map(str::to_owned).collect());
            }
            "--rex-listen" => {
                i += 1;
                let endpoint = args.get(i).cloned().unwrap_or_else(|| usage());
                config.rex_listen.push(endpoint);
            }
            "--rex-allow-anonymous" => config.rex_allow_anonymous = true,
            "--no-session" => config.initial_session = false,
            "--detach-child" => {}
            "--status" => return status(),
            "--stop" => return stop(),
            "-h" | "--help" => usage(),
            "-V" | "--version" => {
                println!("nexd {}", server::VERSION);
                return;
            }
            other => {
                eprintln!("nexd: unknown argument {other}");
                usage();
            }
        }
        i += 1;
    }
    if let Some(ep) = paths::read_endpoint()
        && std::net::TcpStream::connect(&ep.address).is_ok()
    {
        eprintln!("nexd: a server already runs at {} (pid {})", ep.address, ep.pid);
        std::process::exit(1);
    }
    let handle = match server::start(config) {
        Ok(h) => h,
        Err(e) => {
            eprintln!("nexd: {e}");
            std::process::exit(1);
        }
    };
    eprintln!("nexd {} listening on {}", server::VERSION, handle.address());
    for endpoint in &handle.rex_endpoints {
        eprintln!("nexd rex control listening on {endpoint}");
    }
    handle.wait();
}

fn usage() -> ! {
    eprintln!(
        "usage: nexd [--listen ADDR] [--rex-listen ENDPOINT]... [--rex-allow-anonymous] [--shell CMD] [--no-session] | --status | --stop | --version"
    );
    eprintln!("  nexd omg --help for OMG agent commands and skill setup");
    eprintln!("  --rex-listen takes unix://PATH or HOST:PORT; non-loopback TCP needs --rex-allow-anonymous");
    std::process::exit(2);
}

fn status() {
    match paths::read_endpoint() {
        Some(ep) if std::net::TcpStream::connect(&ep.address).is_ok() => {
            println!("running at {} (pid {}, version {})", ep.address, ep.pid, ep.version);
            for endpoint in &ep.rex_listeners {
                println!("rex control: {endpoint}");
            }
        }
        _ => {
            println!("not running");
            std::process::exit(1);
        }
    }
}

fn stop() {
    let Some(ep) = paths::read_endpoint() else {
        println!("not running");
        return;
    };
    match Connection::connect(&ep.address, &ep.token, "nexd --stop", |_| {}) {
        Ok(c) => {
            c.request(Request::StopServer);
            std::thread::sleep(std::time::Duration::from_millis(300));
            println!("stopped");
        }
        Err(e) => {
            eprintln!("nexd: {e}");
            std::process::exit(1);
        }
    }
}
