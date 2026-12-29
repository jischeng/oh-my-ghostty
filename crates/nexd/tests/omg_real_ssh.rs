//! Run via scripts/test-omg-ssh.py. The only SSH host in this test is its
//! private, key-pinned loopback sshd. No system config or live PTY is touched.
#![cfg(unix)]
mod ssh_support;
use nex_core::{
    client::Connection,
    proto::{
        ClientMsg, ConnectionState, PaneEvent, PaneId, PaneInfo, PaneLocation, Reply, Request,
        ServerMsg, SplitDirection,
    },
    server::{self, ServerConfig},
};
use ssh_support::*;
use std::{
    env, fs,
    path::Path,
    sync::mpsc::Receiver,
    time::{Duration, Instant},
};

fn input(c: &Connection, pane: PaneId, line: &str) {
    c.send(ClientMsg::Input {
        pane,
        data: format!("{line}\r").into_bytes(),
    });
}

fn observe(rx: &Receiver<ServerMsg>, id: PaneId, state: ConnectionState, cwd: &str) -> PaneInfo {
    receive(rx, |msg| match msg {
        ServerMsg::Model(m) => {
            let p = m.pane(id)?;
            eprintln!("pane {id}: {:?} {:?}", p.context.state, p.cwd);
            (p.context.state == state && p.cwd == cwd).then(|| p.clone())
        }
        ServerMsg::Event {
            pane,
            event: PaneEvent::Exited { code },
        } if pane == id => panic!("viewer exited ({code}) while waiting for {state:?}"),
        _ => None,
    })
}

/// Read markers through the same pinned exec interface. The two machines
/// may have the same paths but never require a shared filesystem.
fn marker(server: &Server, p: &PaneInfo, path: &Path) -> String {
    let (c, rx) = client(server);
    let deadline = Instant::now() + Duration::from_secs(6);
    loop {
        let result = request(&c, &rx, exec(p, &["/bin/cat", path.to_str().unwrap()]));
        if let Reply::Executed {
            code: 0, stdout, ..
        } = result
            && !stdout.is_empty()
        {
            return String::from_utf8(stdout).unwrap().trim().to_owned();
        }
        assert!(Instant::now() < deadline, "waiting for {}", path.display());
        std::thread::sleep(Duration::from_millis(35));
    }
}

fn exec(p: &PaneInfo, args: &[&str]) -> Request {
    Request::ExecPane {
        pane: p.id,
        generation: p.context.generation.clone(),
        argv: args.iter().map(|s| s.to_string()).collect(),
        timeout_ms: 5000,
    }
}

fn output(c: &Connection, rx: &Receiver<ServerMsg>, p: &PaneInfo, args: &[&str]) -> String {
    let answer = request(c, rx, exec(p, args));
    let Reply::Executed {
        code: 0,
        stdout,
        stderr,
    } = answer
    else {
        panic!("command failed: {answer:?}")
    };
    assert!(stderr.is_empty(), "{stderr:?}");
    String::from_utf8(stdout).unwrap().trim_end().into()
}

fn split(pane: PaneId) -> Request {
    Request::Split {
        pane,
        direction: SplitDirection::Right,
        share: None,
        cwd: None,
    }
}

