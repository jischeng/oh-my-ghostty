//! End to end: a real server, real programs in pseudo-terminals, clients
//! over TCP.

use super::*;
use crate::client::{ClientEvent, Connection};
use std::sync::mpsc::{Receiver, channel};

fn shell_echo(text: &str) -> Vec<String> {
    #[cfg(windows)]
    {
        vec!["cmd.exe".into(), "/K".into(), format!("echo {text}")]
    }
    #[cfg(not(windows))]
    {
        vec!["/bin/sh".into(), "-c".into(), format!("echo {text}; sleep 30")]
    }
}

fn server() -> ServerHandle {
    start(ServerConfig {
        publish_endpoint: false,
        initial_session: false,
        token: Some("t".into()),
        shell: Some(shell_echo("ready")),
        ..ServerConfig::default()
    })
    .unwrap()
}

fn connect(h: &ServerHandle) -> (Connection, Receiver<ServerMsg>) {
    let (tx, rx) = channel();
    let conn = Connection::connect(h.address(), "t", "test", move |ev| {
        if let ClientEvent::Message(m) = ev {
            let _ = tx.send(m);
        }
    })
    .unwrap();
    (conn, rx)
}

fn wait_for<T>(rx: &Receiver<ServerMsg>, what: &str, mut f: impl FnMut(&ServerMsg) -> Option<T>) -> T {
    let deadline = Instant::now() + Duration::from_secs(20);
    while Instant::now() < deadline {
        if let Ok(m) = rx.recv_timeout(Duration::from_millis(100))
            && let Some(v) = f(&m)
        {
            return v;
        }
    }
    panic!("timed out waiting for {what}");
}

fn reply(rx: &Receiver<ServerMsg>, id: u64) -> Reply {
    wait_for(rx, "reply", |m| match m {
        ServerMsg::Reply { id: i, reply } if *i == id => Some(reply.clone()),
        _ => None,
    })
}

#[test]
fn rejects_a_wrong_token() {
    let h = server();
    let err = Connection::connect(h.address(), "nope", "x", |_| {}).err().unwrap();
    assert_eq!(err.kind(), io::ErrorKind::PermissionDenied);
    h.shutdown();
}

#[test]
fn sessions_tabs_splits_and_streams() {
    let h = server();
    let (a, rx) = connect(&h);
    let id = a.request(Request::CreateSession { name: Some("work".into()), cwd: None, command: None });
    let Reply::Session(sid, tid, pane) = reply(&rx, id) else { panic!() };

    // The model names the session.
    wait_for(&rx, "model", |m| match m {
        ServerMsg::Model(model) => model.session(sid).filter(|s| s.name == "work").map(|_| ()),
        _ => None,
    });

    // Attach: the program's output arrives (snapshot or live).
    a.send(ClientMsg::Attach { pane });
    let mut emu = Emulator::new(80, 24, 100);
    wait_for(&rx, "ready", |m| {
        match m {
            ServerMsg::Snapshot { pane: p, data, .. } if *p == pane => {
                emu = Emulator::from_snapshot(data, 100).unwrap();
            }
            ServerMsg::Output { pane: p, data } if *p == pane => emu.feed(data),
            _ => {}
        }
        emu.text().contains("ready").then_some(())
    });

    // A second client attaching later gets the same screen from its snapshot.
    let (b, rx2) = connect(&h);
    b.send(ClientMsg::Attach { pane });
    let text = wait_for(&rx2, "snapshot", |m| match m {
        ServerMsg::Snapshot { data, .. } => Some(Emulator::from_snapshot(data, 100).unwrap().text()),
        _ => None,
    });
    assert!(text.contains("ready"), "{text:?}");

    // Splits and tabs.
    let id = a.request(Request::Split { pane, direction: SplitDirection::Right, share: None, cwd: None });
    let Reply::Pane(right) = reply(&rx, id) else { panic!() };
    let id = a.request(Request::NewTab { session: sid, cwd: None, after: None, command: None });
    let Reply::Tab(tab2, _) = reply(&rx, id) else { panic!() };
    let model = wait_for(&rx, "model with two tabs", |m| match m {
        ServerMsg::Model(model) if model.session(sid).is_some_and(|s| s.tabs.len() == 2) => Some(model.clone()),
        _ => None,
    });
    let s = model.session(sid).unwrap();
    assert_eq!(s.active_tab, tab2);
    assert_eq!(s.tabs[0].layout.panes(), vec![pane, right]);
    assert_eq!(s.tabs[0].focused, right);

    // Resize ownership: the first to declare a size owns it.
    a.send(ClientMsg::Resize { pane, cols: 100, rows: 30 });
    wait_for(&rx, "resized", |m| match m {
        ServerMsg::Resized { pane: p, cols: 100, rows: 30 } if *p == pane => Some(()),
        _ => None,
    });
    // b declares a size too; a still owns it, so it does not apply.
    b.send(ClientMsg::Resize { pane, cols: 60, rows: 20 });
    // Typing in b moves ownership and its size to b.
    b.send(ClientMsg::Input { pane, data: vec![] });
    wait_for(&rx, "resized to b", |m| match m {
        ServerMsg::Resized { pane: p, cols: 60, rows: 20 } if *p == pane => Some(()),
        _ => None,
    });

    // Closing the first tab's panes closes the tab.
    let id = a.request(Request::CloseTab { tab: tid });
    assert_eq!(reply(&rx, id), Reply::Ok);
    let id = a.request(Request::RenameTab { tab: tab2, name: Some(" logs ".into()) });
    assert_eq!(reply(&rx, id), Reply::Ok);
    wait_for(&rx, "one tab named logs", |m| match m {
        ServerMsg::Model(model) => model
            .session(sid)
            .filter(|s| s.tabs.len() == 1 && s.tabs[0].name.as_deref() == Some("logs"))
            .map(|_| ()),
        _ => None,
    });
    h.shutdown();
}

#[test]
fn a_program_that_ends_closes_its_pane() {
    let h = start(ServerConfig {
        publish_endpoint: false,
        initial_session: false,
        token: Some("t".into()),
        ..ServerConfig::default()
    })
    .unwrap();
    let (a, rx) = connect(&h);
    #[cfg(windows)]
    let cmd = vec!["cmd.exe".to_owned(), "/C".to_owned(), "exit 3".to_owned()];
    #[cfg(not(windows))]
    let cmd = vec!["/bin/sh".to_owned(), "-c".to_owned(), "exit 3".to_owned()];
    let id = a.request(Request::CreateSession { name: None, cwd: None, command: Some(cmd) });
    let Reply::Session(sid, _, pane) = reply(&rx, id) else { panic!() };
    wait_for(&rx, "exit", |m| match m {
        ServerMsg::Event { pane: p, event: PaneEvent::Exited { code } } if *p == pane => Some(*code),
        _ => None,
    });
    wait_for(&rx, "session gone", |m| match m {
        ServerMsg::Model(model) if model.session(sid).is_none() => Some(()),
        _ => None,
    });
    h.shutdown();
}

