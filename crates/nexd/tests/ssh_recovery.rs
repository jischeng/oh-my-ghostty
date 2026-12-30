//! Recover actual managed PTYs through the public nexd endpoint. The proxy
//! and config are private to this test; never interrupt another test's SSH.
#![cfg(unix)]

#[path = "remote_reliability_support.rs"]
#[allow(dead_code)]
mod support;
use nex_core::proto::{ClientMsg, ConnectionState, Reply, Request, ServerMsg, SplitDirection};
use std::{
    fs,
    path::Path,
    thread,
    time::{Duration, Instant},
};
use support::*;
const WAIT: Duration = Duration::from_secs(20);

fn restart(home: &Path, config: &Path) -> ChildDaemon {
    let daemon = ChildDaemon::spawn(home.join("nex"), home.join("xdg"), config);
    // A crash can leave server.json from the previous process.
    let deadline = Instant::now() + WAIT;
    let endpoint = daemon.nex_home.join("server.json");
    loop {
        if let Ok(bytes) = fs::read(&endpoint)
            && let Ok(value) = serde_json::from_slice::<serde_json::Value>(&bytes)
            && value["pid"] == daemon.child.id()
        {
            return daemon;
        }
        assert!(Instant::now() < deadline, "stale nexd endpoint");
        thread::sleep(Duration::from_millis(25));
    }
}

#[cfg(target_os = "linux")]
fn viewer_dir(pid: u32) -> std::path::PathBuf {
    // Record only our own viewer's handoff directory for cleanup after SIGKILL.
    let env = fs::read(format!("/proc/{pid}/environ")).unwrap();
    let dir = env
        .split(|b| *b == 0)
        .find_map(|s| s.strip_prefix(b"OMG_SSH_HANDOFF_DIRECTORY="))
        .unwrap();
    let path = Path::new(std::str::from_utf8(dir).unwrap());
    assert_eq!(path.parent(), Some(Path::new("/tmp")));
    assert!(
        path.file_name()
            .unwrap()
            .as_encoded_bytes()
            .starts_with(b"omg-nex-")
    );
    path.to_owned()
}

