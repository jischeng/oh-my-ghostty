//! Empirical safety, isolation, generation, and Protocol 9 vs Protocol 10 tests.
//!
//! Covers:
//! - Input during disconnect must NOT misdeliver or replay after reconnect
//! - Closed target pane input / in-flight exec must NOT misdeliver to another pane
//! - Identical local & remote paths must NEVER be confused (terminal, split, exec, git, ListDir)
//! - Remote failure MUST NEVER fall back to local execution
//! - `generation`, `serverGeneration`/server identity, and SSH session transitions
//! - Late async responses do NOT corrupt state
//! - Protocol 10 (`nex/main`) & Protocol 9 legacy wire & behavior audit
#![cfg(unix)]

#[path = "remote_reliability_support.rs"]
#[allow(dead_code)]
mod support;

use nex_core::{
    client::{ClientEvent, Connection},
    proto::{
        self, ClientMsg, ConnectionState, InputResult, LEGACY_PROTOCOLS, Model, PROTOCOL_VERSION,
        PaneContext, PaneEvent, PaneInfo, PaneLocation, PaneSubmission, ProgramStatusTitle, Reply,
        Request, ServerInfo, ServerMsg, SessionInfo, SplitDirection, TabInfo, legacy,
        read_frame, write_frame,
    },
};
use std::{
    collections::HashSet,
    fs, io,
    io::{BufReader, BufWriter, Write},
    net::{TcpListener, TcpStream},
    path::PathBuf,
    process::Command,
    sync::mpsc::channel,
    thread,
    time::Duration,
};
use support::*;

#[test]
#[cfg_attr(not(feature = "cloud-ssh-tests"), ignore = "requires omg-dev isolated-ssh")]
fn safety_input_during_disconnect_never_delivered_or_replayed() {
    require_ssh_target();
    let proxy = FaultProxy::start(MODE_PASS);
    let ssh = SshFixture::new("omg-safe-input", proxy.port());
    let cleanup = RemoteCleanup::new();
    let tag = unique_suffix();
    let work_dir = format!("/tmp/omg-rel-input-{tag}");
    cleanup.track_remote_dir(work_dir.clone());

    let server = start_test_server(Some(ssh.config.clone()));
    let (client, rx) = connect_client(&server);
    let (_mon, events) = connect_client(&server);

    let Reply::Session(session, _, _) = request_reply(
        &client,
        &rx,
        Request::CreateSession {
            name: Some("safe-input".into()),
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
            host: "omg-safe-input".into(),
        },
    ) else {
        panic!();
    };
    client.send(ClientMsg::Attach { pane });
    let info = wait_pane_state(&events, pane, ConnectionState::Ready, Duration::from_secs(20));
    cleanup.track_pane(&info);
    send_line(&client, pane, &format!("mkdir -p '{work_dir}' && cd '{work_dir}'"));
    let ready = wait_pane_ready_cwd(&events, pane, &work_dir, Duration::from_secs(15));

    // Drop network -> wait until server transitions pane to Reconnecting.
    proxy.drop_and_refuse();
    wait_pane_state(&events, pane, ConnectionState::Reconnecting, Duration::from_secs(12));

    // Spam interactive input payloads while disconnected.
    let leak_file = format!("{work_dir}/offline_leak");
    for i in 0..5 {
        send_line(&client, pane, &format!("echo LEAK_{i} >> '{leak_file}'"));
    }
    client.send(ClientMsg::Input {
        pane,
        data: b"echo RAW_BYTES >> /tmp/omg-rel-should-not-exist\r".to_vec(),
    });
    thread::sleep(Duration::from_millis(600));

    // Reconnect and wait for Ready.
    proxy.resume_pass();
    let recovered = wait_pane_ready_cwd(&events, pane, &work_dir, Duration::from_secs(25));
    assert_ne!(recovered.context.generation, ready.context.generation);

    // Run a normal command after reconnect and verify zero offline input replayed.
    send_line(&client, pane, &format!("echo LIVE_AFTER_{tag} > '{work_dir}/after'"));
    assert_eq!(
        wait_marker_file(&client, &rx, &recovered, &format!("{work_dir}/after"), Duration::from_secs(10)),
        format!("LIVE_AFTER_{tag}")
    );
    let clean = exec_stdout(
        &client,
        &rx,
        &recovered,
        &[
            "/bin/sh",
            "-c",
            &format!("test ! -e '{leak_file}' && test ! -e /tmp/omg-rel-should-not-exist && echo CLEAN"),
        ],
    );
    assert_eq!(clean, "CLEAN", "offline input was delivered or replayed after reconnect!");

    send_line(&client, pane, "exit 0");
    receive_timeout(&events, Duration::from_secs(10), "clean exit", |m| match m {
        ServerMsg::Event {
            pane: id,
            event: PaneEvent::Exited { code: 0 },
        } if id == pane => Some(()),
        _ => None,
    });
}