#[cfg(unix)]
#[test]
fn a_programs_last_output_comes_before_its_pane_closes() {
    let h = server();
    let (a, rx) = connect(&h);
    let script = "read go; i=0; while [ $i -lt 3000 ]; do echo line $i; i=$((i+1)); done; echo the-end";
    let id = a.request(Request::CreateSession { name: None, cwd: None, command: Some(vec!["/bin/sh".into(), "-c".into(), script.into()]) });
    let Reply::Session(_, _, pane) = reply(&rx, id) else { panic!() };
    a.send(ClientMsg::Attach { pane });
    a.send(ClientMsg::Input { pane, data: b"\n".to_vec() });
    let mut text = String::new();
    wait_for(&rx, "exit", |m| match m {
        ServerMsg::Output { pane: p, data } if *p == pane => {
            text.push_str(&String::from_utf8_lossy(data));
            None
        }
        ServerMsg::Event { pane: p, event: PaneEvent::Exited { .. } } if *p == pane => Some(()),
        _ => None,
    });
    assert!(text.trim_end().ends_with("the-end"), "{:?}", &text[text.len().saturating_sub(80)..]);
    h.shutdown();
}

#[test]
fn the_chosen_shell_starts_new_panes() {
    let h = server();
    let (a, rx) = connect(&h);
    let id = a.request(Request::SetShell { command: None });
    assert_eq!(reply(&rx, id), Reply::Ok);
    let id = a.request(Request::CreateSession { name: None, cwd: None, command: None });
    let Reply::Session(sid, _, _) = reply(&rx, id) else { panic!() };
    let id = a.request(Request::NewTab { session: sid, cwd: None, after: None, command: None });
    let Reply::Tab(..) = reply(&rx, id) else { panic!() };
    let id = a.request(Request::SetShell { command: Some(shell_echo("chosen")) });
    assert_eq!(reply(&rx, id), Reply::Ok);
    let id = a.request(Request::NewTab { session: sid, cwd: None, after: None, command: None });
    let Reply::Tab(..) = reply(&rx, id) else { panic!() };
}

/// macOS starts a program from the Dock with 256 files at most, and a pane
/// holds three.
#[cfg(unix)]
#[test]
fn a_hundred_panes_fit_in_the_files_a_desktop_app_starts_with() {
    let mut limit = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
    unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) };
    limit.rlim_cur = 256;
    assert_eq!(unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &limit) }, 0);
    let h = server();
    let (a, rx) = connect(&h);
    for n in 1..=100 {
        let id = a.request(Request::CreateSession { name: None, cwd: None, command: None });
        let r = reply(&rx, id);
        assert!(matches!(r, Reply::Session(..)), "pane {n}: {r:?}");
    }
    h.shutdown();
}

#[cfg(unix)]
#[test]
fn a_marked_command_reports_its_code_and_how_long_it_ran() {
    let h = start(ServerConfig {
        publish_endpoint: false,
        initial_session: false,
        token: Some("t".into()),
        ..ServerConfig::default()
    })
    .unwrap();
    let (a, rx) = connect(&h);
    // What a shell with OSC 133 integration prints around a command: a D
    // without a B before it (an empty prompt line) reports nothing.
    let script = r"printf '\033]133;D;0\007\033]133;B\007'; read -r go; sleep 0.3; printf '\033]133;D;3\007'; sleep 5";
    let cmd = vec!["/bin/sh".to_owned(), "-c".to_owned(), script.to_owned()];
    let id = a.request(Request::CreateSession { name: None, cwd: None, command: Some(cmd) });
    let Reply::Session(_, _, pane) = reply(&rx, id) else { panic!() };
    // The shell can start before the emulator thread. Begin the measured
    // sleep only once the server has parsed B, even under CPU contention.
    let deadline = Instant::now() + Duration::from_secs(5);
    while h.state.lock().panes[&pane].command_started.is_none() {
        assert!(Instant::now() < deadline, "waiting for OSC 133 B");
        thread::sleep(Duration::from_millis(5));
    }
    a.send(ClientMsg::Input { pane, data: b"go\r".to_vec() });
    let (code, millis) = wait_for(&rx, "command finished", |m| match m {
        ServerMsg::Event { pane: p, event: PaneEvent::CommandFinished { code, millis } } if *p == pane => Some((*code, *millis)),
        _ => None,
    });
    assert_eq!(code, Some(3));
    assert!((250..5000).contains(&millis), "{millis}");
    h.shutdown();
}

#[cfg(unix)]
#[test]
fn program_status_reports_set_activity_and_brief() {
    let h = start(ServerConfig {
        publish_endpoint: false,
        initial_session: false,
        token: Some("t".into()),
        ..ServerConfig::default()
    })
    .unwrap();
    let (a, rx) = connect(&h);
    let script = concat!(
        r"printf '\033]7501;state=working:app=deploy:msg=RGVwbG95aW5nIHYyLjQuMQ==\007'; sleep 0.8; ",
        r"printf '\033]7501;state=working:id=us-east:title=VVMgRWFzdA==:msg=UHVzaGluZyBpbWFnZQ==\007'; sleep 0.8; ",
        r"printf '\033]7501;state=clear:id=us-east\007'; sleep 0.8; ",
        r"printf '\033]133;A\007'; sleep 5"
    );
    let cmd = vec!["/bin/sh".to_owned(), "-c".to_owned(), script.to_owned()];
    let id = a.request(Request::CreateSession { name: None, cwd: None, command: Some(cmd) });
    let Reply::Session(_, _, pane) = reply(&rx, id) else { panic!() };
    let activity = |rx: &Receiver<ServerMsg>, want: Activity, want_msg: Option<&str>, what: &str| {
        wait_for(rx, what, |m| match m {
            ServerMsg::Model(model) => model
                .panes
                .iter()
                .find(|p| p.id == pane)
                .filter(|p| p.activity == want && p.activity_message.as_deref() == want_msg)
                .map(|_| ()),
            _ => None,
        });
    };
    // Root record, then a child record whose title and message are newer.
    activity(&rx, Activity::Working, Some("Deploying v2.4.1"), "root brief");
    activity(&rx, Activity::Working, Some("Pushing image"), "child brief");
    // Clearing the child falls back to the root brief; a shell prompt drops
    // the working record.
    activity(&rx, Activity::Working, Some("Deploying v2.4.1"), "root brief after clear");
    activity(&rx, Activity::Idle, None, "idle after prompt");
    h.shutdown();
}