#[test]
#[ignore = "run scripts/test-omg-ssh.py BUNDLE"]
fn real_ssh_split_exec_and_recover() {
    let home = env::var("OMG_TEST_HOME").unwrap();
    let root = Path::new(&home);
    let work = root.join("project 'with spaces");
    fs::create_dir(&work).unwrap();
    let dir = work.to_str().unwrap();
    let server = Server(
        server::start(ServerConfig {
            initial_session: false,
            publish_endpoint: false,
            shell: Some(vec!["/bin/cat".into()]),
            ..Default::default()
        })
        .unwrap(),
    );
    let (c, rx) = client(&server);
    let (monitor, events) = client(&server);
    let Reply::Session(session, _, local) = request(
        &c,
        &rx,
        Request::CreateSession {
            name: None,
            cwd: Some(dir.into()),
            command: None,
        },
    ) else {
        panic!()
    };
    let local_info = observe(&events, local, ConnectionState::Ready, dir);
    assert_eq!(local_info.context.location, PaneLocation::Local);
    let Reply::Tab(tab, remote) = request(
        &c,
        &rx,
        Request::NewSshTab {
            session,
            after: None,
            host: "nex-test".into(),
        },
    ) else {
        panic!()
    };
    monitor.send(ClientMsg::Attach { pane: remote });
    let first = observe(&events, remote, ConnectionState::Ready, &home);
    let PaneLocation::Ssh {
        host,
        session: uuid,
    } = &first.context.location
    else {
        panic!()
    };
    assert_eq!(host, "nex-test");
    input(
        &c,
        remote,
        r#"stty -echo; mkdir -p "$HOME/project 'with spaces"; cd "$HOME/project 'with spaces"; echo $$ > "$HOME/before""#,
    );
    let ready = observe(&events, remote, ConnectionState::Ready, dir);
    assert_ne!(first.context.generation, ready.context.generation);
    assert!(matches!(
        request(&c, &rx, exec(&first, &["pwd"])),
        Reply::Error(_)
    ));
    let original = marker(&server, &ready, &root.join("before"));
    assert_eq!(output(&c, &rx, &ready, &["pwd"]), dir);
    let env = &["/usr/bin/printenv", "NEX_TEST_SIDE"];
    assert_eq!(output(&c, &rx, &ready, env), "remote");
    assert_eq!(output(&c, &rx, &local_info, env), "local");
    let literal = "a'$(echo bad); *\n$HOME";
    assert_eq!(
        output(&c, &rx, &ready, &["/usr/bin/printf", "%s", literal]),
        literal
    );
    // Exercise the byte-oriented API expected by Git. The macOS fixture
    // has Git, while minimal Linux images only need the runtime and sshd.
    let check_git = std::env::var("OMG_TEST_GIT").as_deref() == Ok("1");
    let git_status = [
        "git",
        "--no-optional-locks",
        "status",
        "--porcelain=v1",
        "-z",
    ];
    let expected = "?? 中文 file 'x'.rs\0";
    if check_git {
        output(
            &c,
            &rx,
            &ready,
            &["git", "init", "--quiet", "--template=", "."],
        );
        output(&c, &rx, &ready, &["touch", "中文 file 'x'.rs"]);
        assert_eq!(output(&c, &rx, &ready, &git_status), expected);
    }
    // A forged OSC cannot redirect the inspector or an inherited split.
    input(
        &c,
        remote,
        r#"printf '\033]7;file://fake/tmp\007\033]3008;start=fake;type=remote;targethost=evil;cwd=/tmp\007'; echo ok > "$HOME/osc""#,
    );
    assert_eq!(marker(&server, &ready, &root.join("osc")), "ok");
    let Reply::Pane(other) = request(&c, &rx, split(remote)) else {
        panic!("remote split refused")
    };
    let second = observe(&events, other, ConnectionState::Ready, dir);
    let PaneLocation::Ssh {
        host: host2,
        session: uuid2,
    } = &second.context.location
    else {
        panic!()
    };
    assert_eq!(host2, host);
    assert_ne!(uuid2, uuid);
    assert_eq!(output(&c, &rx, &second, env), "remote");
    input(&c, other, r#"echo $$ > "$HOME/sibling""#);
    let sibling = marker(&server, &second, &root.join("sibling"));
    assert_ne!(original, sibling);
    let slow = c.request(exec(
        &ready,
        &[
            "/bin/sh",
            "-c",
            "echo running > \"$HOME/started\"; sleep 4; echo late",
        ],
    ));
    assert_eq!(marker(&server, &ready, &root.join("started")), "running");
    fs::write(root.join("cut"), "").unwrap();
    observe(&events, remote, ConnectionState::Reconnecting, "");
    input(&c, remote, r#"echo replayed > "$HOME/leak""#);
    let late = receive(&rx, |m| match m {
        ServerMsg::Reply { id, reply } if id == slow => Some(reply),
        _ => None,
    });
    assert!(matches!(late, Reply::Error(_)), "stale response {late:?}");
    assert!(matches!(
        request(&c, &rx, exec(&ready, &["pwd"])),
        Reply::Error(_)
    ));
    assert!(matches!(request(&c, &rx, split(remote)), Reply::Error(_)));
    assert!(matches!(
        request(
            &c,
            &rx,
            Request::ListDir {
                pane: remote,
                path: Some(dir.into())
            }
        ),
        Reply::Error(_)
    ));
    let Reply::Pane(mixed) = request(
        &c,
        &rx,
        Request::SplitLocal {
            pane: remote,
            direction: SplitDirection::Down,
            share: None,
        },
    ) else {
        panic!("local split refused while offline")
    };
    let local_split = receive(&events, |m| match m {
        ServerMsg::Model(m) if m.tab(tab)?.1.layout.contains(mixed) => m.pane(mixed).cloned(),
        _ => None,
    });
    assert_eq!(local_split.context.location, PaneLocation::Local);
    assert_ne!(local_split.cwd, dir);
    c.send(ClientMsg::Attach { pane: mixed });
    input(&c, mixed, "LOCAL_STILL_ALIVE");
    watch(&rx, mixed, "LOCAL_STILL_ALIVE");
    assert_eq!(output(&c, &rx, &local_info, env), "local");
    fs::write(root.join("resume"), "").unwrap();
    let restored = observe(&events, remote, ConnectionState::Ready, dir);
    assert_eq!(ready.context.location, restored.context.location);
    assert_ne!(ready.context.generation, restored.context.generation);
    assert!(matches!(
        request(&c, &rx, exec(&ready, &["pwd"])),
        Reply::Error(_)
    ));
    assert_eq!(output(&c, &rx, &restored, env), "remote");
    input(&c, remote, r#"echo $$ > "$HOME/after""#);
    assert_eq!(marker(&server, &restored, &root.join("after")), original);
    assert_eq!(
        output(
            &c,
            &rx,
            &restored,
            &["/bin/sh", "-c", "test ! -e \"$HOME/leak\" && echo clean"]
        ),
        "clean"
    );
    let (_extra, updated) = client(&server);
    let reattached = observe(&updated, other, ConnectionState::Ready, dir);
    assert_eq!(reattached.context.location, second.context.location);
    input(&c, other, r#"echo $$ > "$HOME/sibling-after""#);
    assert_eq!(
        marker(&server, &reattached, &root.join("sibling-after")),
        sibling
    );
    eprintln!(
        "Both remote shells survived the TCP cut ({original}, {sibling}); no offline input replay"
    );
    // A second outage while the test host's *public* key pin is
    // unavailable. StrictHostKeyChecking stays enabled throughout.
    let pin = root.join("fixture_known_hosts");
    let saved = root.join("fixture_known_hosts.saved");
    fs::rename(&pin, &saved).unwrap();
    fs::remove_file(root.join("resume")).unwrap();
    observe(&events, remote, ConnectionState::Reconnecting, "");
    observe(&updated, other, ConnectionState::Reconnecting, "");
    fs::write(root.join("resume"), "").unwrap();
    let paused = observe(&events, remote, ConnectionState::Attention, "");
    let sibling_paused = observe(&updated, other, ConnectionState::Attention, "");
    assert!(matches!(
        request(&c, &rx, exec(&restored, &["pwd"])),
        Reply::Error(_)
    ));
    assert!(matches!(
        request(
            &c,
            &rx,
            Request::RetrySsh {
                pane: remote,
                generation: restored.context.generation.clone()
            }
        ),
        Reply::Error(_)
    ));
    fs::rename(&saved, &pin).unwrap();
    for p in [paused, sibling_paused] {
        assert_eq!(
            request(
                &c,
                &rx,
                Request::RetrySsh {
                    pane: p.id,
                    generation: p.context.generation
                }
            ),
            Reply::Ok
        );
    }
    let resumed = observe(&events, remote, ConnectionState::Ready, dir);
    let resumed_other = observe(&updated, other, ConnectionState::Ready, dir);
    assert_eq!(resumed.context.location, ready.context.location);
    assert_eq!(resumed_other.context.location, second.context.location);
    if check_git {
        for p in [&resumed, &resumed_other] {
            assert_eq!(output(&c, &rx, p, &git_status), expected);
        }
        eprintln!("Git porcelain output matched byte-for-byte on both reattached SSH panes");
    }
    input(&c, remote, r#"echo $$ > "$HOME/verified""#);
    assert_eq!(marker(&server, &resumed, &root.join("verified")), original);
    eprintln!("Host verification failed closed; explicit retry resumed the original remote PTY");
    for pane in [other, remote] {
        input(&c, pane, "exit 7");
        let code = receive(&rx, |m| match m {
            ServerMsg::Event {
                pane: id,
                event: PaneEvent::Exited { code },
            } if id == pane => Some(code),
            _ => None,
        });
        assert_eq!(code, 7);
    }
}