#[test]
#[cfg_attr(not(feature = "cloud-ssh-tests"), ignore = "requires omg-dev isolated-ssh")]
fn safety_closed_pane_input_and_exec_never_misdeliver_to_other_pane() {
    require_ssh_target();
    let proxy = FaultProxy::start(MODE_PASS);
    let ssh = SshFixture::new("omg-safe-closed", proxy.port());
    let cleanup = RemoteCleanup::new();
    let tag = unique_suffix();
    let work_dir = format!("/tmp/omg-rel-closed-{tag}");
    cleanup.track_remote_dir(work_dir.clone());

    let server = start_test_server(Some(ssh.config.clone()));
    let (client, rx) = connect_client(&server);
    let (_mon, events) = connect_client(&server);

    let Reply::Session(session, _, local_pane) = request_reply(
        &client,
        &rx,
        Request::CreateSession {
            name: Some("closed-pane".into()),
            cwd: None,
            command: None,
        },
    ) else {
        panic!();
    };
    let local_info = wait_pane_state(&events, local_pane, ConnectionState::Ready, Duration::from_secs(10));
    let Reply::Tab(_, pane_a) = request_reply(
        &client,
        &rx,
        Request::NewSshTab {
            session,
            after: None,
            host: "omg-safe-closed".into(),
        },
    ) else {
        panic!();
    };
    client.send(ClientMsg::Attach { pane: pane_a });
    let info_a = wait_pane_state(&events, pane_a, ConnectionState::Ready, Duration::from_secs(20));
    cleanup.track_pane(&info_a);
    send_line(&client, pane_a, &format!("mkdir -p '{work_dir}' && cd '{work_dir}'"));
    let ready_a = wait_pane_ready_cwd(&events, pane_a, &work_dir, Duration::from_secs(15));

    let Reply::Pane(pane_b) = request_reply(&client, &rx, split_req(pane_a, SplitDirection::Right)) else {
        panic!();
    };
    client.send(ClientMsg::Attach { pane: pane_b });
    let ready_b = wait_pane_ready_cwd(&events, pane_b, &work_dir, Duration::from_secs(20));
    cleanup.track_pane(&ready_b);

    // Start an in-flight slow ExecPane on pane_a, then immediately close pane_a.
    let inflight = client.request(exec_req(
        &ready_a,
        &["/bin/sh", "-c", "sleep 4; echo LATE_CLOSED_EXEC"],
        10_000,
    ));
    thread::sleep(Duration::from_millis(120));
    let close_id = client.request(Request::ClosePane { pane: pane_a });
    // Collect both replies without dropping either while draining `rx`.
    let mut close_reply = None;
    let mut late_reply = None;
    while close_reply.is_none() || late_reply.is_none() {
        receive_timeout(&rx, Duration::from_secs(10), "ClosePane + in-flight exec cancel", |m| match m {
            ServerMsg::Reply { id, reply } if id == close_id => {
                close_reply = Some(reply);
                Some(())
            }
            ServerMsg::Reply { id, reply } if id == inflight => {
                late_reply = Some(reply);
                Some(())
            }
            _ => None,
        });
    }
    assert_eq!(close_reply.unwrap(), Reply::Ok);
    let late = late_reply.unwrap();
    assert!(matches!(late, Reply::Error(_)), "expected stale error on closed pane exec, got {late:?}");
    wait_model_where(&events, Duration::from_secs(5), "pane_a removed", |m| m.pane(pane_a).is_none());

    // Spam input and requests targeting closed pane_a.
    let misdeliver = format!("{work_dir}/misdelivered");
    for _ in 0..5 {
        send_line(&client, pane_a, &format!("echo MISDELIVERED > '{misdeliver}'"));
    }
    assert!(matches!(
        request_reply(&client, &rx, exec_req(&ready_a, &["echo", "stale"], 3000)),
        Reply::Error(_)
    ));
    assert!(matches!(
        request_reply(&client, &rx, split_req(pane_a, SplitDirection::Right)),
        Reply::Error(_)
    ));
    assert!(matches!(
        request_reply(
            &client,
            &rx,
            Request::RetrySsh {
                pane: pane_a,
                generation: ready_a.context.generation.clone(),
            }
        ),
        Reply::Error(_)
    ));

    // Confirm zero misdelivery into pane_b or local_pane.
    thread::sleep(Duration::from_millis(300));
    let snap_b = fetch_snapshot_text(server.0.address(), server.0.token(), pane_b);
    let snap_l = fetch_snapshot_text(server.0.address(), server.0.token(), local_pane);
    assert!(!snap_b.contains("MISDELIVERED"), "closed pane input leaked into sibling remote pane: {snap_b:?}");
    assert!(!snap_l.contains("MISDELIVERED"), "closed pane input leaked into local pane: {snap_l:?}");
    assert_eq!(
        exec_stdout(&client, &rx, &ready_b, &["/bin/sh", "-c", &format!("test ! -e '{misdeliver}' && echo CLEAN")]),
        "CLEAN"
    );
    assert_eq!(exec_stdout(&client, &rx, &local_info, &["echo", "local-clean"]), "local-clean");

    send_line(&client, pane_b, "exit 0");
    receive_timeout(&events, Duration::from_secs(10), "pane_b exit", |m| match m {
        ServerMsg::Event {
            pane: id,
            event: PaneEvent::Exited { code: 0 },
        } if id == pane_b => Some(()),
        _ => None,
    });
}

#[test]
#[cfg_attr(not(feature = "cloud-ssh-tests"), ignore = "requires omg-dev isolated-ssh")]
fn safety_identical_local_and_remote_paths_never_confused() {
    require_ssh_target();
    let proxy = FaultProxy::start(MODE_PASS);
    let ssh = SshFixture::new("omg-safe-samepath", proxy.port());
    let cleanup = RemoteCleanup::new();
    let tag = unique_suffix();
    // Create the EXACT SAME absolute path on both local container and remote omg-ssh-target
    // with completely distinct git branches and marker files.
    let same_path = format!("/tmp/omg-rel-same-{tag}");
    cleanup.track_remote_dir(same_path.clone());

    struct LocalDirGuard(PathBuf);
    impl Drop for LocalDirGuard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    fs::create_dir_all(&same_path).unwrap();
    let _local_guard = LocalDirGuard(PathBuf::from(&same_path));
    fs::write(format!("{same_path}/side.txt"), "LOCAL_SIDE\n").unwrap();
    assert!(
        Command::new("git")
            .args(["-C", &same_path, "init", "-q", "-b", "local-only-branch"])
            .status()
            .unwrap()
            .success()
    );

    direct_remote_ssh(&format!(
        "mkdir -p '{same_path}' && printf 'REMOTE_SIDE\\n' > '{same_path}/side.txt' && git -C '{same_path}' init -q -b remote-only-branch"
    ))
    .expect("seed remote identical-path repo");

    let server = start_test_server(Some(ssh.config.clone()));
    let (client, rx) = connect_client(&server);
    let (_mon, events) = connect_client(&server);

    let Reply::Session(session, _, local_pane) = request_reply(
        &client,
        &rx,
        Request::CreateSession {
            name: Some("same-path".into()),
            cwd: Some(same_path.clone()),
            command: None,
        },
    ) else {
        panic!();
    };
    let local_info = wait_pane_ready_cwd(&events, local_pane, &same_path, Duration::from_secs(10));
    assert_eq!(local_info.context.location, PaneLocation::Local);

    let Reply::Tab(_, remote_pane) = request_reply(
        &client,
        &rx,
        Request::NewSshTab {
            session,
            after: None,
            host: "omg-safe-samepath".into(),
        },
    ) else {
        panic!();
    };
    client.send(ClientMsg::Attach { pane: remote_pane });
    let r_init = wait_pane_state(&events, remote_pane, ConnectionState::Ready, Duration::from_secs(20));
    cleanup.track_pane(&r_init);
    send_line(&client, remote_pane, &format!("cd '{same_path}'"));
    let remote_info = wait_pane_ready_cwd(&events, remote_pane, &same_path, Duration::from_secs(15));

    // Verify ExecPane distinguishes local vs remote at the EXACT SAME path.
    assert_eq!(exec_stdout(&client, &rx, &local_info, &["cat", "side.txt"]), "LOCAL_SIDE");
    assert_eq!(exec_stdout(&client, &rx, &remote_info, &["cat", "side.txt"]), "REMOTE_SIDE");
    assert_eq!(
        exec_stdout(&client, &rx, &local_info, &["git", "symbolic-ref", "--short", "HEAD"]),
        "local-only-branch"
    );
    assert_eq!(
        exec_stdout(&client, &rx, &remote_info, &["git", "symbolic-ref", "--short", "HEAD"]),
        "remote-only-branch"
    );

    // ListDir on remote pane MUST FAIL CLOSED even though `same_path` exists locally!
    let list_remote = request_reply(
        &client,
        &rx,
        Request::ListDir {
            pane: remote_pane,
            path: Some(same_path.clone()),
        },
    );
    assert!(
        matches!(list_remote, Reply::Error(_)),
        "ListDir on SSH pane must never read local same-path directory: {list_remote:?}"
    );
    assert!(matches!(
        request_reply(
            &client,
            &rx,
            Request::ListDir {
                pane: local_pane,
                path: Some(same_path.clone()),
            }
        ),
        Reply::Dir(_)
    ));

    // Inherited split from remote pane at `same_path` must stay REMOTE!
    let Reply::Pane(remote_split) = request_reply(&client, &rx, split_req(remote_pane, SplitDirection::Right)) else {
        panic!();
    };
    client.send(ClientMsg::Attach { pane: remote_split });
    let remote_split_info = wait_pane_ready_cwd(&events, remote_split, &same_path, Duration::from_secs(20));
    cleanup.track_pane(&remote_split_info);
    assert_eq!(exec_stdout(&client, &rx, &remote_split_info, &["cat", "side.txt"]), "REMOTE_SIDE");

    // SplitLocal from remote pane at `same_path` must open LOCAL shell NOT in `same_path`.
    let Reply::Pane(local_split) = request_reply(
        &client,
        &rx,
        Request::SplitLocal {
            pane: remote_pane,
            direction: SplitDirection::Down,
            share: None,
        },
    ) else {
        panic!();
    };
    let local_split_info = wait_pane_state(&events, local_split, ConnectionState::Ready, Duration::from_secs(10));
    assert_eq!(local_split_info.context.location, PaneLocation::Local);
    assert_ne!(local_split_info.cwd, same_path);

    // Forged OSC 7 / OSC 3008 emitted in remote pane must never mutate trusted cwd or location.
    send_line(
        &client,
        remote_pane,
        r#"printf '\033]7;file://localhost/tmp\007\033]3008;start=x;type=local;cwd=/tmp\007'; echo FORGED_DONE"#,
    );
    watch_pane_text(&rx, remote_pane, "FORGED_DONE", Duration::from_secs(5));
    thread::sleep(Duration::from_millis(300));
    assert_eq!(exec_stdout(&client, &rx, &remote_info, &["cat", "side.txt"]), "REMOTE_SIDE");

    for p in [remote_pane, remote_split] {
        send_line(&client, p, "exit 0");
        receive_timeout(&events, Duration::from_secs(10), "remote exit", |m| match m {
            ServerMsg::Event {
                pane: id,
                event: PaneEvent::Exited { code: 0 },
            } if id == p => Some(()),
            _ => None,
        });
    }
}