#[cfg(unix)]
#[test]
fn floating_panes_open_focus_hide_and_close() {
    let h = server();
    let (a, rx) = connect(&h);
    // A program that outlives the test, so no pane goes away by itself (the
    // default shell can exit early on CI and the last close then misses).
    let long = || Some(vec!["/bin/sh".to_owned(), "-c".to_owned(), "sleep 120".to_owned()]);
    let id = a.request(Request::CreateSession { name: None, cwd: None, command: long() });
    let Reply::Session(sid, tid, tiled) = reply(&rx, id) else { panic!() };
    let tab_of = |rx: &Receiver<ServerMsg>, what: &str, f: &dyn Fn(&TabInfo) -> bool| -> TabInfo {
        wait_for(rx, what, |m| match m {
            ServerMsg::Model(model) => model.session(sid).and_then(|s| s.tabs.iter().find(|t| t.id == tid)).filter(|t| f(t)).cloned(),
            _ => None,
        })
    };

    // A new float opens above the tab, clamped inside it, and takes focus.
    let id = a.request(Request::NewFloat { tab: tid, bounds: [0.5, 0.5, 0.8, 0.8], cwd: None, command: long() });
    let Reply::Pane(float) = reply(&rx, id) else { panic!() };
    let tab = tab_of(&rx, "float opened", &|t| t.floats.len() == 1);
    assert_eq!(tab.focused, float);
    assert_eq!(tab.layout, Layout::Pane(tiled));
    assert!(tab.floats[0].bounds.iter().zip([0.2, 0.2, 0.8, 0.8]).all(|(a, b)| (a - b).abs() < 1e-5));
    assert!(tab.holds(float));
    assert_eq!(tab.panes(), vec![tiled, float]);

    // Hiding it returns focus to the tiled pane; focusing shows it again.
    let id = a.request(Request::MinimizeFloat { pane: float, minimized: true });
    assert_eq!(reply(&rx, id), Reply::Ok);
    let tab = tab_of(&rx, "float hidden", &|t| t.floats[0].minimized);
    assert_eq!(tab.focused, tiled);
    let id = a.request(Request::FocusPane { pane: float });
    assert_eq!(reply(&rx, id), Reply::Ok);
    let tab = tab_of(&rx, "float shown", &|t| !t.floats[0].minimized);
    assert_eq!(tab.focused, float);

    // A floating pane does not split.
    let id = a.request(Request::Split { pane: float, direction: SplitDirection::Right, share: None, cwd: None });
    assert!(matches!(reply(&rx, id), Reply::Error(_)));

    // Closing it leaves the tab and focuses the tiled pane.
    let id = a.request(Request::ClosePane { pane: float });
    assert_eq!(reply(&rx, id), Reply::Ok);
    let tab = tab_of(&rx, "float closed", &|t| t.floats.is_empty());
    assert_eq!(tab.focused, tiled);

    // A tiled pane floats out of its split and docks back beside another.
    let id = a.request(Request::Split { pane: tiled, direction: SplitDirection::Right, share: None, cwd: None });
    let Reply::Pane(right) = reply(&rx, id) else { panic!() };
    let id = a.request(Request::FloatPane { pane: right, bounds: None });
    assert_eq!(reply(&rx, id), Reply::Ok);
    let tab = tab_of(&rx, "pane floated", &|t| t.float(right).is_some());
    assert_eq!(tab.layout, Layout::Pane(tiled));
    assert_eq!(tab.focused, right);
    let id = a.request(Request::FloatPane { pane: tiled, bounds: None });
    assert!(matches!(reply(&rx, id), Reply::Error(_)), "the last tiled pane stays");
    let id = a.request(Request::DockPane { pane: right, target: tiled, direction: SplitDirection::Down });
    assert_eq!(reply(&rx, id), Reply::Ok);
    let tab = tab_of(&rx, "pane docked", &|t| t.floats.is_empty() && t.layout.contains(right));
    assert_eq!(tab.focused, right);

    // Closing the last tiled pane: the float takes the tab.
    let id = a.request(Request::NewFloat { tab: tid, bounds: [0.1, 0.1, 0.5, 0.5], cwd: None, command: long() });
    let Reply::Pane(top) = reply(&rx, id) else { panic!() };
    let id = a.request(Request::ClosePane { pane: right });
    assert_eq!(reply(&rx, id), Reply::Ok);
    let id = a.request(Request::ClosePane { pane: tiled });
    assert_eq!(reply(&rx, id), Reply::Ok);
    let tab = tab_of(&rx, "float tiled", &|t| t.layout == Layout::Pane(top));
    assert!(tab.floats.is_empty());
    assert_eq!(tab.focused, top);

    // Closing the tab stops its floating panes too.
    let id = a.request(Request::NewFloat { tab: tid, bounds: [0.1, 0.1, 0.5, 0.5], cwd: None, command: long() });
    let Reply::Pane(float) = reply(&rx, id) else { panic!() };
    let id = a.request(Request::CloseTab { tab: tid });
    assert_eq!(reply(&rx, id), Reply::Ok);
    wait_for(&rx, "panes gone", |m| match m {
        ServerMsg::Model(model) => (!model.panes.iter().any(|p| p.id == float)).then_some(()),
        _ => None,
    });
    h.shutdown();
}

