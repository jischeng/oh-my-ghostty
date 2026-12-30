//! Empirical fault-injection tests for OMG 1.0 remote runtime against `omg-ssh-target`.
//!
//! Uses a per-test local Rust TCP fault proxy (`FaultProxy`) + temporary SSH configs so
//! faults affect ONLY this test's own connections (never `omg-dev ssh-cut` or sibling agents).
//!
//! Covers:
//! - Brief disconnect (~1.5s) and longer disconnect (~10s)
//! - Multi-round disconnect/reconnect (4 consecutive cycles)
//! - Pane switch & close during active reconnect
//! - External kill of remote PTY shell process
//! - SSH authentication failure (unauthorized key)
//! - Host key verification failure (initial & mid-session + RetrySsh recovery)
//! - Connection timeout (TCP blackhole before SSH banner/handshake)
//! - Silent mid-session TCP blackhole behavior (with and without SSH keepalive)
//! - Remote `ExecPane` command timeout, cancellation, concurrency cap, and output cap
#![cfg(unix)]

#[path = "remote_reliability_support.rs"]
#[allow(dead_code)]
mod support;

use nex_core::proto::{
    ClientMsg, ConnectionState, PaneEvent, PaneLocation, Reply, Request, ServerMsg,
};
use std::{
    collections::HashSet,
    path::Path,
    thread,
    time::{Duration, Instant},
};
use support::*;