#[test]
#[cfg_attr(not(feature = "cloud-ssh-tests"), ignore = "requires omg-dev isolated-ssh")]
fn safety_remote_failure_never_falls_back_to_local() {
    require_ssh_target();
    let proxy = FaultProxy::start(MODE_PASS);
    let ssh = SshFixture::new("omg-safe-nofb", proxy.port());
    let cleanup = RemoteCleanup::new();
    let tag = unique_suffix();
    let marker_local = format!("/tmp/omg-rel-nofb-local-{tag}");

    // 1. Invalid runtime bundle -> NewSshTab must return Error and never spawn a local shell.
    {
        let bad_server = start_test_server_with_bundle(Some(PathBuf::from("/tmp/nonexistent-omg-rt")), Some(ssh.config.clone()));
        let (c, r) = connect_client(&bad_server);
        let Reply::Session(s, _, _) = request_reply(
            &c,
            &r,
            Request::CreateSession {
                name: None,
                cwd: None,
                command: None,
            },
        ) else {
            panic!();
        };
        let rep = request_reply(
            &c,
            &r,
            Request::NewSshTab {
                session: s,
                after: None,
                host: "omg-safe-nofb".into(),
            },
        );
        assert!(matches!(rep, Reply::Error(_)), "expected error with missing runtime, got {rep:?}");
    }

    // 2. Invalid/injected SSH host names must be rejected without creating panes.
    let server = start_test_server(Some(ssh.config.clone()));
    let (client, rx) = connect_client(&server);
    let (_mon, events) = connect_client(&server);
    let Reply::Session(session, _, _) = request_reply(
        &client,
        &rx,
        Request::CreateSession {
            name: Some("no-fallback".into()),
            cwd: None,
            command: None,
        },
    ) else {
        panic!();
    };
    for bad_host in ["-oProxyCommand=id", "host;touch /tmp/bad", "a b", "ssh://omg-ssh-test", ""] {
        assert!(
            matches!(
                request_reply(
                    &client,
                    &rx,
                    Request::NewSshTab {
                        session,
                        after: None,
                        host: bad_host.into(),
                    }
                ),
                Reply::Error(_)
            ),
            "bad host {bad_host:?} should be rejected"
        );
    }

    // 3. Establish SSH pane, then cut proxy -> ExecPane, Split, ListDir, Respawn MUST ALL FAIL CLOSED (no local fallback).
    let Reply::Tab(_, pane) = request_reply(
        &client,
        &rx,
        Request::NewSshTab {
            session,
            after: None,
            host: "omg-safe-nofb".into(),
        },
    ) else {
        panic!();
    };
    client.send(ClientMsg::Attach { pane });
    let ready = wait_pane_state(&events, pane, ConnectionState::Ready, Duration::from_secs(20));
    cleanup.track_pane(&ready);

    // Respawn on SSH pane must fail closed even when Ready.
    assert!(matches!(
        request_reply(&client, &rx, Request::Respawn { pane }),
        Reply::Error(_)
    ));

    proxy.drop_and_refuse();
    let offline = wait_pane_state(&events, pane, ConnectionState::Reconnecting, Duration::from_secs(12));

    for op in [
        exec_req(&ready, &["/bin/sh", "-c", &format!("touch '{marker_local}'")], 3000),
        exec_req(&offline, &["/bin/sh", "-c", &format!("touch '{marker_local}'")], 3000),
        split_req(pane, SplitDirection::Right),
        Request::ListDir {
            pane,
            path: Some("/tmp".into()),
        },
        Request::Respawn { pane },
    ] {
        let reply = request_reply(&client, &rx, op);
        assert!(matches!(reply, Reply::Error(_)), "expected fail-closed error while offline, got {reply:?}");
    }
    assert!(
        !PathBuf::from(&marker_local).exists(),
        "CRITICAL: remote command fell back to local execution!"
    );

    // 4. Unmanaged manual `ssh` in a local pane must revoke Local -> Unknown and fail closed.
    let tmp_bin = tempfile::tempdir_in("/tmp").unwrap();
    let fake_ssh = tmp_bin.path().join("ssh");
    std::os::unix::fs::symlink("/bin/cat", &fake_ssh).unwrap();
    let Reply::Tab(_, unmgd) = request_reply(
        &client,
        &rx,
        Request::NewTab {
            session,
            cwd: None,
            after: None,
            command: Some(vec![fake_ssh.display().to_string()]),
        },
    ) else {
        panic!();
    };
    let unmgd_model = wait_model_where(&events, Duration::from_secs(5), "unmanaged ssh pane", |m| {
        m.pane(unmgd).is_some()
    });
    let unmgd_info = unmgd_model.pane(unmgd).unwrap();
    assert_eq!(unmgd_info.context.location, PaneLocation::Unknown);
    assert_eq!(unmgd_info.cwd, "");
    assert!(matches!(
        request_reply(&client, &rx, exec_req(unmgd_info, &["pwd"], 2000)),
        Reply::Error(_)
    ));
    assert!(matches!(
        request_reply(&client, &rx, split_req(unmgd, SplitDirection::Right)),
        Reply::Error(_)
    ));
    assert!(matches!(
        request_reply(&client, &rx, Request::ListDir { pane: unmgd, path: Some("/tmp".into()) }),
        Reply::Error(_)
    ));
}

