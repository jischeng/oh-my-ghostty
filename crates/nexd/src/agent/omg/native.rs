//! Managed pane operations use one live, authenticated connection per command.
//! No autostart, retries, alternative servers or raw PTY writes.
use super::*;

pub(super) fn run(ep: &Endpoint, command: &str, args: &Args) -> Result<i32, Fail> {
    let (tx, rx) = channel();
    let conn = Connection::connect(&ep.address, &ep.token, "omg", move |event| {
        if let ClientEvent::Message(msg @ (ServerMsg::Reply { .. } | ServerMsg::Model(_))) = event {
            let _ = tx.send(msg);
        }
    })
    .map_err(|e| (format!("cannot reach OMG: {e}"), 1))?;
    if conn.protocol < 10 || conn.info.pid != ep.pid {
        return fail("OMG server changed or lacks checked pane operations", 1);
    }
    let ServerMsg::Model(model) = receive(&rx, Instant::now() + Duration::from_secs(3))? else {
        return fail("expected the OMG session model", 1);
    };
    let json = args.has("--json");
    let me = env::var("OMG_PANE_ID").ok().and_then(|p| p.parse::<u64>().ok());
    if command == "whoami" {
        let mut out =
            json!({"terminal": "OMG", "pid": ep.pid, "protocol": conn.protocol, "server_version": conn.info.version});
        if let Some(pane) = me.and_then(|id| model.pane(id))
            && let Some((s, tab)) = model
                .sessions
                .iter()
                .find_map(|s| s.tabs.iter().find(|tab| tab.holds(pane.id)).map(|tab| (s, tab)))
        {
            out["session_id"] = json!(wire_id("session", s.id));
            out["window_id"] = json!(wire_id("window", tab.id));
            out["block_id"] = json!(wire_id("block", pane.id));
            out["context"] = json!(pane.context);
            out["cwd"] = json!(pane.cwd);
        }
        print_json(&out);
        return Ok(0);
    }
    let sid = args.get(&["-s"]).map(|s| id("session", s)).transpose()?;
    if sid.is_some_and(|id| model.session(id).is_none()) {
        return fail("no such OMG session", 3);
    }
    if command == "block ls" {
        list(&model, sid, me, json);
        return Ok(0);
    }
    let sid = sid.expect("validated session");
    let request = if command == "ssh" {
        Request::NewSshTab {
            session: sid,
            after: None,
            host: args.words[0].clone(),
        }
    } else {
        let pane = target(&model, sid, args)?;
        let generation = pane.context.generation.clone();
        match command {
            "split" => {
                let direction = match args.words[0].as_str() {
                    "right" => SplitDirection::Right,
                    "left" => SplitDirection::Left,
                    "above" => SplitDirection::Up,
                    "below" => SplitDirection::Down,
                    _ => return fail("expected right, left, above or below", 2),
                };
                Request::Split {
                    pane: pane.id,
                    direction,
                    share: None,
                    cwd: None,
                }
            }
            "exec" => {
                let timeout_ms = args
                    .get(&["--timeout-ms"])
                    .unwrap_or("10000")
                    .parse::<u32>()
                    .ok()
                    .filter(|n| (1..=30_000).contains(n))
                    .ok_or_else(|| ("--timeout-ms must be 1..30000".to_owned(), 2))?;
                Request::ExecPane {
                    pane: pane.id,
                    generation,
                    argv: args.command.clone(),
                    timeout_ms,
                }
            }
            "send" => {
                if Some(pane.id) == me {
                    return fail("refusing to send to the agent's own pane", 2);
                }
                // Attach without taking focus or resizing. The server
                // checks focus, generation, foreground and echo at delivery.
                conn.send(ClientMsg::Attach { pane: pane.id });
                Request::SubmitPaneInput(PaneSubmission {
                    pane: pane.id,
                    client: conn.client_id,
                    generation,
                    foreground_pid: pane.foreground_pid,
                    auto_agent: None,
                    text: args.command[0].clone(),
                })
            }
            _ => unreachable!(),
        }
    };
    let wanted = conn.request(request);
    let deadline = Instant::now() + Duration::from_secs(35);
    let reply = loop {
        if let ServerMsg::Reply { id, reply } = receive(&rx, deadline)?
            && id == wanted
        {
            break reply;
        }
    };
    match reply {
        Reply::Error(message) => fail(message, 1),
        Reply::Executed { code, stdout, stderr } => {
            io::stdout()
                .write_all(&stdout)
                .and_then(|_| io::stderr().write_all(&stderr))
                .map_err(|e| (e.to_string(), 1))?;
            Ok(code)
        }
        Reply::PaneInput(InputResult::Sent) => Ok(0),
        Reply::PaneInput(reason) => fail(
            format!("input refused: {reason:?}. Check the pane before continuing"),
            1,
        ),
        Reply::Tab(_, pane) | Reply::Pane(pane) => {
            let block = wire_id("block", pane);
            if json {
                let mut out = json!({"session_id": wire_id("session", sid), "block_ids": [block]});
                if let Reply::Tab(tab, _) = reply {
                    out["window_id"] = json!(wire_id("window", tab));
                }
                print_json(&out);
            } else {
                println!("{block}");
            }
            Ok(0)
        }
        _ => fail("unexpected OMG reply", 1),
    }
}