#[test]
fn protocol_4_clients_get_the_model_without_floats() {
    let h = server();
    let (a, rx) = connect(&h);
    let id = a.request(Request::CreateSession { name: None, cwd: None, command: None });
    let Reply::Session(sid, tid, tiled) = reply(&rx, id) else { panic!() };
    let id = a.request(Request::NewFloat { tab: tid, bounds: [0.1, 0.1, 0.5, 0.5], cwd: None, command: None });
    let Reply::Pane(_) = reply(&rx, id) else { panic!() };

    // An older app says hello with protocol 4 and reads the old model.
    let stream = TcpStream::connect(h.address()).unwrap();
    let mut w = BufWriter::new(stream.try_clone().unwrap());
    let mut r = BufReader::new(stream);
    write_frame(&mut w, &ClientMsg::Hello { protocol: 4, token: "t".into(), client_name: "old".into() }).unwrap();
    let Some(ServerMsg::Welcome { .. }) = read_frame::<_, ServerMsg>(&mut r).unwrap() else { panic!("not welcomed") };
    let bytes = read_frame_bytes(&mut r).unwrap().unwrap();
    // Decoded as protocol 6 it fails; as 4 it reads, the float left out and
    // focus on the tiled pane.
    assert!(postcard::from_bytes::<ServerMsg>(&bytes).is_err());
    let ServerMsg::Model(m) = legacy::decode(&bytes, 4).unwrap() else { panic!() };
    let tab = &m.session(sid).unwrap().tabs[0];
    assert_eq!(tab.layout, Layout::Pane(tiled));
    assert_eq!(tab.focused, tiled);
    assert!(tab.floats.is_empty());

    // A new app finds an older server and speaks 4 to it (here: a server
    // that took 4 is enough to show the client's decode path works).
    let (tx, rx2) = channel();
    let c = Connection::connect(h.address(), "t", "new", move |ev| {
        if let ClientEvent::Message(m) = ev {
            let _ = tx.send(m);
        }
    })
    .unwrap();
    assert_eq!(c.protocol, PROTOCOL_VERSION);
    wait_for(&rx2, "model with floats", |m| match m {
        ServerMsg::Model(model) => model.session(sid).filter(|s| s.tabs[0].floats.len() == 1).map(|_| ()),
        _ => None,
    });
    h.shutdown();
}

/// Waits for a model that `f` accepts.
fn model_where(rx: &Receiver<ServerMsg>, what: &str, f: impl Fn(&Model) -> bool) -> Model {
    wait_for(rx, what, |m| match m {
        ServerMsg::Model(model) if f(model) => Some(model.clone()),
        _ => None,
    })
}

#[test]
fn hidden_panes_keep_running_and_dock_back() {
    let h = server();
    let (a, rx) = connect(&h);
    let id = a.request(Request::CreateSession { name: None, cwd: None, command: None });
    let Reply::Session(sid, tid, first) = reply(&rx, id) else { panic!() };

    // Rex's session.new_block: a pane in no tab.
    let id = a.request(Request::NewHiddenPane { session: sid, cwd: None, command: None });
    let Reply::Pane(editor) = reply(&rx, id) else { panic!() };
    let m = model_where(&rx, "the hidden pane", |m| m.session(sid).is_some_and(|s| s.hidden == [editor]));
    assert!(!m.session(sid).unwrap().tabs[0].holds(editor));
    assert!(m.pane(editor).is_some());

    // The tab's only tiled pane cannot hide.
    let id = a.request(Request::HidePane { pane: first });
    assert!(matches!(reply(&rx, id), Reply::Error(_)));

    // It docks beside the first pane, which then hides (rextree's swap).
    let id = a.request(Request::DockPane { pane: editor, target: first, direction: SplitDirection::Right });
    assert_eq!(reply(&rx, id), Reply::Ok);
    let id = a.request(Request::HidePane { pane: first });
    assert_eq!(reply(&rx, id), Reply::Ok);
    let m = model_where(&rx, "the first pane hidden", |m| m.session(sid).is_some_and(|s| s.hidden == [first]));
    let tab = m.tab(tid).unwrap().1;
    assert_eq!(tab.layout, Layout::Pane(editor));
    assert_eq!(tab.focused, editor);
    // It keeps running.
    assert!(m.pane(first).is_some_and(|p| p.exited.is_none()));

    // And comes back; hiding twice is no error.
    let id = a.request(Request::DockPane { pane: first, target: editor, direction: SplitDirection::Right });
    assert_eq!(reply(&rx, id), Reply::Ok);
    let id = a.request(Request::HidePane { pane: editor });
    assert_eq!(reply(&rx, id), Reply::Ok);
    let id = a.request(Request::HidePane { pane: editor });
    assert_eq!(reply(&rx, id), Reply::Ok);
    let m = model_where(&rx, "the editor hidden", |m| m.session(sid).is_some_and(|s| s.hidden == [editor]));
    assert_eq!(m.tab(tid).unwrap().1.layout, Layout::Pane(first));
    assert_eq!(m.tab(tid).unwrap().1.focused, first);

    // Closing a hidden pane stops it; closing the session stops its hidden ones.
    let id = a.request(Request::ClosePane { pane: editor });
    assert_eq!(reply(&rx, id), Reply::Ok);
    model_where(&rx, "the hidden pane closed", |m| m.pane(editor).is_none() && m.session(sid).is_some_and(|s| s.hidden.is_empty()));
    let id = a.request(Request::NewHiddenPane { session: sid, cwd: None, command: None });
    let Reply::Pane(other) = reply(&rx, id) else { panic!() };
    let id = a.request(Request::CloseSession { session: sid });
    assert_eq!(reply(&rx, id), Reply::Ok);
    model_where(&rx, "the session's hidden pane closed", |m| m.session(sid).is_none() && m.pane(other).is_none());
    h.shutdown();
}