#[test]
#[cfg_attr(not(feature = "cloud-ssh-tests"), ignore = "requires omg-dev isolated-ssh")]
fn safety_generation_transitions_and_late_async_responses() {
    require_ssh_target();
    let proxy = FaultProxy::start(MODE_PASS);
    let ssh = SshFixture::new("omg-safe-gen", proxy.port());
    let cleanup = RemoteCleanup::new();
    let tag = unique_suffix();
    let dir_a = format!("/tmp/omg-rel-gen-a-{tag}");
    let dir_b = format!("/tmp/omg-rel-gen-b-{tag}");
    cleanup.track_remote_dir(dir_a.clone());
    cleanup.track_remote_dir(dir_b.clone());

    let server = start_test_server(Some(ssh.config.clone()));
    let (client, rx) = connect_client(&server);
    let (_mon, events) = connect_client(&server);

    let Reply::Session(session, _, _) = request_reply(
        &client,
        &rx,
        Request::CreateSession {
            name: Some("gen-audit".into()),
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
            host: "omg-safe-gen".into(),
        },
    ) else {
        panic!();
    };
    client.send(ClientMsg::Attach { pane });

    let mut seen_gens = HashSet::new();
    let ready_home = collect_generations(&events, pane, &mut seen_gens, Duration::from_secs(20), |p| {
        p.context.state == ConnectionState::Ready && !p.cwd.is_empty()
    });
    let uuid = cleanup.track_pane(&ready_home);

    // Transition A -> B -> A and verify generation strictly rotates every time (never repeats!).
    send_line(&client, pane, &format!("mkdir -p '{dir_a}' '{dir_b}' && cd '{dir_a}'"));
    let ready_a1 = wait_pane_ready_cwd(&events, pane, &dir_a, Duration::from_secs(15));
    assert_ne!(ready_a1.context.generation, ready_home.context.generation);

    // Launch a slow ExecPane pinned to gen(ready_a1), then cd to dir_b while it is in flight!
    let slow_id = client.request(exec_req(
        &ready_a1,
        &["/bin/sh", "-c", "sleep 2; echo STALE_DIR_RESULT"],
        8000,
    ));
    thread::sleep(Duration::from_millis(150));
    send_line(&client, pane, &format!("cd '{dir_b}'"));
    let ready_b = wait_pane_ready_cwd(&events, pane, &dir_b, Duration::from_secs(15));
    assert_ne!(ready_b.context.generation, ready_a1.context.generation);

    // Late async response from ready_a1 MUST arrive as Reply::Error(STALE), never Reply::Executed!
    let late_reply = receive_timeout(&rx, Duration::from_secs(10), "late async exec reply", |m| match m {
        ServerMsg::Reply { id, reply } if id == slow_id => Some(reply),
        _ => None,
    });
    assert!(
        matches!(late_reply, Reply::Error(_)),
        "late ExecPane after cwd change must be rejected as stale, got {late_reply:?}"
    );

    // Now cd BACK to dir_a (A -> B -> A): generation MUST be brand new, different from ready_a1!
    send_line(&client, pane, &format!("cd '{dir_a}'"));
    let ready_a2 = wait_pane_ready_cwd(&events, pane, &dir_a, Duration::from_secs(15));
    assert_ne!(
        ready_a2.context.generation, ready_a1.context.generation,
        "A -> B -> A must produce a fresh generation token"
    );
    assert_ne!(ready_a2.context.generation, ready_b.context.generation);
    assert!(matches!(
        request_reply(&client, &rx, exec_req(&ready_a1, &["pwd"], 3000)),
        Reply::Error(_)
    ));
    assert_eq!(exec_stdout(&client, &rx, &ready_a2, &["pwd"]), dir_a);

    // Session UUID must remain invariant across all transitions.
    assert_eq!(
        ready_a2.context.location,
        PaneLocation::Ssh {
            host: "omg-safe-gen".into(),
            session: uuid,
        }
    );

    send_line(&client, pane, "exit 0");
    receive_timeout(&events, Duration::from_secs(10), "clean exit", |m| match m {
        ServerMsg::Event {
            pane: id,
            event: PaneEvent::Exited { code: 0 },
        } if id == pane => Some(()),
        _ => None,
    });
}

