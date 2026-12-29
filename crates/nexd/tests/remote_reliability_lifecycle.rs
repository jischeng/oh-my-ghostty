//! Empirical remote runtime lifecycle tests against the isolated `omg-ssh-target`.
//!
//! Covers:
//! - Real SSH/`omgd` connection and multiple independent remote tabs/sessions
//! - Remote split inheriting host & cwd (including spaces and single quotes)
//! - Mixed local + remote panes in the same tab and session
//! - Tab/pane switch, close, and multi-client reattach
//! - Client disconnect & reconnect to still-running `nexd`
//! - Actual recovery capability after `nexd` restart (what survives on remote `omgd`
//!   vs what `nexd` loses/restores)
//! - Explicit close cleanup behavior (local viewer + temp dir vs remote `omgd` session)
#![cfg(unix)]

#[path = "remote_reliability_support.rs"]
#[allow(dead_code)]
mod support;

use nex_core::proto::{
    ClientMsg, ConnectionState, PaneEvent, PaneLocation, Reply, Request, ServerMsg, SplitDirection,
};
use std::{
    collections::HashSet,
    thread,
    time::{Duration, Instant},
};
use support::*;

#[test]
fn lifecycle_multi_remote_tabs_independent_sessions() {
    require_ssh_target();
    let proxy = FaultProxy::start(MODE_PASS);
    let ssh = SshFixture::new("omg-life-multi", proxy.port());
    let cleanup = RemoteCleanup::new();
    let tag = unique_suffix();
    let dir_a = format!("/tmp/omg-rel-a-{tag}");
    let dir_b = format!("/tmp/omg-rel-b-{tag}");
    cleanup.track_remote_dir(dir_a.clone());
    cleanup.track_remote_dir(dir_b.clone());

    let server = start_test_server(Some(ssh.config.clone()));
    let (client, rx) = connect_client(&server);
    let (_mon, events) = connect_client(&server);

    let Reply::Session(session, _local_tab, local_pane) = request_reply(
        &client,
        &rx,
        Request::CreateSession {
            name: Some("multi-remote".into()),
            cwd: None,
            command: None,
        },
    ) else {
        panic!("CreateSession failed");
    };
    let local_info = wait_pane_state(&events, local_pane, ConnectionState::Ready, Duration::from_secs(10));
    assert_eq!(local_info.context.location, PaneLocation::Local);

    // Open 3 independent remote tabs in the same session.
    let mut tabs = Vec::new();
    let mut panes = Vec::new();
    let mut uuids = HashSet::new();
    let mut ready_infos = Vec::new();
    for i in 0..3 {
        let Reply::Tab(tid, pid) = request_reply(
            &client,
            &rx,
            Request::NewSshTab {
                session,
                after: None,
                host: "omg-life-multi".into(),
            },
        ) else {
            panic!("NewSshTab #{i} failed");
        };
        client.send(ClientMsg::Attach { pane: pid });
        let info = wait_pane_state(&events, pid, ConnectionState::Ready, Duration::from_secs(20));
        let uuid = cleanup.track_pane(&info);
        assert!(
            uuids.insert(uuid.clone()),
            "remote tab #{i} reused UUID {uuid}"
        );
        assert!(
            matches!(&info.context.location, PaneLocation::Ssh { host, .. } if host == "omg-life-multi")
        );
        tabs.push(tid);
        panes.push(pid);
        ready_infos.push(info);
    }

    // Move tab 0 to dir_a, tab 1 to dir_b, keep tab 2 in $HOME; verify complete isolation.
    send_line(&client, panes[0], &format!("mkdir -p '{dir_a}' && cd '{dir_a}' && echo $$ > '{dir_a}/pid'"));
    send_line(&client, panes[1], &format!("mkdir -p '{dir_b}' && cd '{dir_b}' && echo $$ > '{dir_b}/pid'"));
    send_line(&client, panes[2], &format!("mkdir -p '{dir_a}' && echo $$ > '{dir_a}/pid2'"));

    let p0 = wait_pane_ready_cwd(&events, panes[0], &dir_a, Duration::from_secs(15));
    let p1 = wait_pane_ready_cwd(&events, panes[1], &dir_b, Duration::from_secs(15));
    let p2 = ready_infos[2].clone();

    assert_eq!(exec_stdout(&client, &rx, &p0, &["pwd"]), dir_a);
    assert_eq!(exec_stdout(&client, &rx, &p1, &["pwd"]), dir_b);
    assert_eq!(exec_stdout(&client, &rx, &p2, &["pwd"]), "/home/omgtest");

    let pid0 = wait_marker_file(&client, &rx, &p0, &format!("{dir_a}/pid"), Duration::from_secs(10));
    let pid1 = wait_marker_file(&client, &rx, &p1, &format!("{dir_b}/pid"), Duration::from_secs(10));
    let pid2 = wait_marker_file(&client, &rx, &p0, &format!("{dir_a}/pid2"), Duration::from_secs(10));
    let pids: HashSet<&str> = [pid0.as_str(), pid1.as_str(), pid2.as_str()].into_iter().collect();
    assert_eq!(pids.len(), 3, "expected 3 distinct remote shell PIDs, got {pid0}, {pid1}, {pid2}");

    // Switch between tabs and verify focus/active tab updates cleanly without dropping remote state.
    for &tid in &[tabs[0], tabs[2], tabs[1]] {
        assert_eq!(request_reply(&client, &rx, Request::SelectTab { tab: tid }), Reply::Ok);
        wait_model_where(&events, Duration::from_secs(5), "SelectTab", |m| {
            m.session(session).is_some_and(|s| s.active_tab == tid)
        });
    }

    // Close tab 1 cleanly via exit; verify tabs 0 and 2 remain Ready and unaffected.
    send_line(&client, panes[1], "exit 0");
    receive_timeout(&events, Duration::from_secs(10), "tab 1 exit", |m| match m {
        ServerMsg::Event {
            pane,
            event: PaneEvent::Exited { code: 0 },
        } if pane == panes[1] => Some(()),
        _ => None,
    });
    assert_eq!(exec_stdout(&client, &rx, &p0, &["pwd"]), dir_a);
    assert_eq!(exec_stdout(&client, &rx, &p2, &["pwd"]), "/home/omgtest");

    // Clean exit remaining remote tabs.
    for &p in &[panes[0], panes[2]] {
        send_line(&client, p, "exit 0");
        receive_timeout(&events, Duration::from_secs(10), "pane exit", |m| match m {
            ServerMsg::Event {
                pane,
                event: PaneEvent::Exited { code: 0 },
            } if pane == p => Some(()),
            _ => None,
        });
    }
}