#[test]
fn a_tab_moves_to_another_session_with_its_programs() {
    let h = server();
    let (a, rx) = connect(&h);
    let id = a.request(Request::CreateSession { name: None, cwd: None, command: None });
    let Reply::Session(from, t1, p1) = reply(&rx, id) else { panic!() };
    let id = a.request(Request::NewTab { session: from, cwd: None, after: None, command: None });
    let Reply::Tab(t2, p2) = reply(&rx, id) else { panic!() };
    let id = a.request(Request::NewFloat { tab: t2, bounds: [0.1, 0.1, 0.5, 0.5], cwd: None, command: None });
    let Reply::Pane(float) = reply(&rx, id) else { panic!() };
    let id = a.request(Request::CreateSession { name: None, cwd: None, command: None });
    let Reply::Session(to, t3, _) = reply(&rx, id) else { panic!() };
    let order = |m: &Model, s: SessionId| m.session(s).map(|s| s.tabs.iter().map(|t| t.id).collect::<Vec<_>>());
    let runs = |m: &Model, p: PaneId| m.pane(p).is_some_and(|p| p.exited.is_none());

    // The active tab, before the other session's only one: both sessions
    // keep a valid active tab.
    let id = a.request(Request::SelectTab { tab: t2 });
    assert_eq!(reply(&rx, id), Reply::Ok);
    let id = a.request(Request::MoveTabToSession { tab: t2, session: to, index: Some(0) });
    let m = model_where(&rx, "the tab moved", |m| order(m, to) == Some(vec![t2, t3]));
    assert_eq!(reply(&rx, id), Reply::Ok);
    assert_eq!(order(&m, from), Some(vec![t1]));
    assert_eq!(m.session(from).unwrap().active_tab, t1);
    assert_eq!(m.session(to).unwrap().active_tab, t3);
    assert!(runs(&m, p2) && runs(&m, float));

    // Neither its own session nor one that is gone.
    let id = a.request(Request::MoveTabToSession { tab: t2, session: to, index: None });
    assert!(matches!(reply(&rx, id), Reply::Error(_)));
    let id = a.request(Request::MoveTabToSession { tab: t2, session: 9999, index: None });
    assert!(matches!(reply(&rx, id), Reply::Error(_)));

    // The last tab leaves its session without tabs, its hidden pane running.
    let id = a.request(Request::NewHiddenPane { session: from, cwd: None, command: None });
    let Reply::Pane(hidden) = reply(&rx, id) else { panic!() };
    a.request(Request::MoveTabToSession { tab: t1, session: to, index: None });
    let m = model_where(&rx, "the emptied session", |m| order(m, from) == Some(vec![]));
    assert_eq!(order(&m, to), Some(vec![t2, t3, t1]));
    assert_eq!(m.session(from).unwrap().hidden, [hidden]);
    assert!(runs(&m, p1) && runs(&m, hidden));

    // Closed without tabs, it stops its hidden pane all the same.
    let id = a.request(Request::CreateSession { name: None, cwd: None, command: None });
    let Reply::Session(bare, t, p) = reply(&rx, id) else { panic!() };
    let id = a.request(Request::NewHiddenPane { session: bare, cwd: None, command: None });
    let Reply::Pane(kept) = reply(&rx, id) else { panic!() };
    a.request(Request::MoveTabToSession { tab: t, session: to, index: None });
    a.request(Request::CloseSession { session: bare });
    let m = model_where(&rx, "the session without tabs closed", |m| m.session(bare).is_none());
    assert!(m.pane(kept).is_none() && runs(&m, p));
    a.request(Request::CloseTab { tab: t });

    // A tab moved back into it is the one it shows; a new one opens there too.
    a.request(Request::MoveTabToSession { tab: t1, session: from, index: None });
    let m = model_where(&rx, "the tab moved back", |m| order(m, from) == Some(vec![t1]));
    assert_eq!(m.session(from).unwrap().active_tab, t1);
    a.request(Request::MoveTabToSession { tab: t1, session: to, index: None });
    let id = a.request(Request::NewTab { session: from, cwd: None, after: None, command: None });
    let Reply::Tab(t4, _) = reply(&rx, id) else { panic!() };
    let id = a.request(Request::CloseTab { tab: t4 });
    assert_eq!(reply(&rx, id), Reply::Ok);
    model_where(&rx, "closing its last tab closed it", |m| m.session(from).is_none() && m.pane(hidden).is_none());
    h.shutdown();
}

#[test]
fn protocol_5_clients_get_the_model_without_hidden_panes() {
    let h = server();
    let (a, rx) = connect(&h);
    let id = a.request(Request::CreateSession { name: None, cwd: None, command: None });
    let Reply::Session(sid, tid, _) = reply(&rx, id) else { panic!() };
    let id = a.request(Request::NewFloat { tab: tid, bounds: [0.1, 0.1, 0.5, 0.5], cwd: None, command: None });
    let Reply::Pane(float) = reply(&rx, id) else { panic!() };
    let id = a.request(Request::NewHiddenPane { session: sid, cwd: None, command: None });
    let Reply::Pane(_) = reply(&rx, id) else { panic!() };

    // An app of protocol 5 (floats, no hidden panes) still reads it.
    let stream = TcpStream::connect(h.address()).unwrap();
    let mut w = BufWriter::new(stream.try_clone().unwrap());
    let mut r = BufReader::new(stream);
    write_frame(&mut w, &ClientMsg::Hello { protocol: 5, token: "t".into(), client_name: "old".into() }).unwrap();
    let Some(ServerMsg::Welcome { .. }) = read_frame::<_, ServerMsg>(&mut r).unwrap() else { panic!("not welcomed") };
    let bytes = read_frame_bytes(&mut r).unwrap().unwrap();
    let ServerMsg::Model(m) = legacy::decode(&bytes, 5).unwrap() else { panic!() };
    let s = m.session(sid).unwrap();
    assert_eq!(s.tabs[0].floats.len(), 1);
    assert_eq!(s.tabs[0].floats[0].pane, float);
    assert!(s.hidden.is_empty());

    h.shutdown();
}

#[test]
fn a_new_app_speaks_5_to_a_server_of_protocol_5() {
    // A server of protocol 5: refuses 6, then welcomes 5 with its model.
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap().to_string();
    let old = thread::spawn(move || {
        let mut tried = Vec::new();
        for stream in listener.incoming().take(7) {
            let stream = stream.unwrap();
            let mut r = BufReader::new(stream.try_clone().unwrap());
            let mut w = BufWriter::new(stream);
            let Some(ClientMsg::Hello { protocol, .. }) = read_frame::<_, ClientMsg>(&mut r).unwrap() else { panic!() };
            tried.push(protocol);
            if protocol != 5 {
                write_frame(&mut w, &ServerMsg::Rejected { reason: format!("Protocol {protocol} is not supported; the server speaks 5.") }).unwrap();
                continue;
            }
            write_frame(&mut w, &ServerMsg::Welcome { client: 1, info: ServerInfo::default() }).unwrap();
            let tab = TabInfo::new(2, 3);
            let model = Model {
                version: 1,
                sessions: vec![SessionInfo { id: 1, name: "s".into(), auto_name: false, tabs: vec![tab], active_tab: 2, created_at: 0, last_active_at: 0, hidden: Vec::new() }],
                panes: Vec::new(),
            };
            w.write_all(&legacy::model_frame(&model, 5).unwrap()).unwrap();
            w.flush().unwrap();
            thread::sleep(Duration::from_millis(500));
        }
        tried
    });
    let (tx, rx) = channel();
    let c = Connection::connect(&address, "t", "new", move |ev| {
        if let ClientEvent::Message(m) = ev {
            let _ = tx.send(m);
        }
    })
    .unwrap();
    assert_eq!(c.protocol, 5);
    let m = wait_for(&rx, "the old server's model", |m| match m {
        ServerMsg::Model(model) => Some(model.clone()),
        _ => None,
    });
    assert_eq!(m.session(1).unwrap().tabs[0].layout, Layout::Pane(3));
    assert!(m.session(1).unwrap().hidden.is_empty());
    assert_eq!(old.join().unwrap(), vec![PROTOCOL_VERSION, 10, 9, 8, 7, 6, 5]);
}