#[test]
fn safety_protocol_9_to_11_wire_compatibility() {
    // 1. Current nex/main crate advertises Protocol 11 with legacy [10, 9, 8, 7, 6, 5, 4].
    assert_eq!(PROTOCOL_VERSION, 11);
    assert_eq!(LEGACY_PROTOCOLS, [10, 9, 8, 7, 6, 5, 4]);

    let server = start_test_server(None);

    // 2. Simulated future Protocol 12 client connecting to Protocol 11 server:
    //    First tries protocol 12 -> receives Rejected("Protocol 12 is not supported; the server speaks 11.")
    //    so newer clients can negotiate down cleanly.
    {
        let stream = TcpStream::connect(server.0.address()).unwrap();
        let mut r = BufReader::new(stream.try_clone().unwrap());
        let mut w = BufWriter::new(stream);
        write_frame(
            &mut w,
            &ClientMsg::Hello {
                protocol: 12,
                token: server.0.token().into(),
                client_name: "sim-proto12-client".into(),
            },
        )
        .unwrap();
        let reply: Option<ServerMsg> = read_frame(&mut r).unwrap();
        match reply {
            Some(ServerMsg::Rejected { reason }) => {
                assert!(
                    reason.starts_with("Protocol 12 "),
                    "protocol fallback trigger depends on 'Protocol ' prefix; got {reason:?}"
                );
            }
            other => panic!("expected Rejected for protocol 12 on protocol 11 server, got {other:?}"),
        }
    }

    // 3. Verify Protocol 10 legacy framing for protocols 4..=9:
    //    - Protocols 4..=8 strip remote SSH cwd and degrade pane context to Unknown.
    //    - Protocol 9 preserves remote SSH cwd and PaneContext while omitting Protocol 10 fields
    //      (`password_input`, `foreground_pid`, `program_status`, `auto_name`), so legacy peers
    //      never forge password-safe or auto-name provenance.
    let sample_model = Model {
        version: 42,
        sessions: vec![SessionInfo {
            id: 1,
            name: "compat".into(),
            auto_name: true,
            tabs: vec![TabInfo::new(2, 3)],
            active_tab: 2,
            created_at: 100,
            last_active_at: 200,
            hidden: vec![4],
        }],
        panes: vec![
            PaneInfo {
                id: 3,
                name: Some("remote".into()),
                title: "omg-ssh-test".into(),
                cwd: "/remote/secret".into(),
                program: "omgd".into(),
                pid: Some(999),
                cols: 120,
                rows: 40,
                exited: None,
                activity: proto::Activity::Idle,
                activity_message: None,
                progress: None,
                bell: false,
                owner: None,
                last_output_ms: 5,
                at_prompt: true,
                context: PaneContext {
                    location: PaneLocation::Ssh {
                        host: "omg-ssh-test".into(),
                        session: "01234567-89ab-4cde-8f01-23456789abcd".into(),
                    },
                    state: ConnectionState::Ready,
                    generation: "gen-p9-compat".into(),
                },
                password_input: Some(false),
                foreground_pid: None,
                program_status: Some(ProgramStatusTitle {
                    app: "codex".into(),
                    title: "Audit".into(),
                }),
            },
            PaneInfo {
                id: 4,
                name: None,
                title: "sh".into(),
                cwd: "/tmp".into(),
                program: "sh".into(),
                pid: Some(1000),
                cols: 80,
                rows: 24,
                exited: None,
                activity: proto::Activity::Idle,
                activity_message: None,
                progress: None,
                bell: false,
                owner: None,
                last_output_ms: 0,
                at_prompt: false,
                context: PaneContext {
                    location: PaneLocation::Local,
                    state: ConnectionState::Ready,
                    generation: "gen-local".into(),
                },
                password_input: Some(false),
                foreground_pid: Some(1000),
                program_status: None,
            },
        ],
    };

    // Legacy 4..=8 framing MUST strip remote SSH cwd and Protocol 10 provenance while keeping local cwd.
    for old_proto in [4u32, 5, 6, 7, 8] {
        let frame = legacy::model_frame(&sample_model, old_proto).unwrap();
        assert!(
            !frame.windows(6).any(|w| w == b"secret"),
            "protocol {old_proto} leaked remote SSH cwd in wire bytes!"
        );
        let ServerMsg::Model(decoded) = legacy::decode(&frame[4..], old_proto).unwrap() else {
            panic!();
        };
        let p3 = decoded.pane(3).unwrap();
        assert_eq!(p3.cwd, "");
        assert_eq!(p3.context, PaneContext::unknown());
        assert_eq!(p3.password_input, None);
        assert_eq!(p3.foreground_pid, None);
        assert_eq!(p3.program_status, None);
        assert_eq!(decoded.pane(4).unwrap().cwd, "/tmp");
        assert!(!decoded.sessions[0].auto_name);
    }

    // Legacy Protocol 9 framing MUST preserve remote SSH cwd & PaneContext while zeroing Protocol 10 fields.
    {
        let frame9 = legacy::model_frame(&sample_model, 9).unwrap();
        let ServerMsg::Model(decoded9) = legacy::decode(&frame9[4..], 9).unwrap() else {
            panic!();
        };
        let p3 = decoded9.pane(3).unwrap();
        assert_eq!(p3.cwd, "/remote/secret");
        assert_eq!(p3.context, sample_model.pane(3).unwrap().context);
        assert_eq!(p3.password_input, None);
        assert_eq!(p3.foreground_pid, None);
        assert_eq!(p3.program_status, None);
        assert!(!decoded9.sessions[0].auto_name);
    }

    // 4. Real Protocol 9 wire client connecting to the current server:
    //    Receives Welcome (server advertises its current protocol) and a Protocol 9 legacy Model frame.
    {
        let stream = TcpStream::connect(server.0.address()).unwrap();
        let mut r = BufReader::new(stream.try_clone().unwrap());
        let mut w = BufWriter::new(stream);
        write_frame(
            &mut w,
            &ClientMsg::Hello {
                protocol: 9,
                token: server.0.token().into(),
                client_name: "real-p9-wire-client".into(),
            },
        )
        .unwrap();
        let welcome: Option<ServerMsg> = read_frame(&mut r).unwrap();
        let Some(ServerMsg::Welcome { info, .. }) = welcome else {
            panic!("expected Welcome for protocol 9 client, got {welcome:?}");
        };
        assert_eq!(info.protocol, PROTOCOL_VERSION);
        // Read raw framed Model payload and verify legacy::decode(_, 9) parses it cleanly.
        let mut len_buf = [0u8; 4];
        io::Read::read_exact(&mut r, &mut len_buf).unwrap();
        let len = u32::from_le_bytes(len_buf) as usize;
        let mut body = vec![0u8; len];
        io::Read::read_exact(&mut r, &mut body).unwrap();
        let decoded = legacy::decode(&body, 9).expect("current server must send valid protocol 9 model");
        assert!(matches!(decoded, ServerMsg::Model(_)));
    }

    // 5. A current client tries 11, 10 and then 9 against an older server,
    //    using the Protocol rejection prefix to negotiate the downgrade
    //    with conn.protocol == 9 and never infers password_input/foreground_pid/auto_name from legacy peers.
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let sim_addr = listener.local_addr().unwrap().to_string();
    let model9_bytes = legacy::model_frame(&sample_model, 9).unwrap();
    let sim_server = thread::spawn(move || {
        // Reject both newer hellos, in order, before speaking version 9.
        for expected in [11, 10] {
            let (stream, _) = listener.accept().unwrap();
            let mut r = BufReader::new(stream.try_clone().unwrap());
            let mut w = BufWriter::new(stream);
            let Some(ClientMsg::Hello { protocol, token, .. }) = read_frame(&mut r).unwrap() else {
                panic!("expected Hello attempt 1");
            };
            assert_eq!(protocol, expected);
            assert_eq!(token, "tok9");
            write_frame(
                &mut w,
                &ServerMsg::Rejected {
                    reason: format!("Protocol {protocol} is not supported; the server speaks 9."),
                },
            )
            .unwrap();
        }
        // Final attempt: client falls back to protocol 9, legacy server accepts.
        {
            let (stream, _) = listener.accept().unwrap();
            let mut r = BufReader::new(stream.try_clone().unwrap());
            let mut w = BufWriter::new(stream);
            let Some(ClientMsg::Hello { protocol, token, .. }) = read_frame(&mut r).unwrap() else {
                panic!("expected Hello attempt 2");
            };
            assert_eq!(protocol, 9);
            assert_eq!(token, "tok9");
            write_frame(
                &mut w,
                &ServerMsg::Welcome {
                    client: 7,
                    info: ServerInfo {
                        version: "1.0.0-alpha.1".into(),
                        protocol: 9,
                        pid: 12345,
                        host_name: "sim-p9".into(),
                        os: "linux x86_64".into(),
                        started_at: 1000,
                        address: "127.0.0.1:0".into(),
                        default_shell: "/bin/sh".into(),
                        clients: 1,
                    },
                },
            )
            .unwrap();
            w.write_all(&model9_bytes).unwrap();
            w.flush().unwrap();
            thread::sleep(Duration::from_millis(300));
        }
    });

    let (tx, rx) = channel();
    let conn = Connection::connect(&sim_addr, "tok9", "p10-client", move |ev| {
        if let ClientEvent::Message(m) = ev {
            let _ = tx.send(m);
        }
    })
    .expect("p10 client should negotiate down to simulated p9 server");
    assert_eq!(conn.protocol, 9);
    assert_eq!(conn.info.protocol, 9);
    let received = receive_timeout(&rx, Duration::from_secs(5), "p9 model from p9 server", |m| match m {
        ServerMsg::Model(m) => Some(m),
        _ => None,
    });
    assert_eq!(received.pane(3).unwrap().cwd, "/remote/secret");
    assert_eq!(received.pane(3).unwrap().context, sample_model.pane(3).unwrap().context);
    assert_eq!(received.pane(3).unwrap().password_input, None);
    assert_eq!(received.pane(3).unwrap().foreground_pid, None);
    assert_eq!(received.pane(3).unwrap().program_status, None);
    assert!(!received.sessions[0].auto_name);
    sim_server.join().unwrap();

    // 6. Protocol 10 SubmitPaneInput returns structured TargetMismatch on nonexistent pane without
    //    dropping TCP, while an unknown future discriminant (variant 41) still drops the connection
    //    (proving client-side protocol version gating remains mandatory for future bumps).
    {
        let (c10, rx10) = connect_client(&server);
        assert_eq!(c10.protocol, PROTOCOL_VERSION);
        let reply = request_reply(
            &c10,
            &rx10,
            Request::SubmitPaneInput(PaneSubmission {
                pane: 99999,
                client: c10.client_id,
                generation: "nonexistent".into(),
                foreground_pid: None,
                auto_agent: None,
                text: "echo hi".into(),
            }),
        );
        assert_eq!(reply, Reply::PaneInput(InputResult::TargetMismatch));

        let stream = TcpStream::connect(server.0.address()).unwrap();
        let mut r = BufReader::new(stream.try_clone().unwrap());
        let mut w = BufWriter::new(stream);
        write_frame(
            &mut w,
            &ClientMsg::Hello {
                protocol: 10,
                token: server.0.token().into(),
                client_name: "future-raw-req".into(),
            },
        )
        .unwrap();
        let _welcome: Option<ServerMsg> = read_frame(&mut r).unwrap();
        let _model: Option<ServerMsg> = read_frame(&mut r).unwrap();

        // Craft a raw ClientMsg::Request (variant 1), id=1, unknown future Request variant 41.
        let payload = [1u8, 1u8, 41u8, 0u8];
        let mut raw_frame = Vec::with_capacity(4 + payload.len());
        raw_frame.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        raw_frame.extend_from_slice(&payload);
        w.write_all(&raw_frame).unwrap();
        w.flush().unwrap();

        let next: io::Result<Option<ServerMsg>> = read_frame(&mut r);
        assert!(
            matches!(next, Ok(None) | Err(_)),
            "expected connection drop on unknown future request discriminant 41, got {next:?}"
        );
    }
}