#[test]
#[cfg_attr(not(feature = "cloud-ssh-tests"), ignore = "requires omg-dev isolated-ssh")]
#[cfg(target_os = "linux")]
fn recovers_after_kill_and_forgets_closed_panes_without_replaying_local_commands() {
    require_ssh_target();
    let home = tempfile::tempdir_in("/tmp").unwrap();
    let proxy = FaultProxy::start(MODE_PASS);
    let ssh = SshFixture::new("test-recovery", proxy.port());
    let cleanup = RemoteCleanup::new();
    let mut daemon = restart(home.path(), &ssh.config);
    let (addr, token, _) = daemon.endpoint();
    let (c, rx) = connect_addr(&addr, &token);
    let Reply::Session(session, _, _) = request_reply(
        &c,
        &rx,
        Request::CreateSession {
            name: Some("开发".into()),
            cwd: None,
            command: None,
        },
    ) else {
        panic!()
    };
    let Reply::Tab(tab, a) = request_reply(
        &c,
        &rx,
        Request::NewSshTab {
            session,
            after: None,
            host: "test-recovery".into(),
        },
    ) else {
        panic!()
    };
    c.send(ClientMsg::Attach { pane: a });
    let left = wait_pane_state(&rx, a, ConnectionState::Ready, WAIT);
    let ua = cleanup.track_pane(&left);
    let Reply::Pane(b) = request_reply(&c, &rx, split_req(a, SplitDirection::Right)) else {
        panic!()
    };
    c.send(ClientMsg::Attach { pane: b });
    let right = wait_pane_state(&rx, b, ConnectionState::Ready, WAIT);
    let ub = cleanup.track_pane(&right);
    assert_ne!(ua, ub);
    let pids = [&ua, &ub].map(|id| remote_session_record(id).unwrap()["pid"].as_u64().unwrap());
    assert_ne!(pids[0], pids[1]);
    assert_eq!(left.cwd, right.cwd);
    let dirs = [left.pid.unwrap(), right.pid.unwrap()].map(viewer_dir);
    for pane in [a, b] {
        send_line(
            &c,
            pane,
            &format!("export PREV_PANE=secret_marker_{pane}; printf 'ACK-%s\\n' $$"),
        );
        watch_pane_text(
            &rx,
            pane,
            &format!("ACK-{}", if pane == a { pids[0] } else { pids[1] }),
            WAIT,
        );
    }
    let Reply::Pane(local) = request_reply(
        &c,
        &rx,
        Request::SplitLocal {
            share: None,
            pane: a,
            direction: SplitDirection::Down,
        },
    ) else {
        panic!()
    };
    for req in [
        Request::RenamePane {
            pane: a,
            name: Some("左".into()),
        },
        Request::RenameTab {
            tab,
            name: Some("build".into()),
        },
        Request::MuteTab { tab, muted: true },
        Request::FocusPane { pane: b },
    ] {
        assert!(matches!(request_reply(&c, &rx, req), Reply::Ok));
    }
    // Closing the local split also establishes a disk barrier for earlier changes.
    assert!(matches!(
        request_reply(&c, &rx, Request::ClosePane { pane: local }),
        Reply::Ok
    ));
    let checkpoint = daemon.nex_home.join("recovery/ssh-workspace.json");
    let data = fs::read_to_string(&checkpoint).unwrap();
    assert!(data.contains(&ua) && data.contains(&ub));
    for omitted in [
        &token,
        "secret_marker_",
        "relay.sock",
        "active.json",
        &left.cwd,
    ] {
        assert!(!data.contains(omitted), "unexpected data in checkpoint");
    }
    daemon.child.kill().unwrap();
    daemon.child.wait().unwrap();
    drop(c);
    for (pid, path) in [left.pid.unwrap(), right.pid.unwrap()]
        .into_iter()
        .zip(dirs)
    {
        let deadline = Instant::now() + Duration::from_secs(4);
        while local_pid_alive(pid) && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(30));
        }
        // A zombie held by a container init has no file descriptors.
        if path.exists() {
            fs::remove_dir_all(path).unwrap();
        }
    }
    let mut daemon = restart(home.path(), &ssh.config);
    let (addr, token, _) = daemon.endpoint();
    let (c, rx) = connect_addr(&addr, &token);
    let m = wait_model_where(&rx, WAIT, "both original remote shells", |m| {
        m.panes.len() == 2
            && m.panes
                .iter()
                .all(|p| p.context.state == ConnectionState::Ready)
    });
    assert_eq!(m.sessions.len(), 1);
    let s = &m.sessions[0];
    assert_eq!(s.name, "开发");
    assert_eq!(s.active_tab, tab);
    assert_eq!(s.tabs.len(), 1);
    let t = &s.tabs[0];
    assert_eq!(t.name.as_deref(), Some("build"));
    assert!(t.muted);
    assert_eq!(t.focused, b);
    assert_eq!(t.panes(), [a, b]);
    assert_eq!(m.pane(a).unwrap().name.as_deref(), Some("左"));
    for (p, pid) in [(&right, pids[1]), (&left, pids[0])] {
        let id = p.id;
        let restored = m.pane(id).unwrap();
        assert_eq!(p.context.location, restored.context.location);
        assert_ne!(p.context.generation, restored.context.generation);
        c.send(ClientMsg::Attach { pane: id });
        send_line(&c, id, "printf 'AFTER-%s-%s\\n' $$ \"$PREV_PANE\"");
        watch_pane_text(&rx, id, &format!("AFTER-{pid}-secret_marker_{id}"), WAIT);
    }
    // No delay allowed after an acknowledged explicit close. Even with
    // the remote shell still alive, it must never reappear on restart.
    assert!(matches!(
        request_reply(&c, &rx, Request::ClosePane { pane: a }),
        Reply::Ok
    ));
    let saved = fs::read_to_string(checkpoint).unwrap();
    assert!(!saved.contains(&ua) && saved.contains(&ub));
    let dir = viewer_dir(m.pane(b).unwrap().pid.unwrap());
    daemon.child.kill().unwrap();
    daemon.child.wait().unwrap();
    drop(c);
    if dir.exists() {
        fs::remove_dir_all(dir).unwrap();
    }
    let third = restart(home.path(), &ssh.config);
    let (addr, token, _) = third.endpoint();
    let (c, rx) = connect_addr(&addr, &token);
    let m = wait_model_where(&rx, WAIT, "only original sibling", |m| {
        m.pane(b)
            .is_some_and(|p| p.context.state == ConnectionState::Ready)
    });
    assert_eq!(m.panes.len(), 1);
    assert_eq!(m.panes[0].context.location, right.context.location);
    assert!(matches!(
        request_reply(&c, &rx, Request::CloseTab { tab }),
        Reply::Ok
    ));
    drop(c);
    third.stop_gracefully();
    let last = restart(home.path(), &ssh.config);
    let (addr, token, _) = last.endpoint();
    let (_c, rx) = connect_addr(&addr, &token);
    assert!(
        wait_model_where(&rx, WAIT, "empty after last close", |_| true)
            .panes
            .is_empty()
    );
    last.stop_gracefully();
}