#[test]
fn lifecycle_remote_split_inherits_host_cwd_and_mixed_local_panes() {
    require_ssh_target();
    let proxy = FaultProxy::start(MODE_PASS);
    let ssh = SshFixture::new("omg-life-split", proxy.port());
    let cleanup = RemoteCleanup::new();
    let tag = unique_suffix();
    let parent_dir = format!("/tmp/omg-rel-split-{tag}");
    let quoted_dir = format!("{parent_dir}/work 'with spaces");
    cleanup.track_remote_dir(parent_dir.clone());

    let server = start_test_server(Some(ssh.config.clone()));
    let (client, rx) = connect_client(&server);
    let (_mon, events) = connect_client(&server);

    let Reply::Session(session, _, _) = request_reply(
        &client,
        &rx,
        Request::CreateSession {
            name: Some("split-mix".into()),
            cwd: None,
            command: None,
        },
    ) else {
        panic!();
    };
    let Reply::Tab(tab, remote_a) = request_reply(
        &client,
        &rx,
        Request::NewSshTab {
            session,
            after: None,
            host: "omg-life-split".into(),
        },
    ) else {
        panic!();
    };
    client.send(ClientMsg::Attach { pane: remote_a });
    let info_a = wait_pane_state(&events, remote_a, ConnectionState::Ready, Duration::from_secs(20));
    let uuid_a = cleanup.track_pane(&info_a);

    // Move remote_a into a directory containing spaces and a single quote.
    send_line(
        &client,
        remote_a,
        &format!(r#"mkdir -p "{quoted_dir}" && cd "{quoted_dir}" && echo $$ > "{parent_dir}/pid_a""#),
    );
    let ready_a = wait_pane_ready_cwd(&events, remote_a, &quoted_dir, Duration::from_secs(15));
    let pid_a = wait_marker_file(&client, &rx, &ready_a, &format!("{parent_dir}/pid_a"), Duration::from_secs(10));

    // Inherited split: must inherit host AND exact quoted_dir, with a distinct UUID & PID.
    let Reply::Pane(remote_b) = request_reply(&client, &rx, split_req(remote_a, SplitDirection::Right)) else {
        panic!("inherited remote split failed");
    };
    client.send(ClientMsg::Attach { pane: remote_b });
    let ready_b = wait_pane_ready_cwd(&events, remote_b, &quoted_dir, Duration::from_secs(20));
    let uuid_b = cleanup.track_pane(&ready_b);
    assert_ne!(uuid_a, uuid_b, "split must allocate a distinct remote session UUID");
    assert!(
        matches!(&ready_b.context.location, PaneLocation::Ssh { host, .. } if host == "omg-life-split")
    );
    send_line(&client, remote_b, &format!(r#"echo $$ > "{parent_dir}/pid_b""#));
    let pid_b = wait_marker_file(&client, &rx, &ready_b, &format!("{parent_dir}/pid_b"), Duration::from_secs(10));
    assert_ne!(pid_a, pid_b, "split must spawn a distinct remote shell PID");
    assert_eq!(exec_stdout(&client, &rx, &ready_b, &["pwd"]), quoted_dir);

    // Mixed local pane in the SAME tab via SplitLocal: must be Local and NOT inherit remote cwd.
    let Reply::Pane(local_pane) = request_reply(
        &client,
        &rx,
        Request::SplitLocal {
            pane: remote_b,
            direction: SplitDirection::Down,
            share: None,
        },
    ) else {
        panic!("SplitLocal failed");
    };
    let local_info = wait_pane_state(&events, local_pane, ConnectionState::Ready, Duration::from_secs(10));
    assert_eq!(local_info.context.location, PaneLocation::Local);
    assert_ne!(local_info.cwd, quoted_dir, "SplitLocal must never inherit remote cwd");
    assert_ne!(exec_stdout(&client, &rx, &local_info, &["hostname"]), "omg-ssh-target");
    assert_eq!(exec_stdout(&client, &rx, &ready_a, &["hostname"]), "omg-ssh-target");

    // Verify all 3 panes live in the same tab layout.
    let model = wait_model_where(&events, Duration::from_secs(5), "3 panes in tab", |m| {
        m.tab(tab).is_some_and(|(_, t)| t.layout.panes().len() == 3)
    });
    let (_, tab_info) = model.tab(tab).unwrap();
    assert!(tab_info.layout.contains(remote_a));
    assert!(tab_info.layout.contains(remote_b));
    assert!(tab_info.layout.contains(local_pane));

    // Ordinary NewTab while focused on a remote pane must stay Local.
    let Reply::Tab(_, plain_tab_pane) = request_reply(
        &client,
        &rx,
        Request::NewTab {
            session,
            cwd: None,
            after: None,
            command: None,
        },
    ) else {
        panic!();
    };
    let plain_info = wait_pane_state(&events, plain_tab_pane, ConnectionState::Ready, Duration::from_secs(10));
    assert_eq!(plain_info.context.location, PaneLocation::Local);

    // Close local pane in mixed tab -> both remote panes stay healthy.
    assert_eq!(request_reply(&client, &rx, Request::ClosePane { pane: local_pane }), Reply::Ok);
    assert_eq!(exec_stdout(&client, &rx, &ready_a, &["pwd"]), quoted_dir);
    assert_eq!(exec_stdout(&client, &rx, &ready_b, &["pwd"]), quoted_dir);

    for p in [remote_a, remote_b] {
        send_line(&client, p, "exit 0");
        receive_timeout(&events, Duration::from_secs(10), "remote exit", |m| match m {
            ServerMsg::Event {
                pane,
                event: PaneEvent::Exited { code: 0 },
            } if pane == p => Some(()),
            _ => None,
        });
    }
}

#[test]
fn lifecycle_client_disconnect_and_reconnect_to_running_nexd() {
    require_ssh_target();
    let proxy = FaultProxy::start(MODE_PASS);
    let ssh = SshFixture::new("omg-life-reattach", proxy.port());
    let cleanup = RemoteCleanup::new();
    let tag = unique_suffix();
    let work_dir = format!("/tmp/omg-rel-reattach-{tag}");
    cleanup.track_remote_dir(work_dir.clone());

    let daemon_dir = tempfile::tempdir_in("/tmp").unwrap();
    let daemon = ChildDaemon::spawn(
        daemon_dir.path().join("nex"),
        daemon_dir.path().join("xdg"),
        &ssh.config,
    );
    let (addr, token, daemon_pid) = daemon.endpoint();

    // Client A connects, creates SSH pane, sets state + scrollback, then disconnects.
    let (pane_id, original_uuid, original_pid, original_gen) = {
        let (client_a, rx_a) = connect_addr(&addr, &token);
        let (_mon_a, events_a) = connect_addr(&addr, &token);
        let Reply::Session(session, _, _) = request_reply(
            &client_a,
            &rx_a,
            Request::CreateSession {
                name: Some("reattach-test".into()),
                cwd: None,
                command: None,
            },
        ) else {
            panic!();
        };
        let Reply::Tab(_, pane) = request_reply(
            &client_a,
            &rx_a,
            Request::NewSshTab {
                session,
                after: None,
                host: "omg-life-reattach".into(),
            },
        ) else {
            panic!();
        };
        client_a.send(ClientMsg::Attach { pane });
        let info = wait_pane_state(&events_a, pane, ConnectionState::Ready, Duration::from_secs(20));
        let uuid = cleanup.track_pane(&info);
        send_line(
            &client_a,
            pane,
            &format!(
                "mkdir -p '{work_dir}' && cd '{work_dir}' && OMG_REATTACH_TAG=alive_{tag} && echo $$ > '{work_dir}/pid' && echo SCROLLBACK_KEEP_{tag}"
            ),
        );
        let ready = wait_pane_ready_cwd(&events_a, pane, &work_dir, Duration::from_secs(15));
        let pid = wait_marker_file(&client_a, &rx_a, &ready, &format!("{work_dir}/pid"), Duration::from_secs(10));
        let snap_before = fetch_snapshot_text(&addr, &token, pane);
        assert!(
            snap_before.contains(&format!("SCROLLBACK_KEEP_{tag}")),
            "marker not yet in snapshot before disconnect: {snap_before:?}"
        );
        (pane, uuid, pid, ready.context.generation)
        // client_a, _mon_a drop here -> TCP clients disconnect from nexd!
    };

    thread::sleep(Duration::from_millis(600));
    assert!(local_pid_alive(daemon_pid), "nexd must keep running after client disconnect");

    // Client B connects fresh to the SAME running nexd and reattaches.
    let (client_b, rx_b) = connect_addr(&addr, &token);
    let model = wait_model_where(&rx_b, Duration::from_secs(10), "initial model on reconnect", |m| {
        m.pane(pane_id).is_some()
    });
    let reattached = model.pane(pane_id).unwrap().clone();
    assert_eq!(reattached.context.state, ConnectionState::Ready);
    assert_eq!(reattached.cwd, work_dir);
    assert_eq!(reattached.context.generation, original_gen);
    assert_eq!(
        reattached.context.location,
        PaneLocation::Ssh {
            host: "omg-life-reattach".into(),
            session: original_uuid.clone(),
        }
    );

    client_b.send(ClientMsg::Attach { pane: pane_id });
    let snap = fetch_snapshot_text(&addr, &token, pane_id);
    assert!(
        snap.contains(&format!("SCROLLBACK_KEEP_{tag}")),
        "reattached client snapshot lost scrollback marker; got: {snap:?}"
    );

    // Interactive shell PID and in-memory shell variable must still be alive.
    send_line(
        &client_b,
        pane_id,
        &format!("printf 'PID=%s TAG=%s\\n' \"$$\" \"$OMG_REATTACH_TAG\" > '{work_dir}/after'"),
    );
    let after = wait_marker_file(&client_b, &rx_b, &reattached, &format!("{work_dir}/after"), Duration::from_secs(10));
    assert_eq!(after, format!("PID={original_pid} TAG=alive_{tag}"));

    send_line(&client_b, pane_id, "exit 0");
    receive_timeout(&rx_b, Duration::from_secs(10), "exit after reattach", |m| match m {
        ServerMsg::Event {
            pane,
            event: PaneEvent::Exited { code: 0 },
        } if pane == pane_id => Some(()),
        _ => None,
    });
    daemon.stop_gracefully();
}

#[test]
fn lifecycle_nexd_restart_recovers_screen_shell_and_directory() {
    require_ssh_target();
    let proxy = FaultProxy::start(MODE_PASS);
    let ssh = SshFixture::new("omg-life-restart", proxy.port());
    let cleanup = RemoteCleanup::new();
    let tag = unique_suffix();
    let work_dir = format!("/tmp/omg-rel-restart-{tag}");
    cleanup.track_remote_dir(work_dir.clone());

    let daemon_dir = tempfile::tempdir_in("/tmp").unwrap();
    let nex_home = daemon_dir.path().join("nex");
    let xdg_cfg = daemon_dir.path().join("xdg");

    let daemon1 = ChildDaemon::spawn(nex_home.clone(), xdg_cfg.clone(), &ssh.config);
    let (addr1, token1, pid1) = daemon1.endpoint();
    let (client1, rx1) = connect_addr(&addr1, &token1);

    let Reply::Session(session, _, _) = request_reply(
        &client1,
        &rx1,
        Request::CreateSession {
            name: Some("restart-audit".into()),
            cwd: None,
            command: None,
        },
    ) else {
        panic!();
    };
    let Reply::Tab(_, pane) = request_reply(
        &client1,
        &rx1,
        Request::NewSshTab {
            session,
            after: None,
            host: "omg-life-restart".into(),
        },
    ) else {
        panic!();
    };
    client1.send(ClientMsg::Attach { pane });
    let info = wait_pane_state(&rx1, pane, ConnectionState::Ready, Duration::from_secs(20));
    let uuid = cleanup.track_pane(&info);
    let local_viewer_pid = info.pid.expect("local viewer pid");
    send_line(&client1, pane, &format!("mkdir -p '{work_dir}' && cd '{work_dir}' && export RESTART_GUARD=original && echo $$ > '{work_dir}/pid' && printf 'SCREEN-%s\\n' $$"));
    let ready = wait_pane_ready_cwd(&rx1, pane, &work_dir, Duration::from_secs(15));
    let remote_pid: u32 = wait_marker_file(&client1, &rx1, &ready, &format!("{work_dir}/pid"), Duration::from_secs(10))
        .parse()
        .unwrap();

    let marker = format!("SCREEN-{remote_pid}");
    let (observer, screen_rx) = connect_addr(&addr1, &token1);
    observer.send(ClientMsg::Attach { pane });
    watch_pane_text(&screen_rx, pane, &marker, Duration::from_secs(8));
    drop(observer);
    drop(client1);
    drop(rx1);
    daemon1.stop_gracefully();
    thread::sleep(Duration::from_millis(500));

    // Local nexd and viewer process should be gone.
    assert!(!local_pid_alive(pid1), "nexd #1 should have exited");
    assert!(
        !local_pid_alive(local_viewer_pid),
        "local omgd viewer PID {local_viewer_pid} leaked after nexd stop"
    );

    // Remote omgd session & shell MUST survive nexd stopping!
    let rec = remote_session_record(&uuid).expect("remote omgd session record after nexd stop");
    eprintln!("After nexd stop, remote omgd session record: {rec}");
    assert!(rec["ended"].is_null(), "remote session should remain alive on omgd: {rec}");
    assert_eq!(rec["pid"].as_u64(), Some(remote_pid as u64));
    assert_eq!(rec["cwd"].as_str(), Some(work_dir.as_str()));
    assert!(remote_pid_alive(remote_pid), "remote shell PID {remote_pid} should survive nexd stop");

    // Start nexd #2 with the exact same NEX_HOME / OMG_SSH_CONFIG / OMG_RUNTIME_DIR.
    let daemon2 = ChildDaemon::spawn(nex_home, xdg_cfg, &ssh.config);
    let (addr2, token2, pid2) = daemon2.endpoint();
    assert_ne!(pid1, pid2);
    let (client2, rx2) = connect_addr(&addr2, &token2);
    let model2 = wait_model_where(&rx2, Duration::from_secs(20), "restored shell", |m| {
        m.pane(pane).is_some_and(|p| p.context.state == ConnectionState::Ready && p.cwd == work_dir)
    });
    assert_eq!(model2.panes.len(), 1, "do not replay local shell creation");
    let restored = model2.pane(pane).unwrap();
    assert_eq!(restored.context.location, ready.context.location);
    assert_ne!(restored.context.generation, ready.context.generation);
    assert!(matches!(request_reply(&client2, &rx2, exec_req(&ready, &["pwd"], 2000)), Reply::Error(_)));
    client2.send(ClientMsg::Attach { pane });
    watch_pane_text(&rx2, pane, &marker, Duration::from_secs(8));
    send_line(&client2, pane, "printf '%s:%s' $$ $RESTART_GUARD > proof");
    let proof = wait_marker_file(&client2, &rx2, restored, &format!("{work_dir}/proof"), Duration::from_secs(8));
    assert_eq!(proof, format!("{remote_pid}:original"));
    assert_eq!(exec_stdout(&client2, &rx2, restored, &["pwd"]), work_dir);
    assert!(matches!(request_reply(&client2, &rx2, Request::CloseSession { session }), Reply::Ok));
    drop(client2);
    daemon2.stop_gracefully();
}

#[test]
fn lifecycle_close_pane_local_cleanup_and_remote_session_characterization() {
    // Characterizes what happens locally AND remotely on Request::ClosePane for an SSH pane.
    require_ssh_target();
    let proxy = FaultProxy::start(MODE_PASS);
    let ssh = SshFixture::new("omg-life-close", proxy.port());
    let cleanup = RemoteCleanup::new();
    let tag = unique_suffix();
    let work_dir = format!("/tmp/omg-rel-close-{tag}");
    cleanup.track_remote_dir(work_dir.clone());

    let server = start_test_server(Some(ssh.config.clone()));
    let (client, rx) = connect_client(&server);
    let (_mon, events) = connect_client(&server);

    let Reply::Session(session, _, _local) = request_reply(
        &client,
        &rx,
        Request::CreateSession {
            name: Some("close-audit".into()),
            cwd: None,
            command: None,
        },
    ) else {
        panic!();
    };
    let Reply::Tab(_, pane) = request_reply(
        &client,
        &rx,
        Request::NewSshTab {
            session,
            after: None,
            host: "omg-life-close".into(),
        },
    ) else {
        panic!();
    };
    client.send(ClientMsg::Attach { pane });
    let info = wait_pane_state(&events, pane, ConnectionState::Ready, Duration::from_secs(20));
    let uuid = cleanup.track_pane(&info);
    let local_viewer_pid = info.pid.expect("local viewer pid");
    send_line(&client, pane, &format!("mkdir -p '{work_dir}' && echo $$ > '{work_dir}/pid'"));
    let remote_pid: u32 = wait_marker_file(&client, &rx, &info, &format!("{work_dir}/pid"), Duration::from_secs(10))
        .parse()
        .unwrap();

    // Close the SSH pane explicitly via ClosePane (user clicks X / Cmd+W).
    assert_eq!(request_reply(&client, &rx, Request::ClosePane { pane }), Reply::Ok);
    wait_model_where(&events, Duration::from_secs(5), "pane removed", |m| m.pane(pane).is_none());

    // Local viewer process should terminate promptly.
    let deadline = Instant::now() + Duration::from_secs(5);
    while local_pid_alive(local_viewer_pid) && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(40));
    }
    assert!(
        !local_pid_alive(local_viewer_pid),
        "local viewer PID {local_viewer_pid} still alive after ClosePane"
    );

    // Inspect remote omgd session record after ClosePane.
    thread::sleep(Duration::from_millis(500));
    let rec = remote_session_record(&uuid).expect("remote omgd session record after ClosePane");
    eprintln!(
        "After ClosePane on SSH pane: remote UUID={uuid} ended={} pid={} alive={}",
        rec["ended"],
        rec["pid"],
        remote_pid_alive(remote_pid)
    );
    // Cleanup guard closes our UUID on Drop so omg-ssh-target stays completely clean.
}

#[test]
#[ignore = "Reproduces BUG-RR-01: ClosePane/CloseTab on an SSH pane kills local viewer without calling omgd close-local, orphaning unreachable remote PTY for 72h"]
fn repro_bug_close_pane_orphans_unreachable_remote_pty() {
    require_ssh_target();
    let proxy = FaultProxy::start(MODE_PASS);
    let ssh = SshFixture::new("omg-repro-close", proxy.port());
    let cleanup = RemoteCleanup::new();
    let tag = unique_suffix();
    let work_dir = format!("/tmp/omg-rel-repro-close-{tag}");
    cleanup.track_remote_dir(work_dir.clone());

    let server = start_test_server(Some(ssh.config.clone()));
    let (client, rx) = connect_client(&server);
    let (_mon, events) = connect_client(&server);

    let Reply::Session(session, _, _) = request_reply(
        &client,
        &rx,
        Request::CreateSession {
            name: Some("repro-close".into()),
            cwd: None,
            command: None,
        },
    ) else {
        panic!();
    };
    let Reply::Tab(_, pane) = request_reply(
        &client,
        &rx,
        Request::NewSshTab {
            session,
            after: None,
            host: "omg-repro-close".into(),
        },
    ) else {
        panic!();
    };
    client.send(ClientMsg::Attach { pane });
    let info = wait_pane_state(&events, pane, ConnectionState::Ready, Duration::from_secs(20));
    let uuid = cleanup.track_pane(&info);
    send_line(&client, pane, &format!("mkdir -p '{work_dir}' && echo $$ > '{work_dir}/pid'"));
    let remote_pid: u32 = wait_marker_file(&client, &rx, &info, &format!("{work_dir}/pid"), Duration::from_secs(10))
        .parse()
        .unwrap();

    assert_eq!(request_reply(&client, &rx, Request::ClosePane { pane }), Reply::Ok);
    wait_model_where(&events, Duration::from_secs(5), "pane removed", |m| m.pane(pane).is_none());
    thread::sleep(Duration::from_secs(1));

    let rec = remote_session_record(&uuid).expect("remote session record");
    assert!(
        !rec["ended"].is_null() && !remote_pid_alive(remote_pid),
        "BUG-RR-01 reproduced: explicit ClosePane discarded UUID {uuid} without closing remote PTY (remote pid={remote_pid} still alive, ended={}, detached_ttl_seconds={})",
        rec["ended"],
        rec["policy"]["detached_ttl_seconds"]
    );
}

#[test]
fn lifecycle_restart_reuses_existing_uuid() {
    require_ssh_target();
    let proxy = FaultProxy::start(MODE_PASS);
    let ssh = SshFixture::new("omg-repro-restart", proxy.port());
    let cleanup = RemoteCleanup::new();

    let daemon_dir = tempfile::tempdir_in("/tmp").unwrap();
    let nex_home = daemon_dir.path().join("nex");
    let xdg_cfg = daemon_dir.path().join("xdg");

    let daemon1 = ChildDaemon::spawn(nex_home.clone(), xdg_cfg.clone(), &ssh.config);
    let (addr1, token1, _) = daemon1.endpoint();
    let (client1, rx1) = connect_addr(&addr1, &token1);

    let Reply::Session(session, _, _) = request_reply(
        &client1,
        &rx1,
        Request::CreateSession {
            name: Some("repro-restart".into()),
            cwd: None,
            command: None,
        },
    ) else {
        panic!();
    };
    let Reply::Tab(_, pane) = request_reply(
        &client1,
        &rx1,
        Request::NewSshTab {
            session,
            after: None,
            host: "omg-repro-restart".into(),
        },
    ) else {
        panic!();
    };
    client1.send(ClientMsg::Attach { pane });
    let info = wait_pane_state(&rx1, pane, ConnectionState::Ready, Duration::from_secs(20));
    let uuid = cleanup.track_pane(&info);

    drop(client1);
    drop(rx1);
    daemon1.stop_gracefully();

    let rec = remote_session_record(&uuid).expect("remote session survived");
    assert!(rec["ended"].is_null());

    let daemon2 = ChildDaemon::spawn(nex_home, xdg_cfg, &ssh.config);
    let (addr2, token2, _) = daemon2.endpoint();
    let (_client2, rx2) = connect_addr(&addr2, &token2);
    let model2 = receive_timeout(&rx2, Duration::from_secs(5), "model after restart", |m| match m {
        ServerMsg::Model(m) => Some(m),
        _ => None,
    });
    let recovered = model2.panes.iter().any(|p| {
        matches!(&p.context.location, PaneLocation::Ssh { session: s, .. } if s == &uuid)
    });
    daemon2.stop_gracefully();
    assert!(
        recovered,
        "remote omgd session {uuid} survived but was not restored"
    );
}