/// Sends `count` uniquely tagged lines that would append to `leak` if they ever ran remotely.
fn spam_leak(client: &Connection, pane: u64, leak: &str, label: &str, count: usize) {
    for i in 0..count {
        send_line(client, pane, &format!("echo {label}_{i} >> '{leak}'"));
    }
}

#[test]
#[cfg_attr(not(feature = "cloud-ssh-tests"), ignore = "requires omg-dev isolated-ssh")]
fn safety_input_during_silent_blackhole_before_detection_not_replayed() {
    // High-risk safety race: TCP blackholes silently (pane STILL reports Ready because
    // omgd hasn't detected disconnect yet), user types commands into the dead link,
    // then link tears down and reconnects. Stale bytes written into the dead transport
    // MUST NOT replay into the remote shell after reconnect!
    require_ssh_target();
    let proxy = FaultProxy::start(MODE_PASS);
    let ssh = SshFixture::new("omg-safe-bh-in", proxy.port());
    let cleanup = RemoteCleanup::new();
    let tag = unique_suffix();
    let work_dir = format!("/tmp/omg-rel-bhin-{tag}");
    cleanup.track_remote_dir(work_dir.clone());

    let server = start_test_server(Some(ssh.config.clone()));
    let (client, rx) = connect_client(&server);
    let (_mon, events) = connect_client(&server);

    let Reply::Session(session, _, _) = request_reply(&client, &rx, Request::CreateSession {
        name: Some("bh-input".into()), cwd: None, command: None,
    }) else { panic!() };
    let Reply::Tab(_, pane) = request_reply(&client, &rx, Request::NewSshTab {
        session, after: None, host: "omg-safe-bh-in".into(),
    }) else { panic!() };
    client.send(ClientMsg::Attach { pane });
    let info = wait_pane_state(&events, pane, ConnectionState::Ready, Duration::from_secs(20));
    cleanup.track_pane(&info);
    send_line(&client, pane, &format!("mkdir -p '{work_dir}' && cd '{work_dir}'"));
    wait_pane_ready_cwd(&events, pane, &work_dir, Duration::from_secs(15));
    let leak = format!("{work_dir}/bh_leak");

    // Enter silent blackhole (pane STILL reports Ready; PaneInput epoch is still odd/enabled!).
    proxy.blackhole_mid_session();
    thread::sleep(Duration::from_millis(150));
    spam_leak(&client, pane, &leak, "BLACKHOLE", 3);
    thread::sleep(Duration::from_millis(300));

    // Now drop TCP so omgd transitions to Reconnecting, then spam again while Reconnecting, then resume.
    proxy.drop_and_refuse();
    wait_pane_state(&events, pane, ConnectionState::Reconnecting, Duration::from_secs(12));
    spam_leak(&client, pane, &leak, "RECONNECTING", 3);
    thread::sleep(Duration::from_millis(400));
    proxy.resume_pass();

    let ready = wait_pane_ready_cwd(&events, pane, &work_dir, Duration::from_secs(25));
    send_line(&client, pane, &format!("echo AFTER_OK_{tag} > '{work_dir}/after'"));
    assert_eq!(
        wait_marker_file(&client, &rx, &ready, &format!("{work_dir}/after"), Duration::from_secs(10)),
        format!("AFTER_OK_{tag}")
    );
    let leaked = exec_stdout(&client, &rx, &ready, &["/bin/sh", "-c", &format!("cat '{leak}' 2>/dev/null; true")]);
    eprintln!("Input typed during silent blackhole (while Ready) + Reconnecting -> executed remotely after Ready: {leaked:?}");
    assert!(!leaked.contains("RECONNECTING_"), "input during Reconnecting replayed: {leaked:?}");
    assert!(!leaked.contains("BLACKHOLE_"), "input during silent blackhole replayed after reconnect: {leaked:?}");

    send_line(&client, pane, "exit 0");
    receive_timeout(&events, Duration::from_secs(10), "exit", |m| match m {
        ServerMsg::Event { pane: id, event: PaneEvent::Exited { .. } } if id == pane => Some(()),
        _ => None,
    });
}