fn receive(rx: &Receiver<ServerMsg>, deadline: Instant) -> Result<ServerMsg, Fail> {
    rx.recv_timeout(deadline.saturating_duration_since(Instant::now()))
        .map_err(|_| {
            (
                "No OMG reply. The outcome is unknown. Check the pane before retrying.".into(),
                1,
            )
        })
}

fn target<'a>(model: &'a Model, sid: u64, args: &Args) -> Result<&'a PaneInfo, Fail> {
    let bid = id("block", required(args, "-b")?)?;
    let pane = model
        .pane(bid)
        .filter(|_| model.session(sid).is_some_and(|s| s.tabs.iter().any(|t| t.holds(bid))))
        .ok_or_else(|| ("no such block in that session".to_owned(), 3))?;
    let matches = match &pane.context.location {
        PaneLocation::Local => args.has("--local"),
        PaneLocation::Ssh { host, .. } => args.get(&["--host"]) == Some(host.as_str()),
        PaneLocation::Unknown => false,
    };
    if !matches
        || pane.context.state != ConnectionState::Ready
        || pane.exited.is_some()
        || pane.cwd.is_empty()
        || pane.context.generation != required(args, "--generation")?
    {
        return fail(
            "pane target is unknown, offline or changed. Check omg block ls --json",
            1,
        );
    }
    Ok(pane)
}

fn list(model: &Model, sid: Option<u64>, me: Option<u64>, json: bool) {
    let mut blocks = Vec::new();
    if !json {
        println!("SESSION\tTAB\tBLOCK\tTARGET\tSTATE\tPROGRAM\tCWD");
    }
    for session in model.sessions.iter().filter(|s| sid.is_none_or(|id| id == s.id)) {
        for tab in &session.tabs {
            for pane in tab.panes().into_iter().filter_map(|p| model.pane(p)) {
                if json {
                    blocks.push(json!({
                        "session_id": wire_id("session", session.id),
                        "session": session.name,
                        "window_id": wire_id("window", tab.id),
                        "block_id": wire_id("block", pane.id),
                        "label": pane.name, "program": pane.program, "title": pane.title,
                        "me": me == Some(pane.id), "focused": tab.focused == pane.id && session.active_tab == tab.id,
                        "cwd": pane.cwd, "context": pane.context,
                        "password_input": pane.password_input, "exited": pane.exited,
                    }));
                } else {
                    let host = match &pane.context.location {
                        PaneLocation::Local => "local",
                        PaneLocation::Ssh { host, .. } => host,
                        PaneLocation::Unknown => "?",
                    };
                    println!(
                        "{}\t{}\t{}\t{}\t{:?}\t{}\t{}",
                        session.id,
                        tab.id,
                        pane.id,
                        host,
                        pane.context.state,
                        pane.program.escape_debug(),
                        pane.cwd.escape_debug()
                    );
                }
            }
        }
    }
    if json {
        print_json(&json!({ "blocks": blocks }));
    }
}