#[cfg(unix)]
#[test]
fn size_queries_answer_the_owners_cell_size() {
    let h = server();
    let (a, rx) = connect(&h);
    // The answer goes to the program's input, which the terminal echoes.
    let script = r"sleep 1; printf '\033[16t'; sleep 30";
    let cmd = vec!["/bin/sh".to_owned(), "-c".to_owned(), script.to_owned()];
    let id = a.request(Request::CreateSession { name: None, cwd: None, command: Some(cmd) });
    let Reply::Session(_, _, pane) = reply(&rx, id) else { panic!() };
    a.send(ClientMsg::ResizeWithCell { pane, cols: 100, rows: 30, cell_width: 7, cell_height: 15 });
    a.send(ClientMsg::Attach { pane });
    let mut emu = Emulator::new(100, 30, 100);
    wait_for(&rx, "the size answer", |m| {
        match m {
            ServerMsg::Snapshot { pane: p, data, .. } if *p == pane => emu = Emulator::from_snapshot(data, 100).unwrap(),
            ServerMsg::Output { pane: p, data } if *p == pane => emu.feed(data),
            _ => {}
        }
        emu.text().contains("6;15;7t").then_some(())
    });
    h.shutdown();
}

#[cfg(unix)]
#[test]
fn an_owner_without_a_cell_size_gets_the_default() {
    let h = server();
    let (a, rx) = connect(&h);
    let (b, _rx_b) = connect(&h);
    let script = r"sleep 2; printf '\033[16t'; sleep 30";
    let cmd = vec!["/bin/sh".to_owned(), "-c".to_owned(), script.to_owned()];
    let id = a.request(Request::CreateSession { name: None, cwd: None, command: Some(cmd) });
    let Reply::Session(_, _, pane) = reply(&rx, id) else { panic!() };
    a.send(ClientMsg::ResizeWithCell { pane, cols: 100, rows: 30, cell_width: 14, cell_height: 30 });
    // b speaks as a protocol 6 app: a size without a cell, then it types.
    b.send(ClientMsg::Resize { pane, cols: 90, rows: 25 });
    b.send(ClientMsg::Input { pane, data: vec![] });
    a.send(ClientMsg::Attach { pane });
    let mut emu = Emulator::new(100, 30, 100);
    let text = wait_for(&rx, "the size answer", |m| {
        match m {
            ServerMsg::Snapshot { pane: p, data, .. } if *p == pane => emu = Emulator::from_snapshot(data, 100).unwrap(),
            ServerMsg::Output { pane: p, data } if *p == pane => emu.feed(data),
            _ => {}
        }
        let t = emu.text();
        t.find("^[[6;").is_some_and(|i| t[i..].contains('t')).then_some(t)
    });
    assert!(text.contains("6;16;8t"), "{text}");
    h.shutdown();
}

#[cfg(target_os = "macos")]
#[test]
fn utf8_locale_falls_back_to_en_us() {
    assert_eq!(utf8_locale(Some(("fr", "FR"))), "fr_FR.UTF-8");
    assert_eq!(utf8_locale(Some(("zh", "CN"))), "zh_CN.UTF-8");
    assert_eq!(utf8_locale(Some(("en", "FR"))), "en_US.UTF-8");
    assert_eq!(utf8_locale(None), "en_US.UTF-8");
}

#[cfg(target_os = "macos")]
#[test]
fn system_locale_reads_language_and_region() {
    let (lang, region) = system_locale().unwrap();
    assert!(lang.len() >= 2 && region.len() >= 2, "{lang}_{region}");
}