#[test]
#[cfg_attr(not(feature = "cloud-ssh-tests"), ignore = "requires omg-dev isolated-ssh")]
fn safety_stale_target_after_nexd_restart_rejected_despite_pane_id_reuse() {
    // Server-side analog of the client's `serverGeneration`: pane IDs restart at the same
    // values in a new nexd, so (pane id) alone must never authorize work; the opaque
    // generation must be rejected by the new server.
    require_ssh_target();
    let proxy = FaultProxy::start(MODE_PASS);
    let ssh = SshFixture::new("omg-safe-restart", proxy.port());
    let cleanup = RemoteCleanup::new();
    let marker = format!("/tmp/omg-rel-stale-restart-{}", unique_suffix());
    cleanup.track_remote_dir(marker.clone());
    let dir = tempfile::tempdir_in("/tmp").unwrap();
    let open = |daemon: &ChildDaemon| {
        let (addr, token, _) = daemon.endpoint();
        let (c, r) = connect_addr(&addr, &token);
        let Reply::Session(session, _, _) = request_reply(&c, &r, Request::CreateSession {
            name: Some("restart".into()), cwd: None, command: None,
        }) else { panic!() };
        let Reply::Tab(_, pane) = request_reply(&c, &r, Request::NewSshTab {
            session, after: None, host: "omg-safe-restart".into(),
        }) else { panic!() };
        c.send(ClientMsg::Attach { pane });
        let info = wait_pane_state(&r, pane, ConnectionState::Ready, Duration::from_secs(20));
        (c, r, info)
    };
    let d1 = ChildDaemon::spawn(dir.path().join("nex"), dir.path().join("xdg"), &ssh.config);
    let (c1, r1, old) = open(&d1);
    cleanup.track_pane(&old);
    // Force the collision precondition: a retained SSH pane reserves its
    // numeric id on restart. Explicit removal must release that id and the
    // following fresh PTY must reject *all* of the previous generation.
    assert!(matches!(
        request_reply(&c1, &r1, Request::ClosePane { pane: old.id }),
        Reply::Ok
    ));
    drop((c1, r1));
    d1.stop_gracefully();

    let d2 = ChildDaemon::spawn(dir.path().join("nex"), dir.path().join("xdg"), &ssh.config);
    let (c2, r2, new) = open(&d2);
    cleanup.track_pane(&new);
    eprintln!("pane id before restart={} after restart={}", old.id, new.id);
    assert_eq!(old.id, new.id, "expected pane-id reuse across nexd restart (collision precondition)");
    assert_ne!(old.context.location, new.context.location, "new nexd must allocate a fresh remote UUID");
    assert_ne!(old.context.generation, new.context.generation);
    let stale = request_reply(&c2, &r2, exec_req(&old, &["/bin/sh", "-c", &format!("mkdir '{marker}'")], 3000));
    assert!(matches!(stale, Reply::Error(_)), "stale target from previous nexd accepted: {stale:?}");
    assert!(matches!(
        request_reply(&c2, &r2, Request::RetrySsh { pane: old.id, generation: old.context.generation.clone() }),
        Reply::Error(_)
    ));
    assert_eq!(
        exec_stdout(&c2, &r2, &new, &["/bin/sh", "-c", &format!("test ! -e '{marker}' && echo CLEAN")]),
        "CLEAN"
    );
    drop((c2, r2));
    d2.stop_gracefully();
}