#[test]
#[cfg_attr(not(feature = "cloud-ssh-tests"), ignore = "requires omg-dev isolated-ssh")]
fn expired_uuid_cannot_create_a_replacement_on_enter() {
    require_ssh_target();
    let home = tempfile::tempdir_in("/tmp").unwrap();
    let proxy = FaultProxy::start(MODE_PASS);
    let ssh = SshFixture::new("test-expired", proxy.port());
    let cleanup = RemoteCleanup::new();
    let daemon = restart(home.path(), &ssh.config);
    let (addr, token, _) = daemon.endpoint();
    let (c, rx) = connect_addr(&addr, &token);
    let Reply::Session(session, _, _) = request_reply(
        &c,
        &rx,
        Request::CreateSession {
            name: None,
            cwd: None,
            command: None,
        },
    ) else {
        panic!()
    };
    let Reply::Tab(_, pane) = request_reply(
        &c,
        &rx,
        Request::NewSshTab {
            session,
            after: None,
            host: "test-expired".into(),
        },
    ) else {
        panic!()
    };
    c.send(ClientMsg::Attach { pane });
    let p = wait_pane_state(&rx, pane, ConnectionState::Ready, WAIT);
    let uuid = cleanup.track_pane(&p);
    drop(c);
    daemon.stop_gracefully();
    let rec = remote_session_record(&uuid).unwrap();
    assert!(rec["ended"].is_null());
    remote_kill_pid(rec["pid"].as_u64().unwrap() as u32);
    let deadline = Instant::now() + WAIT;
    while remote_session_record(&uuid).is_some_and(|r| r["ended"].is_null()) {
        assert!(Instant::now() < deadline);
        thread::sleep(Duration::from_millis(120));
    }
    let second = restart(home.path(), &ssh.config);
    let (addr, token, _) = second.endpoint();
    let (c, rx) = connect_addr(&addr, &token);
    c.send(ClientMsg::Attach { pane });
    c.send(ClientMsg::Input {
        pane,
        data: b"\r".to_vec(),
    });
    let gone = wait_pane_state(&rx, pane, ConnectionState::SessionGone, WAIT);
    c.send(ClientMsg::Input {
        pane,
        data: b"\r".to_vec(),
    });
    assert!(matches!(
        request_reply(&c, &rx, exec_req(&gone, &["pwd"], 1000)),
        Reply::Error(_)
    ));
    assert!(matches!(
        request_reply(&c, &rx, split_req(pane, SplitDirection::Down)),
        Reply::Error(_)
    ));
    thread::sleep(Duration::from_millis(650));
    assert!(remote_session_record(&uuid).is_none_or(|r| !r["ended"].is_null()));
    drop(c);
    second.stop_gracefully();
    let last = restart(home.path(), &ssh.config);
    let (addr, token, _) = last.endpoint();
    let (_c, rx) = connect_addr(&addr, &token);
    let m = receive_timeout(&rx, WAIT, "expired removal", |m| {
        if let ServerMsg::Model(m) = m {
            Some(m)
        } else {
            None
        }
    });
    assert!(m.panes.is_empty());
    last.stop_gracefully();
}