#[test]
#[cfg_attr(not(feature = "cloud-ssh-tests"), ignore = "requires omg-dev isolated-ssh")]
fn fault_brief_disconnect_recovers_pid_cwd_scrollback_and_uuid() {
    require_ssh_target();
    let proxy = FaultProxy::start(MODE_PASS);
    let ssh = SshFixture::new("omg-fault-brief", proxy.port());
    let cleanup = RemoteCleanup::new();
    let tag = unique_suffix();
    let work_dir = format!("/tmp/omg-rel-brief-{tag}");
    cleanup.track_remote_dir(work_dir.clone());

    let server = start_test_server(Some(ssh.config.clone()));
    let (client, rx) = connect_client(&server);
    let (_mon, events) = connect_client(&server);

    let Reply::Session(session, _, _) = request_reply(
        &client,
        &rx,
        Request::CreateSession {
            name: Some("brief-cut".into()),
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
            host: "omg-fault-brief".into(),
        },
    ) else {
        panic!();
    };
    client.send(ClientMsg::Attach { pane });
    let initial = wait_pane_state(&events, pane, ConnectionState::Ready, Duration::from_secs(20));
    let uuid = cleanup.track_pane(&initial);

    send_line(
        &client,
        pane,
        &format!(
            "mkdir -p '{work_dir}' && cd '{work_dir}' && OMG_BRIEF=keep_{tag} && echo $$ > '{work_dir}/pid_before' && echo BRIEF_SCROLL_{tag}"
        ),
    );
    let ready = wait_pane_ready_cwd(&events, pane, &work_dir, Duration::from_secs(15));
    watch_pane_text(&rx, pane, &format!("BRIEF_SCROLL_{tag}"), Duration::from_secs(10));
    let pid_before = wait_marker_file(&client, &rx, &ready, &format!("{work_dir}/pid_before"), Duration::from_secs(10));

    // Brief 1.5s TCP cut.
    proxy.drop_and_refuse();
    let reconnecting = wait_pane_state(&events, pane, ConnectionState::Reconnecting, Duration::from_secs(12));
    assert_eq!(reconnecting.cwd, "");
    assert_ne!(reconnecting.context.generation, ready.context.generation);

    thread::sleep(Duration::from_millis(1500));
    proxy.resume_pass();

    let recovered = wait_pane_ready_cwd(&events, pane, &work_dir, Duration::from_secs(25));
    assert_eq!(recovered.context.location, ready.context.location);
    assert_ne!(recovered.context.generation, ready.context.generation);
    assert_ne!(recovered.context.generation, reconnecting.context.generation);
    assert_eq!(
        recovered.context.location,
        PaneLocation::Ssh {
            host: "omg-fault-brief".into(),
            session: uuid,
        }
    );

    // Verify original PID, shell env var, cwd, scrollback, and live exec/input.
    let snap = fetch_snapshot_text(server.0.address(), server.0.token(), pane);
    assert!(
        snap.contains(&format!("BRIEF_SCROLL_{tag}")),
        "scrollback lost after 1.5s disconnect; snap={snap:?}"
    );
    assert_eq!(exec_stdout(&client, &rx, &recovered, &["pwd"]), work_dir);
    send_line(
        &client,
        pane,
        &format!("printf '%s:%s\\n' \"$$\" \"$OMG_BRIEF\" > '{work_dir}/after'"),
    );
    let after = wait_marker_file(&client, &rx, &recovered, &format!("{work_dir}/after"), Duration::from_secs(10));
    assert_eq!(after, format!("{pid_before}:keep_{tag}"));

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
fn fault_longer_disconnect_10s_recovers_full_state() {
    require_ssh_target();
    let proxy = FaultProxy::start(MODE_PASS);
    let ssh = SshFixture::new("omg-fault-long", proxy.port());
    let cleanup = RemoteCleanup::new();
    let tag = unique_suffix();
    let work_dir = format!("/tmp/omg-rel-long-{tag}");
    cleanup.track_remote_dir(work_dir.clone());

    let server = start_test_server(Some(ssh.config.clone()));
    let (client, rx) = connect_client(&server);
    let (_mon, events) = connect_client(&server);

    let Reply::Session(session, _, _) = request_reply(
        &client,
        &rx,
        Request::CreateSession {
            name: Some("long-cut".into()),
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
            host: "omg-fault-long".into(),
        },
    ) else {
        panic!();
    };
    client.send(ClientMsg::Attach { pane });
    let initial = wait_pane_state(&events, pane, ConnectionState::Ready, Duration::from_secs(20));
    let uuid = cleanup.track_pane(&initial);

    send_line(
        &client,
        pane,
        &format!(
            "mkdir -p '{work_dir}' && cd '{work_dir}' && OMG_LONG=long_{tag} && echo $$ > '{work_dir}/pid' && echo LONG_SCROLL_{tag}"
        ),
    );
    let ready = wait_pane_ready_cwd(&events, pane, &work_dir, Duration::from_secs(15));
    watch_pane_text(&rx, pane, &format!("LONG_SCROLL_{tag}"), Duration::from_secs(10));
    let pid_before = wait_marker_file(&client, &rx, &ready, &format!("{work_dir}/pid"), Duration::from_secs(10));

    // Hold outage for 10 seconds to exercise omgd's backoff & retry loop.
    let cut_start = Instant::now();
    proxy.drop_and_refuse();
    let reconnecting = wait_pane_state(&events, pane, ConnectionState::Reconnecting, Duration::from_secs(12));
    assert_eq!(reconnecting.cwd, "");
    let remaining = Duration::from_secs(10).saturating_sub(cut_start.elapsed());
    thread::sleep(remaining);
    let attempts_while_offline = proxy.accepted_count();
    proxy.resume_pass();

    let resume_t0 = Instant::now();
    let recovered = wait_pane_ready_cwd(&events, pane, &work_dir, Duration::from_secs(30));
    let recovery_secs = resume_t0.elapsed().as_secs_f64();
    eprintln!(
        "Long 10s outage recovered in {recovery_secs:.2}s (proxy accepted_count before resume={attempts_while_offline}, after={})",
        proxy.accepted_count()
    );
    assert_eq!(
        recovered.context.location,
        PaneLocation::Ssh {
            host: "omg-fault-long".into(),
            session: uuid,
        }
    );
    assert_ne!(recovered.context.generation, ready.context.generation);

    let snap = fetch_snapshot_text(server.0.address(), server.0.token(), pane);
    assert!(snap.contains(&format!("LONG_SCROLL_{tag}")));
    send_line(
        &client,
        pane,
        &format!("printf '%s:%s\\n' \"$$\" \"$OMG_LONG\" > '{work_dir}/after'"),
    );
    let after = wait_marker_file(&client, &rx, &recovered, &format!("{work_dir}/after"), Duration::from_secs(10));
    assert_eq!(after, format!("{pid_before}:long_{tag}"));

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
fn fault_multi_round_disconnect_reconnect_4_cycles() {
    require_ssh_target();
    let proxy = FaultProxy::start(MODE_PASS);
    let ssh = SshFixture::new("omg-fault-multi", proxy.port());
    let cleanup = RemoteCleanup::new();
    let tag = unique_suffix();
    let work_dir = format!("/tmp/omg-rel-cycles-{tag}");
    cleanup.track_remote_dir(work_dir.clone());

    let server = start_test_server(Some(ssh.config.clone()));
    let (client, rx) = connect_client(&server);
    let (_mon, events) = connect_client(&server);

    let Reply::Session(session, _, _) = request_reply(
        &client,
        &rx,
        Request::CreateSession {
            name: Some("multi-cycles".into()),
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
            host: "omg-fault-multi".into(),
        },
    ) else {
        panic!();
    };
    client.send(ClientMsg::Attach { pane });
    let initial = wait_pane_state(&events, pane, ConnectionState::Ready, Duration::from_secs(20));
    let uuid = cleanup.track_pane(&initial);

    send_line(
        &client,
        pane,
        &format!("mkdir -p '{work_dir}' && cd '{work_dir}' && OMG_CYCLE=0 && echo $$ > '{work_dir}/pid0'"),
    );
    let mut current = wait_pane_ready_cwd(&events, pane, &work_dir, Duration::from_secs(15));
    let original_pid = wait_marker_file(&client, &rx, &current, &format!("{work_dir}/pid0"), Duration::from_secs(10));

    let mut seen_generations = HashSet::new();
    seen_generations.insert(current.context.generation.clone());

    for (idx, outage_ms) in [1000u64, 1500, 1200, 2000].into_iter().enumerate() {
        let round = idx + 1;
        proxy.drop_and_refuse();
        let rec = wait_pane_state(&events, pane, ConnectionState::Reconnecting, Duration::from_secs(12));
        assert!(
            seen_generations.insert(rec.context.generation.clone()),
            "round {round} Reconnecting reused generation"
        );
        thread::sleep(Duration::from_millis(outage_ms));
        proxy.resume_pass();

        let next = wait_pane_ready_cwd(&events, pane, &work_dir, Duration::from_secs(25));
        assert!(
            seen_generations.insert(next.context.generation.clone()),
            "round {round} Ready reused generation"
        );
        assert_eq!(
            next.context.location,
            PaneLocation::Ssh {
                host: "omg-fault-multi".into(),
                session: uuid.clone(),
            }
        );
        assert!(matches!(
            request_reply(&client, &rx, exec_req(&current, &["pwd"], 3000)),
            Reply::Error(_)
        ));
        assert_eq!(exec_stdout(&client, &rx, &next, &["pwd"]), work_dir);
        send_line(
            &client,
            pane,
            &format!("OMG_CYCLE=$((OMG_CYCLE+1)); printf '%s:%s\\n' \"$$\" \"$OMG_CYCLE\" > '{work_dir}/r{round}'"),
        );
        let check = wait_marker_file(&client, &rx, &next, &format!("{work_dir}/r{round}"), Duration::from_secs(10));
        assert_eq!(check, format!("{original_pid}:{round}"), "round {round} state mismatch");
        current = next;
    }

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
fn fault_pane_switch_and_close_during_reconnect() {
    require_ssh_target();
    let proxy = FaultProxy::start(MODE_PASS);
    let ssh = SshFixture::new("omg-fault-switch", proxy.port());
    let cleanup = RemoteCleanup::new();
    let tag = unique_suffix();
    let work_dir = format!("/tmp/omg-rel-switch-{tag}");
    cleanup.track_remote_dir(work_dir.clone());

    let server = start_test_server(Some(ssh.config.clone()));
    let (client, rx) = connect_client(&server);
    let (_mon, events) = connect_client(&server);

    let Reply::Session(session, local_tab, local_pane) = request_reply(
        &client,
        &rx,
        Request::CreateSession {
            name: Some("switch-reconn".into()),
            cwd: None,
            command: None,
        },
    ) else {
        panic!();
    };
    let local_info = wait_pane_state(&events, local_pane, ConnectionState::Ready, Duration::from_secs(10));
    let Reply::Tab(tab_a, pane_a) = request_reply(
        &client,
        &rx,
        Request::NewSshTab {
            session,
            after: None,
            host: "omg-fault-switch".into(),
        },
    ) else {
        panic!();
    };
    let Reply::Tab(tab_b, pane_b) = request_reply(
        &client,
        &rx,
        Request::NewSshTab {
            session,
            after: None,
            host: "omg-fault-switch".into(),
        },
    ) else {
        panic!();
    };
    client.send(ClientMsg::Attach { pane: pane_a });
    client.send(ClientMsg::Attach { pane: pane_b });
    client.send(ClientMsg::Attach { pane: local_pane });

    let info_a = wait_pane_state(&events, pane_a, ConnectionState::Ready, Duration::from_secs(20));
    let info_b = wait_pane_state(&events, pane_b, ConnectionState::Ready, Duration::from_secs(20));
    cleanup.track_pane(&info_a);
    let closing_uuid = cleanup.track_pane(&info_b);

    send_line(&client, pane_a, &format!("mkdir -p '{work_dir}' && cd '{work_dir}' && echo $$ > '{work_dir}/pid_a'"));
    let ready_a = wait_pane_ready_cwd(&events, pane_a, &work_dir, Duration::from_secs(15));
    let pid_a = wait_marker_file(&client, &rx, &ready_a, &format!("{work_dir}/pid_a"), Duration::from_secs(10));

    // Cut network so both remote panes enter Reconnecting.
    proxy.drop_and_refuse();
    wait_pane_state(&events, pane_a, ConnectionState::Reconnecting, Duration::from_secs(12));
    wait_pane_state(&events, pane_b, ConnectionState::Reconnecting, Duration::from_secs(12));

    // While reconnecting: switch tabs freely, use local pane, and close pane_b!
    assert_eq!(request_reply(&client, &rx, Request::SelectTab { tab: tab_a }), Reply::Ok);
    assert_eq!(request_reply(&client, &rx, Request::SelectTab { tab: local_tab }), Reply::Ok);
    assert_eq!(exec_stdout(&client, &rx, &local_info, &["echo", "local-ok"]), "local-ok");
    send_line(&client, local_pane, &format!("echo LOCAL_LIVE_{tag}"));
    watch_pane_text(&rx, local_pane, &format!("LOCAL_LIVE_{tag}"), Duration::from_secs(5));

    assert_eq!(request_reply(&client, &rx, Request::SelectTab { tab: tab_b }), Reply::Ok);
    let close_t0 = Instant::now();
    assert_eq!(request_reply(&client, &rx, Request::ClosePane { pane: pane_b }), Reply::Ok);
    assert!(
        close_t0.elapsed() < Duration::from_secs(2),
        "ClosePane during Reconnecting stalled for {:?}",
        close_t0.elapsed()
    );
    wait_model_where(&events, Duration::from_secs(5), "pane_b closed", |m| {
        m.pane(pane_b).is_none()
    });

    // Keep the transport down past a short RPC timeout. The other tab must
    // stay usable and the pending close must reach only pane_b on reconnect.
    thread::sleep(Duration::from_secs(5));
    assert_eq!(exec_stdout(&client, &rx, &local_info, &["echo", "still-local"]), "still-local");
    proxy.resume_pass();
    let recovered_a = wait_pane_ready_cwd(&events, pane_a, &work_dir, Duration::from_secs(25));
    assert_eq!(recovered_a.context.location, ready_a.context.location);
    send_line(&client, pane_a, &format!("echo $$ > '{work_dir}/pid_a_after'"));
    assert_eq!(
        wait_marker_file(&client, &rx, &recovered_a, &format!("{work_dir}/pid_a_after"), Duration::from_secs(10)),
        pid_a
    );
    // Verify pane_b stayed absent (cannot resurrect after reconnect).
    assert!(matches!(
        request_reply(&client, &rx, Request::ClosePane { pane: pane_b }),
        Reply::Error(_)
    ));

    assert_remote_closed(&closing_uuid);
    send_line(&client, pane_a, "exit 0");
    receive_timeout(&events, Duration::from_secs(10), "pane_a exit", |m| match m {
        ServerMsg::Event {
            pane: id,
            event: PaneEvent::Exited { code: 0 },
        } if id == pane_a => Some(()),
        _ => None,
    });
}

#[test]
#[cfg_attr(not(feature = "cloud-ssh-tests"), ignore = "requires omg-dev isolated-ssh")]
fn fault_remote_pty_killed_externally_closes_cleanly() {
    require_ssh_target();
    let proxy = FaultProxy::start(MODE_PASS);
    let ssh = SshFixture::new("omg-fault-kill", proxy.port());
    let cleanup = RemoteCleanup::new();
    let tag = unique_suffix();
    let work_dir = format!("/tmp/omg-rel-kill-{tag}");
    cleanup.track_remote_dir(work_dir.clone());

    let server = start_test_server(Some(ssh.config.clone()));
    let (client, rx) = connect_client(&server);
    let (_mon, events) = connect_client(&server);

    let Reply::Session(session, _, local_pane) = request_reply(
        &client,
        &rx,
        Request::CreateSession {
            name: Some("ext-kill".into()),
            cwd: None,
            command: None,
        },
    ) else {
        panic!();
    };
    let local_info = wait_pane_state(&events, local_pane, ConnectionState::Ready, Duration::from_secs(10));
    let Reply::Tab(_, pane) = request_reply(
        &client,
        &rx,
        Request::NewSshTab {
            session,
            after: None,
            host: "omg-fault-kill".into(),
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

    // Kill ONLY our own test shell PID externally on omg-ssh-target!
    remote_kill_pid(remote_pid);

    // Observe exact runtime reaction: should exit or transition out of Ready promptly (never hang as false Ready).
    let mut saw_states = Vec::new();
    let outcome = receive_timeout(
        &events,
        Duration::from_secs(15),
        "external kill reaction (Exited or non-Ready state)",
        |m| match m {
            ServerMsg::Event {
                pane: id,
                event: PaneEvent::Exited { code },
            } if id == pane => Some(format!("Exited({code})")),
            ServerMsg::Model(model) => {
                if let Some(p) = model.pane(pane) {
                    if saw_states.last() != Some(&p.context.state) {
                        saw_states.push(p.context.state);
                    }
                    if matches!(
                        p.context.state,
                        ConnectionState::SessionGone | ConnectionState::Disconnected
                    ) {
                        return Some(format!("State({:?})", p.context.state));
                    }
                } else {
                    return Some("PaneRemoved".into());
                }
                None
            }
            _ => None,
        },
    );
    eprintln!("External SIGKILL of remote shell PID {remote_pid} (UUID {uuid}) -> {outcome}; states={saw_states:?}");

    // Stale ExecPane must fail closed; local pane must remain unaffected.
    assert!(matches!(
        request_reply(&client, &rx, exec_req(&info, &["pwd"], 3000)),
        Reply::Error(_)
    ));
    assert_eq!(exec_stdout(&client, &rx, &local_info, &["echo", "still-ok"]), "still-ok");
}

#[test]
#[cfg_attr(not(feature = "cloud-ssh-tests"), ignore = "requires omg-dev isolated-ssh")]
fn fault_ssh_auth_failure_fails_closed() {
    require_ssh_target();
    let proxy = FaultProxy::start(MODE_PASS);
    let temp = SshFixture::new("omg-fault-auth", proxy.port());
    let bad_key = temp.generate_unauthorized_key();
    temp.write_config("omg-fault-auth", &bad_key, &[
        "ConnectTimeout 3",
        "BatchMode yes",
    ]);

    let server = start_test_server(Some(temp.config.clone()));
    let (client, rx) = connect_client(&server);
    let (_mon, events) = connect_client(&server);

    let Reply::Session(session, _, local_pane) = request_reply(
        &client,
        &rx,
        Request::CreateSession {
            name: Some("auth-fail".into()),
            cwd: None,
            command: None,
        },
    ) else {
        panic!();
    };
    let local_info = wait_pane_state(&events, local_pane, ConnectionState::Ready, Duration::from_secs(10));
    let Reply::Tab(_, pane) = request_reply(
        &client,
        &rx,
        Request::NewSshTab {
            session,
            after: None,
            host: "omg-fault-auth".into(),
        },
    ) else {
        panic!();
    };
    client.send(ClientMsg::Attach { pane });

    // An exited viewer must leave its diagnostics visible until explicitly
    // closed. The remaining pane must never be usable as a local target.
    let failed = receive_timeout(&events, Duration::from_secs(20), "SSH auth failure", |m| {
        let ServerMsg::Model(model) = m else { return None };
        let p = model.pane(pane)?;
        assert_ne!(p.context.state, ConnectionState::Ready);
        matches!(p.context.state, ConnectionState::Attention | ConnectionState::Disconnected)
            .then(|| p.clone())
    });
    assert!(matches!(failed.context.location, PaneLocation::Ssh { .. }));
    if failed.context.state == ConnectionState::Disconnected {
        assert!(failed.exited.is_some_and(|code| code != 0));
    }
    assert_eq!(failed.cwd, "");
    assert!(matches!(
        request_reply(&client, &rx, exec_req(&failed, &["pwd"], 3000)),
        Reply::Error(_)
    ));
    assert!(matches!(
        request_reply(&client, &rx, split_req(pane, nex_core::proto::SplitDirection::Right)),
        Reply::Error(_)
    ));
    assert_eq!(request_reply(&client, &rx, Request::ClosePane { pane }), Reply::Ok);
    assert_eq!(exec_stdout(&client, &rx, &local_info, &["echo", "local-ok"]), "local-ok");
}

#[test]
#[cfg_attr(not(feature = "cloud-ssh-tests"), ignore = "requires omg-dev isolated-ssh")]
fn fault_host_key_verification_failure_and_retry_recovery() {
    require_ssh_target();
    let proxy = FaultProxy::start(MODE_PASS);
    let ssh = SshFixture::new("omg-fault-hostkey", proxy.port());
    let cleanup = RemoteCleanup::new();
    let tag = unique_suffix();
    let work_dir = format!("/tmp/omg-rel-hk-{tag}");
    cleanup.track_remote_dir(work_dir.clone());

    let server = start_test_server(Some(ssh.config.clone()));
    let (client, rx) = connect_client(&server);
    let (_mon, events) = connect_client(&server);

    let Reply::Session(session, _, _) = request_reply(
        &client,
        &rx,
        Request::CreateSession {
            name: Some("hostkey".into()),
            cwd: None,
            command: None,
        },
    ) else {
        panic!();
    };

    // Part 1: Initial connect with mismatched host key must fail closed (never Ready).
    ssh.write_mismatched_known_hosts();
    let Reply::Tab(_, bad_pane) = request_reply(
        &client,
        &rx,
        Request::NewSshTab {
            session,
            after: None,
            host: "omg-fault-hostkey".into(),
        },
    ) else {
        panic!();
    };
    client.send(ClientMsg::Attach { pane: bad_pane });
    let initial_fail = receive_timeout(&events, Duration::from_secs(20), "initial hostkey failure", |m| match m {
        ServerMsg::Model(model) => {
            if let Some(p) = model.pane(bad_pane) {
                assert_ne!(p.context.state, ConnectionState::Ready, "mismatched host key must never be Ready");
                if matches!(p.context.state, ConnectionState::Attention | ConnectionState::Disconnected) {
                    return Some(format!("State({:?})", p.context.state));
                }
            }
            None
        }
        ServerMsg::Event {
            pane: id,
            event: PaneEvent::Exited { code },
        } if id == bad_pane => Some(format!("Exited({code})")),
        _ => None,
    });
    eprintln!("Initial host-key mismatch -> {initial_fail}");
    assert_eq!(request_reply(&client, &rx, Request::ClosePane { pane: bad_pane }), Reply::Ok);

    // Part 2: Restore valid host key, establish session, cut proxy, verify RetrySsh generation
    // enforcement during Reconnecting (stale rejected, current succeeds and recovers original PID).
    ssh.restore_valid_known_hosts();
    let Reply::Tab(_, pane) = request_reply(
        &client,
        &rx,
        Request::NewSshTab {
            session,
            after: None,
            host: "omg-fault-hostkey".into(),
        },
    ) else {
        panic!();
    };
    client.send(ClientMsg::Attach { pane });
    let info = wait_pane_state(&events, pane, ConnectionState::Ready, Duration::from_secs(20));
    let uuid = cleanup.track_pane(&info);
    send_line(&client, pane, &format!("mkdir -p '{work_dir}' && cd '{work_dir}' && echo $$ > '{work_dir}/pid'"));
    let ready = wait_pane_ready_cwd(&events, pane, &work_dir, Duration::from_secs(15));
    let original_pid = wait_marker_file(&client, &rx, &ready, &format!("{work_dir}/pid"), Duration::from_secs(10));

    // Cut network -> enters Reconnecting. Stale ExecPane & stale RetrySsh must fail closed.
    proxy.drop_and_refuse();
    let reconnecting = wait_pane_state(&events, pane, ConnectionState::Reconnecting, Duration::from_secs(12));
    assert_eq!(reconnecting.cwd, "");
    assert!(matches!(
        request_reply(&client, &rx, exec_req(&ready, &["pwd"], 3000)),
        Reply::Error(_)
    ));
    assert!(matches!(
        request_reply(
            &client,
            &rx,
            Request::RetrySsh {
                pane,
                generation: ready.context.generation.clone(),
            }
        ),
        Reply::Error(_)
    ));

    // Resume proxy and issue explicit RetrySsh with current Reconnecting generation.
    proxy.resume_pass();
    let retry_reply = request_reply(
        &client,
        &rx,
        Request::RetrySsh {
            pane,
            generation: reconnecting.context.generation.clone(),
        },
    );
    eprintln!("Explicit RetrySsh during Reconnecting -> {retry_reply:?}");
    // May either return Ok (triggered immediate retry) or Error if omgd already auto-reconnected.
    let resumed = wait_pane_ready_cwd(&events, pane, &work_dir, Duration::from_secs(25));
    assert_eq!(
        resumed.context.location,
        PaneLocation::Ssh {
            host: "omg-fault-hostkey".into(),
            session: uuid,
        }
    );
    send_line(&client, pane, &format!("echo $$ > '{work_dir}/pid_after'"));
    assert_eq!(
        wait_marker_file(&client, &rx, &resumed, &format!("{work_dir}/pid_after"), Duration::from_secs(10)),
        original_pid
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
#[cfg_attr(not(feature = "cloud-ssh-tests"), ignore = "requires omg-dev isolated-ssh")]
fn fault_connection_timeout_tcp_blackhole_before_banner() {
    require_ssh_target();
    // Proxy accepts TCP connection but NEVER sends SSH banner (simulating firewall blackhole).
    let proxy = FaultProxy::start(MODE_BLACKHOLE_BEFORE_BANNER);
    let ssh = SshFixture::new_with_extra("omg-fault-bh", proxy.port(), Path::new(DEFAULT_SSH_KEY), &[
        "ConnectTimeout 2",
        "ConnectionAttempts 1",
    ]);

    let server = start_test_server(Some(ssh.config.clone()));
    let (client, rx) = connect_client(&server);
    let (_mon, events) = connect_client(&server);

    let Reply::Session(session, _, local_pane) = request_reply(
        &client,
        &rx,
        Request::CreateSession {
            name: Some("blackhole-banner".into()),
            cwd: None,
            command: None,
        },
    ) else {
        panic!();
    };
    let local_info = wait_pane_state(&events, local_pane, ConnectionState::Ready, Duration::from_secs(10));

    let t0 = Instant::now();
    let Reply::Tab(_, pane) = request_reply(
        &client,
        &rx,
        Request::NewSshTab {
            session,
            after: None,
            host: "omg-fault-bh".into(),
        },
    ) else {
        panic!();
    };
    client.send(ClientMsg::Attach { pane });

    // Wait up to 8s to observe how omgd/ssh handles a TCP blackhole before SSH banner.
    let mut states = Vec::new();
    let deadline = Instant::now() + Duration::from_secs(8);
    let mut exited = None;
    while Instant::now() < deadline {
        if let Some(msg) = try_receive_timeout(&events, Duration::from_millis(200), Some) {
            match msg {
                ServerMsg::Model(m) => {
                    if let Some(p) = m.pane(pane) {
                        assert_ne!(p.context.state, ConnectionState::Ready, "blackholed SSH must never be Ready");
                        if states.last() != Some(&p.context.state) {
                            states.push(p.context.state);
                        }
                    }
                }
                ServerMsg::Event {
                    pane: id,
                    event: PaneEvent::Exited { code },
                } if id == pane => {
                    exited = Some(code);
                    break;
                }
                _ => {}
            }
        }
    }
    eprintln!(
        "TCP blackhole before SSH banner (ConnectTimeout=2, elapsed={:.2}s): proxy_accepted={} states={states:?} exited={exited:?}",
        t0.elapsed().as_secs_f64(),
        proxy.accepted_count()
    );
    assert!(proxy.accepted_count() >= 1, "SSH never connected to FaultProxy");
    // Server must remain responsive and allow closing the blackholed pane without hanging!
    assert_eq!(exec_stdout(&client, &rx, &local_info, &["echo", "unblocked"]), "unblocked");
    let close_t0 = Instant::now();
    let _ = request_reply(&client, &rx, Request::ClosePane { pane });
    assert!(
        close_t0.elapsed() < Duration::from_secs(2),
        "ClosePane on blackholed SSH pane stalled for {:?}",
        close_t0.elapsed()
    );
}

#[test]
#[cfg_attr(not(feature = "cloud-ssh-tests"), ignore = "requires omg-dev isolated-ssh")]
fn fault_silent_blackhole_mid_session_detection_and_recovery() {
    // Silent mid-session TCP freeze (no FIN/RST). The local proxy kernel keeps ACKing,
    // so only SSH-level keepalives can detect it. omgd passes its own
    // `-o ServerAliveInterval=15 -o ServerAliveCountMax=3` on the command line, which
    // takes precedence over the user's ssh_config (2 x 2 here), so detection is ~45-60s.
    require_ssh_target();
    let proxy = FaultProxy::start(MODE_PASS);
    let ssh = SshFixture::new_with_extra("omg-fault-silent", proxy.port(), Path::new(DEFAULT_SSH_KEY), &[
        "ConnectTimeout 3",
        "ServerAliveInterval 2",
        "ServerAliveCountMax 2",
    ]);
    let cleanup = RemoteCleanup::new();
    let tag = unique_suffix();
    let work_dir = format!("/tmp/omg-rel-silent-{tag}");
    cleanup.track_remote_dir(work_dir.clone());

    let server = start_test_server(Some(ssh.config.clone()));
    let (client, rx) = connect_client(&server);
    let (_mon, events) = connect_client(&server);

    let Reply::Session(session, _, _) = request_reply(
        &client,
        &rx,
        Request::CreateSession {
            name: Some("silent-bh".into()),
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
            host: "omg-fault-silent".into(),
        },
    ) else {
        panic!();
    };
    client.send(ClientMsg::Attach { pane });
    let info = wait_pane_state(&events, pane, ConnectionState::Ready, Duration::from_secs(20));
    cleanup.track_pane(&info);
    send_line(&client, pane, &format!("mkdir -p '{work_dir}' && cd '{work_dir}' && echo $$ > '{work_dir}/pid'"));
    let ready = wait_pane_ready_cwd(&events, pane, &work_dir, Duration::from_secs(15));
    let pid_before = wait_marker_file(&client, &rx, &ready, &format!("{work_dir}/pid"), Duration::from_secs(10));

    // Silently blackhole the live TCP socket (NO FIN, NO RST!).
    let bh_t0 = Instant::now();
    proxy.blackhole_mid_session();

    // Must be detected (never stay falsely Ready forever) within omgd's 15s x 3 keepalive budget + slack.
    let reconnecting = wait_pane_state(&events, pane, ConnectionState::Reconnecting, Duration::from_secs(90));
    let detect_secs = bh_t0.elapsed().as_secs_f64();
    eprintln!(
        "Silent mid-session TCP blackhole detected in {detect_secs:.2}s (user ssh_config ServerAliveInterval=2, CountMax=2)"
    );
    assert_eq!(reconnecting.cwd, "");
    // During the undetected window ExecPane must not hang the server: it must time out.
    // (Executed after detection here; the in-window behavior is covered by the probe test.)

    // Resume network -> must recover original PID & cwd.
    proxy.drop_and_refuse();
    thread::sleep(Duration::from_millis(200));
    proxy.resume_pass();

    let recovered = wait_pane_ready_cwd(&events, pane, &work_dir, Duration::from_secs(25));
    send_line(&client, pane, &format!("echo $$ > '{work_dir}/pid_after'"));
    assert_eq!(
        wait_marker_file(&client, &rx, &recovered, &format!("{work_dir}/pid_after"), Duration::from_secs(10)),
        pid_before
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
#[cfg_attr(not(feature = "cloud-ssh-tests"), ignore = "requires omg-dev isolated-ssh")]
fn fault_remote_command_timeout_limits_and_recovery() {
    require_ssh_target();
    let proxy = FaultProxy::start(MODE_PASS);
    let ssh = SshFixture::new("omg-fault-exec", proxy.port());
    let cleanup = RemoteCleanup::new();
    let tag = unique_suffix();
    let work_dir = format!("/tmp/omg-rel-exec-{tag}");
    cleanup.track_remote_dir(work_dir.clone());

    let server = start_test_server(Some(ssh.config.clone()));
    let (client, rx) = connect_client(&server);
    let (_mon, events) = connect_client(&server);

    let Reply::Session(session, _, _) = request_reply(
        &client,
        &rx,
        Request::CreateSession {
            name: Some("exec-timeout".into()),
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
            host: "omg-fault-exec".into(),
        },
    ) else {
        panic!();
    };
    client.send(ClientMsg::Attach { pane });
    let info = wait_pane_state(&events, pane, ConnectionState::Ready, Duration::from_secs(20));
    cleanup.track_pane(&info);
    send_line(&client, pane, &format!("mkdir -p '{work_dir}' && cd '{work_dir}'"));
    let ready = wait_pane_ready_cwd(&events, pane, &work_dir, Duration::from_secs(15));

    // 1. Remote ExecPane timeout (timeout_ms = 500 running sleep 25).
    let pid_file = format!("{work_dir}/slow_exec_pid");
    let t0 = Instant::now();
    let reply = request_reply(
        &client,
        &rx,
        exec_req(
            &ready,
            &["/bin/sh", "-c", &format!("echo $$ > '{pid_file}'; exec sleep 25")],
            500,
        ),
    );
    let elapsed = t0.elapsed();
    assert!(
        matches!(&reply, Reply::Error(msg) if msg.contains("timed out")),
        "expected timeout error, got {reply:?}"
    );
    assert!(
        elapsed < Duration::from_secs(4),
        "timeout took too long: {elapsed:?}"
    );

    // Check empirically whether the remote sleep 25 process was cancelled when exec-local was killed!
    thread::sleep(Duration::from_millis(600));
    if let Ok(pid_str) = direct_remote_ssh(&format!("cat '{pid_file}' 2>/dev/null || true"))
        && let Ok(rpid) = pid_str.trim().parse::<u32>()
    {
        let alive = remote_pid_alive(rpid);
        eprintln!("Remote timed-out ExecPane worker pid={rpid} still_alive_after_600ms={alive}");
        if alive {
            cleanup.track_remote_pid(rpid);
        }
    }

    // 2. Output > 1 MiB limit over remote exec.
    let big = request_reply(
        &client,
        &rx,
        exec_req(&ready, &["/bin/sh", "-c", "head -c 1200000 /dev/zero | tr '\\0' 'A'"], 8000),
    );
    assert!(
        matches!(&big, Reply::Error(msg) if msg.contains("1 MiB")),
        "expected 1 MiB output limit error, got {big:?}"
    );

    // 3. Subsequent normal ExecPane and interactive PTY must still work cleanly!
    assert_eq!(exec_stdout(&client, &rx, &ready, &["echo", "exec-recovered"]), "exec-recovered");
    send_line(&client, pane, &format!("echo INTERACTIVE_OK_{tag}"));
    watch_pane_text(&rx, pane, &format!("INTERACTIVE_OK_{tag}"), Duration::from_secs(5));

    // 4. Concurrency cap (MAX_EXECUTIONS = 16): 17th concurrent command must be rejected, then recover.
    let mut ids = Vec::new();
    for _ in 0..16 {
        ids.push(client.request(exec_req(&ready, &["/bin/sleep", "1.2"], 5000)));
    }
    // Wait briefly so all 16 are registered in State::executions before sending 17th.
    let seventeenth = request_reply(&client, &rx, exec_req(&ready, &["echo", "overflow"], 5000));
    assert!(
        matches!(&seventeenth, Reply::Error(msg) if msg.contains("Too many active pane commands")),
        "expected concurrency cap error, got {seventeenth:?}"
    );
    let mut completed = 0;
    while completed < ids.len() {
        receive_timeout(&rx, Duration::from_secs(10), "16 exec completions", |m| match m {
            ServerMsg::Reply { id, reply } if ids.contains(&id) => {
                assert!(matches!(reply, Reply::Executed { code: 0, .. }), "{reply:?}");
                completed += 1;
                Some(())
            }
            _ => None,
        });
    }
    // After all 16 finish, executions counter must be back to 0 and new commands succeed.
    assert_eq!(exec_stdout(&client, &rx, &ready, &["echo", "after-cap"]), "after-cap");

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
#[ignore = "Reproduces BUG-RR-04: silent TCP partition leaves SSH pane falsely Ready for ~45s+ and user ssh_config ServerAliveInterval cannot shorten it (omgd forces 15s x 3 on the command line)"]
fn repro_bug_silent_partition_falsely_ready_window() {
    require_ssh_target();
    let proxy = FaultProxy::start(MODE_PASS);
    // A user who configured aggressive keepalives (2s x 2 => ~4-6s detection with plain OpenSSH).
    let ssh = SshFixture::new_with_extra("omg-repro-silent", proxy.port(), Path::new(DEFAULT_SSH_KEY), &[
        "ServerAliveInterval 2",
        "ServerAliveCountMax 2",
    ]);
    let cleanup = RemoteCleanup::new();
    let server = start_test_server(Some(ssh.config.clone()));
    let (client, rx) = connect_client(&server);
    let (_mon, events) = connect_client(&server);
    let Reply::Session(session, _, _) = request_reply(&client, &rx, Request::CreateSession {
        name: Some("repro-silent".into()), cwd: None, command: None,
    }) else { panic!() };
    let Reply::Tab(_, pane) = request_reply(&client, &rx, Request::NewSshTab {
        session, after: None, host: "omg-repro-silent".into(),
    }) else { panic!() };
    client.send(ClientMsg::Attach { pane });
    let info = wait_pane_state(&events, pane, ConnectionState::Ready, Duration::from_secs(20));
    cleanup.track_pane(&info);

    let bh_t0 = Instant::now();
    proxy.blackhole_mid_session();
    thread::sleep(Duration::from_secs(8));
    // Plain OpenSSH with this user config would have given up after ~6s.
    let probe_t0 = Instant::now();
    let exec_during = request_reply(&client, &rx, exec_req(&info, &["echo", "during-blackhole"], 3000));
    eprintln!(
        "ExecPane 8s into silent blackhole -> {exec_during:?} after {:.2}s",
        probe_t0.elapsed().as_secs_f64()
    );
    let model_state = wait_model_where(&events, Duration::from_secs(10), "model sample", |m| m.pane(pane).is_some())
        .pane(pane).unwrap().context.state;
    let detected = try_receive_timeout(&events, Duration::from_secs(80), |m| match m {
        ServerMsg::Model(model) => {
            let p = model.pane(pane)?;
            (p.context.state != ConnectionState::Ready).then_some(p.context.state)
        }
        _ => None,
    });
    let detect_secs = bh_t0.elapsed().as_secs_f64();
    eprintln!("Silent blackhole: state at +8s={model_state:?}; first non-Ready={detected:?} at {detect_secs:.2}s");
    assert!(
        model_state != ConnectionState::Ready,
        "BUG-RR-04 reproduced: pane still reported Ready 8s into a silent partition (user ServerAliveInterval=2 x 2 ignored); detection took {detect_secs:.2}s; ExecPane during window -> {exec_during:?}"
    );
}

#[test]
#[cfg_attr(not(feature = "cloud-ssh-tests"), ignore = "requires omg-dev isolated-ssh")]
fn fault_host_key_changed_during_reconnect_characterization() {
    // A *changed* host key (not merely a missing pin) during reconnect.
    // Security invariant (must hold): never Ready, never reaches the impostor host, exec fails closed.
    // Recoverability (characterized): docs/remote-runtime.md says to expect `Attention` + Retry.
    require_ssh_target();
    let proxy = FaultProxy::start(MODE_PASS);
    let ssh = SshFixture::new("omg-fault-hkchg", proxy.port());
    let cleanup = RemoteCleanup::new();
    let tag = unique_suffix();
    let work_dir = format!("/tmp/omg-rel-hkchg-{tag}");
    cleanup.track_remote_dir(work_dir.clone());
    let server = start_test_server(Some(ssh.config.clone()));
    let (client, rx) = connect_client(&server);
    let (_mon, events) = connect_client(&server);
    let Reply::Session(session, _, local_pane) = request_reply(&client, &rx, Request::CreateSession {
        name: Some("hk-changed".into()), cwd: None, command: None,
    }) else { panic!() };
    let local_info = wait_pane_state(&events, local_pane, ConnectionState::Ready, Duration::from_secs(10));
    let Reply::Tab(_, pane) = request_reply(&client, &rx, Request::NewSshTab {
        session, after: None, host: "omg-fault-hkchg".into(),
    }) else { panic!() };
    client.send(ClientMsg::Attach { pane });
    _mon.send(ClientMsg::Attach { pane });
    let info = wait_pane_state(&events, pane, ConnectionState::Ready, Duration::from_secs(20));
    let uuid = cleanup.track_pane(&info);
    send_line(&client, pane, &format!("mkdir -p '{work_dir}' && cd '{work_dir}' && echo $$ > '{work_dir}/pid'"));
    let ready = wait_pane_ready_cwd(&events, pane, &work_dir, Duration::from_secs(15));
    let remote_pid: u32 = wait_marker_file(&client, &rx, &ready, &format!("{work_dir}/pid"), Duration::from_secs(10))
        .parse().unwrap();

    proxy.drop_and_refuse();
    wait_pane_state(&events, pane, ConnectionState::Reconnecting, Duration::from_secs(12));
    ssh.write_mismatched_known_hosts();
    proxy.resume_pass();

    let mut screen = nex_core::emu::Emulator::new(80, 24, 2000);
    let outcome = receive_timeout(&events, Duration::from_secs(25), "host-key-changed outcome", |m| match m {
        ServerMsg::Output { pane: p, data } if p == pane => { screen.feed(&data); None }
        ServerMsg::Model(model) => {
            let p = model.pane(pane)?;
            assert_ne!(p.context.state, ConnectionState::Ready, "changed host key must never be Ready");
            (p.context.state == ConnectionState::Attention).then(|| "Attention".to_string())
        }
        ServerMsg::Event { pane: id, event: PaneEvent::Exited { code } } if id == pane => Some(format!("Exited({code})")),
        _ => None,
    });
    thread::sleep(Duration::from_millis(500));
    let rec = remote_session_record(&uuid);
    let alive = remote_pid_alive(remote_pid);
    let tail: String = screen.text().lines().filter(|l| !l.trim().is_empty()).collect::<Vec<_>>().join(" | ");
    eprintln!(
        "Host key CHANGED during reconnect -> {outcome}; remote UUID {uuid} ended={} remote_pid {remote_pid} alive={alive}; viewer text: {tail:?}",
        rec.as_ref().map(|r| r["ended"].to_string()).unwrap_or_default()
    );
    assert!(matches!(request_reply(&client, &rx, exec_req(&ready, &["pwd"], 3000)), Reply::Error(_)));
    assert_eq!(exec_stdout(&client, &rx, &local_info, &["echo", "local-ok"]), "local-ok");
}

#[test]
#[ignore = "Reproduces BUG-RR-03: host key verification failure (missing OR changed known_hosts) on reconnect exits omgd (255) and nexd immediately destroys the pane instead of pausing in Attention, orphaning the remote PTY"]
fn repro_bug_host_key_failure_on_reconnect_destroys_pane() {
    require_ssh_target();
    let proxy = FaultProxy::start(MODE_PASS);
    let ssh = SshFixture::new("omg-repro-hkchg", proxy.port());
    let cleanup = RemoteCleanup::new();
    let server = start_test_server(Some(ssh.config.clone()));
    let (client, rx) = connect_client(&server);
    let (_mon, events) = connect_client(&server);
    let Reply::Session(session, _, _) = request_reply(&client, &rx, Request::CreateSession {
        name: None, cwd: None, command: None,
    }) else { panic!() };
    let Reply::Tab(_, pane) = request_reply(&client, &rx, Request::NewSshTab {
        session, after: None, host: "omg-repro-hkchg".into(),
    }) else { panic!() };
    client.send(ClientMsg::Attach { pane });
    let info = wait_pane_state(&events, pane, ConnectionState::Ready, Duration::from_secs(20));
    let uuid = cleanup.track_pane(&info);
    proxy.drop_and_refuse();
    wait_pane_state(&events, pane, ConnectionState::Reconnecting, Duration::from_secs(12));
    // Matches omg_real_ssh.rs: remove known_hosts pin while offline -> expected Attention, actual Exited(255) + pane closed!
    std::fs::remove_file(&ssh.known_hosts).unwrap();
    proxy.resume_pass();
    let outcome = receive_timeout(&events, Duration::from_secs(25), "host-key-missing outcome", |m| match m {
        ServerMsg::Model(model) => model.pane(pane)
            .filter(|p| p.context.state == ConnectionState::Attention)
            .map(|_| "Attention".to_string()),
        ServerMsg::Event { pane: id, event: PaneEvent::Exited { code } } if id == pane => Some(format!("Exited({code})")),
        _ => None,
    });
    let rec = remote_session_record(&uuid);
    assert_eq!(
        outcome, "Attention",
        "BUG-RR-03 reproduced: host key verification failure on reconnect -> {outcome} (pane destroyed by pane_exited keep_open=false, RetrySsh impossible); remote session {uuid} left running: {}",
        rec.map(|r| format!("ended={} pid={}", r["ended"], r["pid"])).unwrap_or_default()
    );
}