#[test]
#[cfg_attr(not(feature = "cloud-ssh-tests"), ignore = "requires omg-dev isolated-ssh")]
fn safety_protocol_9_client_against_current_nexd() {
    // Current `nexd` + live SSH interoperability & checked SubmitPaneInput audit:
    // 1. Spawns this crate's own Protocol 11 `nexd` binary against isolated `omg-ssh-test`.
    // 2. Verifies a live Protocol 9 wire peer receives valid Protocol 9 legacy Model frames
    //    alongside a Protocol 11 `Connection` across SSH connect, split, and disconnect/reconnect.
    // 3. Verifies Protocol 10 `Request::SubmitPaneInput` enforces generation/client/agent/reconnect
    //    fail-closed guards at the PTY boundary with zero leaked remote execution.
    require_ssh_target();
    let proxy = FaultProxy::start(MODE_PASS);
    let ssh = SshFixture::new("omg-safe-p10", proxy.port());
    let cleanup = RemoteCleanup::new();
    let tag = unique_suffix();
    let work_dir = format!("/tmp/omg-rel-p10-{tag}");
    cleanup.track_remote_dir(work_dir.clone());
    let home = tempfile::tempdir_in("/tmp").unwrap();
    let daemon = ChildDaemon::spawn(home.path().join("nex"), home.path().join("xdg"), &ssh.config);
    let (addr, token, _) = daemon.endpoint();

    let (c, r) = connect_addr(&addr, &token);
    eprintln!("OMG client -> nexd: negotiated protocol={} server advertises {}", c.protocol, c.info.protocol);
    assert_eq!(c.protocol, PROTOCOL_VERSION);
    assert_eq!(c.info.protocol, PROTOCOL_VERSION);

    // Concurrent Protocol 9 wire peer monitoring Model broadcasts from the Protocol 10 daemon.
    let p9_stream = TcpStream::connect(&addr).unwrap();
    p9_stream.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
    let mut p9_r = BufReader::new(p9_stream.try_clone().unwrap());
    let mut p9_w = BufWriter::new(p9_stream);
    write_frame(
        &mut p9_w,
        &ClientMsg::Hello {
            protocol: 9,
            token: token.clone(),
            client_name: "p9-observer".into(),
        },
    )
    .unwrap();
    let Some(ServerMsg::Welcome { info: p9_info, .. }) = read_frame(&mut p9_r).unwrap() else {
        panic!("expected Welcome for P9 observer");
    };
    assert_eq!(p9_info.protocol, PROTOCOL_VERSION);

    let (_m, events) = connect_addr(&addr, &token);
    let Reply::Session(session, _, local) = request_reply(&c, &r, Request::CreateSession {
        name: Some("p9-on-p10".into()), cwd: None, command: None,
    }) else { panic!() };
    let local_info = wait_pane_state(&events, local, ConnectionState::Ready, Duration::from_secs(10));
    assert_eq!(local_info.context.location, PaneLocation::Local);
    let Reply::Tab(_, pane) = request_reply(&c, &r, Request::NewSshTab {
        session, after: None, host: "omg-safe-p10".into(),
    }) else { panic!() };
    c.send(ClientMsg::Attach { pane });
    let info = wait_pane_state(&events, pane, ConnectionState::Ready, Duration::from_secs(20));
    cleanup.track_pane(&info);
    send_line(&c, pane, &format!("mkdir -p '{work_dir}' && cd '{work_dir}' && echo $$ > pid"));
    let ready = wait_pane_ready_cwd(&events, pane, &work_dir, Duration::from_secs(15));
    assert_eq!(exec_stdout(&c, &r, &ready, &["pwd"]), work_dir);
    let pid = wait_marker_file(&c, &r, &ready, &format!("{work_dir}/pid"), Duration::from_secs(10));

    // Confirm the P9 observer received a valid legacy Protocol 9 Model showing our Ready SSH pane.
    let p9_seen_ready = (0..64).any(|_| {
        let mut len_buf = [0u8; 4];
        if io::Read::read_exact(&mut p9_r, &mut len_buf).is_err() {
            return false;
        }
        let len = u32::from_le_bytes(len_buf) as usize;
        let mut body = vec![0u8; len];
        io::Read::read_exact(&mut p9_r, &mut body).unwrap();
        let msg = legacy::decode(&body, 9).expect("current server must emit valid P9 legacy frames");
        if let ServerMsg::Model(m) = msg
            && let Some(p) = m.pane(pane)
        {
            assert_eq!(p.password_input, None, "P9 wire frame must not synthesize password_input");
            return p.context.state == ConnectionState::Ready && p.cwd == work_dir;
        }
        false
    });
    assert!(p9_seen_ready, "P9 observer never saw Ready SSH pane in {work_dir}");

    // Protocol 10 SubmitPaneInput guards on the live SSH pane (fail-closed on stale gen / wrong client / auto_agent).
    let leak_file = format!("{work_dir}/submit_leak");
    assert_eq!(
        request_reply(&c, &r, Request::SubmitPaneInput(PaneSubmission {
            pane,
            client: c.client_id,
            generation: "stale-gen".into(),
            foreground_pid: None,
            auto_agent: None,
            text: format!("echo STALE_GEN >> '{leak_file}'"),
        })),
        Reply::PaneInput(InputResult::TargetMismatch),
    );
    assert_eq!(
        request_reply(&c, &r, Request::SubmitPaneInput(PaneSubmission {
            pane,
            client: c.client_id + 999,
            generation: ready.context.generation.clone(),
            foreground_pid: None,
            auto_agent: None,
            text: format!("echo WRONG_CLIENT >> '{leak_file}'"),
        })),
        Reply::PaneInput(InputResult::TargetMismatch),
    );
    let auto_reply = request_reply(&c, &r, Request::SubmitPaneInput(PaneSubmission {
        pane,
        client: c.client_id,
        generation: ready.context.generation.clone(),
        foreground_pid: None,
        auto_agent: Some("codex".into()),
        text: format!("echo AUTO_SSH >> '{leak_file}'"),
    }));
    assert!(
        matches!(auto_reply, Reply::PaneInput(InputResult::PasswordInput | InputResult::AgentNotForeground)),
        "auto_agent SubmitPaneInput on SSH pane must fail closed, got {auto_reply:?}"
    );

    let Reply::Pane(split) = request_reply(&c, &r, split_req(pane, SplitDirection::Right)) else { panic!() };
    c.send(ClientMsg::Attach { pane: split });
    let split_info = wait_pane_ready_cwd(&events, split, &work_dir, Duration::from_secs(20));
    cleanup.track_pane(&split_info);
    proxy.drop_and_refuse();
    let reconnecting = wait_pane_state(&events, pane, ConnectionState::Reconnecting, Duration::from_secs(12));
    // SubmitPaneInput while Reconnecting MUST fail closed and never queue/replay.
    assert_eq!(
        request_reply(&c, &r, Request::SubmitPaneInput(PaneSubmission {
            pane,
            client: c.client_id,
            generation: reconnecting.context.generation.clone(),
            foreground_pid: None,
            auto_agent: None,
            text: format!("echo OFFLINE_SUBMIT >> '{leak_file}'"),
        })),
        Reply::PaneInput(InputResult::TargetMismatch),
    );
    thread::sleep(Duration::from_millis(800));
    proxy.resume_pass();
    let back = wait_pane_ready_cwd(&events, pane, &work_dir, Duration::from_secs(25));
    assert_eq!(back.context.location, ready.context.location);
    assert!(matches!(request_reply(&c, &r, exec_req(&ready, &["pwd"], 2000)), Reply::Error(_)));
    send_line(&c, pane, &format!("echo $$ > '{work_dir}/pid2'"));
    assert_eq!(wait_marker_file(&c, &r, &back, &format!("{work_dir}/pid2"), Duration::from_secs(10)), pid);
    assert_eq!(
        exec_stdout(&c, &r, &back, &["/bin/sh", "-c", &format!("test ! -e '{leak_file}' && echo CLEAN")]),
        "CLEAN"
    );
    for p in [pane, split] {
        send_line(&c, p, "exit 0");
    }
    thread::sleep(Duration::from_millis(500));
    drop((p9_r, p9_w, c, r));
    daemon.stop_gracefully();
}