#[test]
#[cfg_attr(not(feature = "cloud-ssh-tests"), ignore = "requires omg-dev isolated-ssh")]
fn one_unreachable_host_at_boot_does_not_block_the_other_or_replay_input() {
    require_ssh_target();
    let home = tempfile::tempdir_in("/tmp").unwrap();
    let left = FaultProxy::start(MODE_PASS);
    let right = FaultProxy::start(MODE_PASS);
    let first = SshFixture::new("alpha-isolated", left.port());
    let second = SshFixture::new("beta-isolated", right.port());
    let combined =
        fs::read_to_string(&first.config).unwrap() + &fs::read_to_string(&second.config).unwrap();
    fs::write(&first.config, combined).unwrap();
    let cleanup = RemoteCleanup::new();
    let daemon = restart(home.path(), &first.config);
    let (addr, token, _) = daemon.endpoint();
    let (c, rx) = connect_addr(&addr, &token);
    let mut routes = Vec::new();
    for host in ["alpha-isolated", "beta-isolated"] {
        let Reply::Session(session, _, _) = request_reply(
            &c,
            &rx,
            Request::CreateSession {
                name: Some(host.into()),
                cwd: None,
                command: None,
            },
        ) else {
            panic!()
        };
        let Reply::Tab(_, pane) = request_reply(
            &c,
            &rx,
            Request::NewSshTab {
                session,
                after: None,
                host: host.into(),
            },
        ) else {
            panic!()
        };
        c.send(ClientMsg::Attach { pane });
        let p = wait_pane_state(&rx, pane, ConnectionState::Ready, WAIT);
        let uuid = cleanup.track_pane(&p);
        routes.push((p, uuid));
    }
    drop(c);
    daemon.stop_gracefully();
    left.blackhole_before_banner();
    let daemon = restart(home.path(), &first.config);
    let (addr, token, _) = daemon.endpoint();
    let (c, rx) = connect_addr(&addr, &token);
    let a = &routes[0].0;
    let b = &routes[1].0;
    let partial = wait_model_where(&rx, WAIT, "healthy host", |m| {
        m.pane(b.id)
            .is_some_and(|p| p.context.state == ConnectionState::Ready && !p.cwd.is_empty())
    });
    let blocked = partial.pane(a.id).unwrap();
    assert_ne!(blocked.context.state, ConnectionState::Ready);
    assert_eq!(blocked.context.location, a.context.location);
    assert_eq!(
        partial.pane(b.id).unwrap().context.location,
        b.context.location
    );
    assert_eq!(partial.sessions.len(), 2);
    assert_eq!(partial.panes.len(), 2);
    assert_eq!(blocked.cwd, "");
    c.send(ClientMsg::Input {
        pane: a.id,
        data: b"export WRONG_REPLAY=1\r".to_vec(),
    });
    assert!(matches!(
        request_reply(&c, &rx, exec_req(blocked, &["pwd"], 1000)),
        Reply::Error(_)
    ));
    assert!(matches!(
        request_reply(&c, &rx, split_req(a.id, SplitDirection::Down)),
        Reply::Error(_)
    ));
    assert_eq!(
        exec_stdout(&c, &rx, partial.pane(b.id).unwrap(), &["hostname"]),
        "omg-ssh-target"
    );
    // A shutdown during the restore must keep the unconfirmed attachment.
    drop(c);
    daemon.stop_gracefully();
    left.resume_pass();
    let daemon = restart(home.path(), &first.config);
    let (addr, token, _) = daemon.endpoint();
    let (c, rx) = connect_addr(&addr, &token);
    let all = wait_model_where(&rx, WAIT, "both hosts", |m| {
        m.panes.len() == 2
            && m.panes
                .iter()
                .all(|p| p.context.state == ConnectionState::Ready)
    });
    for (prior, uuid) in &routes {
        let current = all.pane(prior.id).unwrap();
        assert_eq!(prior.context.location, current.context.location);
        let pid = remote_session_record(uuid).unwrap()["pid"]
            .as_u64()
            .unwrap();
        c.send(ClientMsg::Attach { pane: prior.id });
        send_line(
            &c,
            prior.id,
            "test -z \"$WRONG_REPLAY\" && printf 'SAFELY-RESTORED-%s\\n' $$",
        );
        watch_pane_text(&rx, prior.id, &format!("SAFELY-RESTORED-{pid}"), WAIT);
    }
    drop(c);
    daemon.stop_gracefully();
}