#[cfg(target_os = "macos")]
#[test]
fn launch_name_keeps_a_symlink_name() {
    let dir = std::env::temp_dir().join(format!("nex-launch-name-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let link = dir.join("claude");
    let _ = std::fs::remove_file(&link);
    std::os::unix::fs::symlink("/bin/sleep", &link).unwrap();
    let mut child = std::process::Command::new(&link).arg("30").spawn().unwrap();
    let name = launch_name(child.id() as libc::c_int);
    let _ = child.kill();
    let _ = child.wait();
    let _ = std::fs::remove_dir_all(&dir);
    assert_eq!(name.as_deref(), Some("claude"));
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[test]
fn a_symlink_cwd_is_stable_from_the_first_pane_model() {
    let dir = tempfile::tempdir().unwrap();
    let physical = dir.path().canonicalize().unwrap();
    let link = dir.path().join("alias");
    std::os::unix::fs::symlink(&physical, &link).unwrap();
    let h = server();
    let (a, rx) = connect(&h);
    let id = a.request(Request::CreateSession {
        name: None,
        cwd: Some(link.to_str().unwrap().into()),
        command: Some(vec!["/bin/cat".into()]),
    });
    // The server publishes the model before the create reply.
    let first = model_where(&rx, "initial local pane", |m| !m.panes.is_empty());
    let Reply::Session(_, _, pane) = reply(&rx, id) else { panic!() };
    let initial = first.pane(pane).unwrap();
    assert_eq!(Path::new(&initial.cwd), physical);
    {
        let mut state = h.state.lock();
        state.refresh_foreground_programs();
        let current = &state.panes[&pane];
        assert_eq!(current.info.context.generation, initial.context.generation);
        assert!(current.check_target().is_ok());
    }
    h.shutdown();
}

/// Windows deletes no folder a program works in: closing a pane must end
/// all of them, not only its shell.
#[cfg(windows)]
#[test]
fn a_closed_pane_leaves_its_folder_free() {
    let dir = std::env::temp_dir().join(format!("nex-closed-pane-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let h = server();
    let (a, rx) = connect(&h);
    let cwd = Some(dir.to_string_lossy().into_owned());
    // A shell that runs a program, which runs another.
    let cmd = ["cmd.exe", "/K", "cmd.exe /C ping -n 120 127.0.0.1"].map(str::to_owned).to_vec();
    let id = a.request(Request::CreateSession { name: None, cwd, command: Some(cmd) });
    let Reply::Session(_, _, pane) = reply(&rx, id) else { panic!() };
    a.send(ClientMsg::Attach { pane });
    wait_for(&rx, "the program's output", |m| match m {
        ServerMsg::Snapshot { .. } | ServerMsg::Output { .. } => Some(()),
        _ => None,
    });
    std::thread::sleep(Duration::from_secs(1));
    assert!(std::fs::remove_dir(&dir).is_err(), "nothing ran in the folder");
    let id = a.request(Request::ClosePane { pane });
    assert_eq!(reply(&rx, id), Reply::Ok);
    let deadline = Instant::now() + Duration::from_secs(10);
    while let Err(e) = std::fs::remove_dir(&dir) {
        assert!(Instant::now() < deadline, "{e}");
        std::thread::sleep(Duration::from_millis(100));
    }
    h.shutdown();
}

#[test]
fn protocol_8_keeps_hidden_panes_but_cannot_authorize_execution() {
    let h = server();
    let (c, rx) = connect(&h);
    let Reply::Session(sid, _, pane) = reply(&rx, c.request(Request::CreateSession {
        name: None, cwd: None, command: None,
    })) else { panic!() };
    let Reply::Pane(hidden) = reply(&rx, c.request(Request::NewHiddenPane {
        session: sid, cwd: None, command: None,
    })) else { panic!() };
    let mut m = h.state.lock().model();
    m.panes[0].context.location = PaneLocation::Ssh { host: "one".into(), session: "uuid".into() };
    m.panes[0].cwd = "/remote/private".into();
    for protocol in 4..=8 {
        let buf = legacy::model_frame(&m, protocol).unwrap();
        assert!(!buf.windows(7).any(|b| b == b"private"));
        let ServerMsg::Model(old) = legacy::decode(&buf[4..], protocol).unwrap() else { panic!() };
        assert_eq!(old.panes.len(), 2);
        assert_eq!(old.pane(pane).unwrap().context, PaneContext::unknown());
        assert_eq!(old.pane(pane).unwrap().cwd, "");
        assert_eq!(old.pane(hidden).unwrap().cwd, m.pane(hidden).unwrap().cwd);
        assert_eq!(old.session(sid).unwrap().hidden.contains(&hidden), protocol >= 6);
    }
    h.shutdown();
}

#[test]
fn protocol_9_retains_context_but_never_infers_input_or_title_provenance() {
    let h = server();
    let (c, rx) = connect(&h);
    let create = |name| reply(&rx, c.request(Request::CreateSession { name, cwd: None, command: None }));
    let Reply::Session(auto, _, pane) = create(None) else { panic!() };
    let Reply::Session(manual, _, _) = create(Some("lunar-basin".into())) else { panic!() };
    let mut current = h.state.lock().model();
    let name = current.session(auto).unwrap().name.clone();
    assert!(current.session(auto).unwrap().auto_name);
    assert!(!current.session(manual).unwrap().auto_name);
    // Renaming to the exact same two-word name still establishes user intent.
    assert_eq!(reply(&rx, c.request(Request::RenameSession { session: auto, name })), Reply::Ok);
    assert!(!h.state.lock().model().session(auto).unwrap().auto_name);
    current.panes[0].context.location = PaneLocation::Ssh { host: "alias".into(), session: "uuid".into() };
    current.panes[0].cwd = "/remote/private".into();
    current.panes[0].password_input = Some(true);
    current.panes[0].program_status = Some(ProgramStatusTitle { app: "codex".into(), title: "report".into() });
    let frame = legacy::model_frame(&current, 9).unwrap();
    let ServerMsg::Model(old) = legacy::decode(&frame[4..], 9).unwrap() else { panic!() };
    assert_eq!(old.sessions.len(), 2);
    assert_eq!(old.panes.len(), 2);
    assert!(!old.session(auto).unwrap().auto_name);
    assert_eq!(old.session(manual).unwrap().name, "lunar-basin");
    let p = old.pane(pane).unwrap();
    assert_eq!(p.context, current.panes[0].context);
    assert_eq!(p.cwd, "/remote/private");
    assert_eq!(p.program_status, None);
    assert_eq!((p.password_input, p.foreground_pid), (None, None));
    h.shutdown();
}

#[cfg(unix)]
#[test]
fn unknown_ssh_is_not_a_local_command_or_inherited_split_target() {
    let temp = tempfile::tempdir().unwrap();
    let ssh = temp.path().join("ssh");
    std::os::unix::fs::symlink("/bin/cat", &ssh).unwrap();
    let h = server();
    let (c, rx) = connect(&h);
    let Reply::Session(sid, _, pane) = reply(&rx, c.request(Request::CreateSession {
        name: None, cwd: None, command: Some(vec![ssh.display().to_string()]),
    })) else { panic!() };
    let p = h.state.lock().model().pane(pane).unwrap().clone();
    assert_eq!(p.context.location, PaneLocation::Unknown);
    let probe = Request::ListDir { pane: 0, path: Some(temp.path().display().to_string()) };
    assert!(matches!(reply(&rx, c.request(probe)), Reply::Dir(_)));
    for request in [
        Request::ListDir { pane, path: Some("/tmp".into()) },
        Request::ExecPane { pane, generation: p.context.generation.clone(), argv: vec!["pwd".into()], timeout_ms: 1000 },
        Request::Split { pane, direction: SplitDirection::Right, share: None, cwd: Some("/tmp".into()) },
        Request::NewSshTab { session: sid, after: None, host: "-V".into() },
    ] {
        assert!(matches!(reply(&rx, c.request(request)), Reply::Error(_)));
    }
    assert_eq!(h.state.lock().model().panes.len(), 1);
    let Reply::Pane(other) = reply(&rx, c.request(Request::SplitLocal {
        pane, direction: SplitDirection::Down, share: None,
    })) else { panic!() };
    assert!(h.state.lock().model().pane(other).unwrap().context.is_local());
    h.shutdown();
}

#[cfg(unix)]
#[test]
fn pane_commands_are_bounded_and_cancelled_on_close_without_stalling_input() {
    let h = server();
    let (c, rx) = connect(&h);
    let Reply::Session(_, _, pane) = reply(&rx, c.request(Request::CreateSession {
        name: None, cwd: None, command: Some(vec!["/bin/cat".into()]),
    })) else { panic!() };
    let context = h.state.lock().model().pane(pane).unwrap().context.clone();
    let exec = |script: &str, timeout_ms| Request::ExecPane {
        pane, generation: context.generation.clone(), timeout_ms,
        argv: vec!["/bin/sh".into(), "-c".into(), script.to_owned()],
    };
    let r = reply(&rx, c.request(exec(r"printf '\000a'; printf err >&2; exit 9", 2000)));
    assert_eq!(r, Reply::Executed { code: 9, stdout: vec![0, 97], stderr: b"err".to_vec() });
    for (script, timeout, cause) in [
        ("sleep 10", 25, "timed out"),
        ("yes", 5000, "exceeded"),
        ("exit 0", 0, "Invalid"),
        ("exit 0", 30001, "Invalid"),
        ("bad\0arg", 100, "Invalid"),
    ] {
        let r = reply(&rx, c.request(exec(script, timeout)));
        assert!(matches!(&r, Reply::Error(e) if e.contains(cause)), "{r:?}");
    }
    let id = c.request(exec("sleep 10", 15000));
    c.send(ClientMsg::Ping { nonce: 41 });
    wait_for(&rx, "server remained responsive", |m| matches!(m, ServerMsg::Pong { nonce: 41 }).then_some(()));
    let close = c.request(Request::ClosePane { pane });
    assert_eq!(reply(&rx, close), Reply::Ok);
    assert!(matches!(reply(&rx, id), Reply::Error(e) if e.contains("closed")));
    h.shutdown();
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn shell_cd_without_osc_rotates_target_and_ignores_spoofed_paths() {
    let h = server();
    let (c, rx) = connect(&h);
    let dir = tempfile::tempdir().unwrap();
    let dir = dir.path().canonicalize().unwrap();
    let Reply::Session(_, _, pane) = reply(&rx, c.request(Request::CreateSession {
        name: None, cwd: Some(dir.display().to_string()), command: Some(vec!["/bin/sh".into()]),
    })) else { panic!() };
    let before = h.state.lock().model().pane(pane).unwrap().clone();
    c.send(ClientMsg::Input { pane, data: b"cd /; printf '\\033]7;file://evil/tmp\\007\\033]3008;start=fake;type=remote;targethost=evil\\007'\r".to_vec() });
    let model = model_where(&rx, "kernel cwd", |m| m.pane(pane).is_some_and(|p| p.cwd == "/"));
    let after = model.pane(pane).unwrap();
    assert!(after.context.is_local());
    assert_ne!(after.context.generation, before.context.generation);
    let id = c.request(Request::ExecPane {
        pane, generation: before.context.generation, argv: vec!["pwd".into()], timeout_ms: 1000,
    });
    assert!(matches!(reply(&rx, id), Reply::Error(_)));
    h.shutdown();
}

#[test]
fn launcher_env_sanitization_strips_no_color_and_foreign_agent_overrides() {
    use std::collections::HashMap;
    use std::ffi::OsString;

    let mut env: HashMap<&str, &str> = HashMap::from([
        ("NO_COLOR", "1"),
        ("CLICOLOR", "0"),
        ("FORCE_COLOR", "0"),
        ("REX_APP", "/Applications/Rex.app"),
        ("STARSHIP_SHELL", "zsh"),
        ("CODEX_CI", "1"),
        ("CODEX_HOME", "/tmp/codex-home"),
        ("CLAUDE_CONFIG_DIR", "/tmp/claude-cfg"),
        ("PAGER", "cat"),
        ("GIT_PAGER", "cat"),
        ("GIT_EDITOR", "false"),
        ("LC_ALL", "C.UTF-8"),
        ("LANG", "zh_CN.UTF-8"),
    ]);
    let stripped = stripped_launcher_env_keys(|k| env.get(k).map(OsString::from));
    for key in [
        "NO_COLOR",
        "CLICOLOR",
        "FORCE_COLOR",
        "REX_APP",
        "STARSHIP_SHELL",
        "CODEX_CI",
        "PAGER",
        "GIT_PAGER",
        "GIT_EDITOR",
    ] {
        assert!(stripped.contains(&key), "expected {key} to be stripped: {stripped:?}");
    }
    #[cfg(target_os = "macos")]
    assert!(stripped.contains(&"LC_ALL"), "expected macOS C.UTF-8 LC_ALL to be stripped");
    for keep in ["CODEX_HOME", "CLAUDE_CONFIG_DIR", "LANG"] {
        assert!(!stripped.contains(&keep), "must preserve {keep}");
    }

    // Outside an agent subshell, user-configured PAGER/CLICOLOR=1 stay intact,
    // while NO_COLOR is still stripped for interactive terminal panes.
    env.remove("CODEX_CI");
    env.insert("CLICOLOR", "1");
    env.insert("FORCE_COLOR", "1");
    let non_agent = stripped_launcher_env_keys(|k| env.get(k).map(OsString::from));
    assert!(non_agent.contains(&"NO_COLOR"));
    for keep in ["CLICOLOR", "FORCE_COLOR", "PAGER", "GIT_PAGER", "GIT_EDITOR", "LC_ALL"] {
        assert!(!non_agent.contains(&keep), "must preserve {keep} outside agent subshell");
    }
}

#[cfg(unix)]
#[test]
fn spawned_pty_sets_truecolor_env_and_never_inherits_no_color() {
    let h = server();
    let (c, rx) = connect(&h);
    let Reply::Session(_, _, pane) = reply(&rx, c.request(Request::CreateSession {
        name: None,
        cwd: None,
        command: Some(vec![
            "/bin/sh".into(),
            "-c".into(),
            "printf 'TERM=%s COLORTERM=%s TP=%s NC=%s\\n' \"$TERM\" \"$COLORTERM\" \"$TERM_PROGRAM\" \"${NO_COLOR-UNSET}\"; sleep 5".into(),
        ]),
    })) else { panic!() };
    c.send(ClientMsg::Attach { pane });
    let mut emu = Emulator::new(80, 24, 100);
    let text = wait_for(&rx, "pty env output", |m| {
        match m {
            ServerMsg::Snapshot { pane: p, data, .. } if *p == pane => {
                emu = Emulator::from_snapshot(data, 100).unwrap();
            }
            ServerMsg::Output { pane: p, data } if *p == pane => emu.feed(data),
            _ => {}
        }
        let t = emu.text();
        t.contains("NC=").then_some(t)
    });
    assert!(text.contains("TERM=xterm-256color"), "unexpected output: {text:?}");
    assert!(text.contains("COLORTERM=truecolor"), "unexpected output: {text:?}");
    assert!(text.contains("TP=OMG"), "unexpected output: {text:?}");
    assert!(text.contains("NC=UNSET"), "NO_COLOR leaked into PTY: {text:?}");
    h.shutdown();
}

#[cfg(unix)]
mod quick_input;
