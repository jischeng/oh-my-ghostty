//! Cloud-only PTY integration. The proxy interrupts this test's own SSH
//! stream, never the shared SSH target, network or other agents' sessions.
#![cfg(target_os = "linux")]
mod ssh_support;

use nex_core::{
    proto::{
        ClientMsg, ConnectionState, InputResult, PaneInfo, PaneLocation, PaneSubmission, Reply,
        Request, ServerMsg, SplitDirection,
    },
    server::{self, ServerConfig},
};
use ssh_support::*;
use std::{fs, path::Path, sync::mpsc::Receiver};

const HOST: &str = "omg-ssh-test";

// The SSH alias, key selection and pinned host remain the container's.
fn private_proxy(dir: &Path) -> std::path::PathBuf {
    let proxy = dir.join("proxy.py");
    fs::write(
        &proxy,
        r#"
import os, select, socket
from pathlib import Path

offline = Path(__file__).with_name("offline")
if offline.exists():
    raise SystemExit(1)
with socket.create_connection(("omg-ssh-target", 22), timeout=3) as target:
    while not offline.exists():
        for src in select.select([0, target], [], [], 0.025)[0]:
            if src == 0:
                data = os.read(0, 65536)
                if not data:
                    raise SystemExit(0)
                target.sendall(data)
            else:
                data = target.recv(65536)
                if not data:
                    raise SystemExit(0)
                while data:
                    data = data[os.write(1, data):]
"#,
    )
    .unwrap();
    let config = dir.join("config");
    fs::write(&config, format!(
        "Host {HOST}\n StrictHostKeyChecking yes\n ProxyCommand /usr/bin/python3 {}\n Include ~/.ssh/config\n",
        proxy.display()
    )).unwrap();
    config
}

fn observe(
    rx: &Receiver<ServerMsg>,
    pane: u64,
    state: ConnectionState,
    password: Option<bool>,
) -> PaneInfo {
    receive(rx, |msg| {
        let ServerMsg::Model(model) = msg else {
            return None;
        };
        let p = model.pane(pane)?;
        (p.context.state == state
            && p.password_input == password
            && (state != ConnectionState::Ready || !p.cwd.is_empty()))
        .then(|| p.clone())
    })
}

#[test]
#[ignore = "Use omg-dev exec in the Cloud development container"]
fn checked_input_is_bound_to_one_live_ssh_attachment() {
    use InputResult::*;
    assert_eq!(
        std::env::var("HOME").unwrap(),
        "/home/chengjisheng/omg-dev/home"
    );
    let dir = tempfile::tempdir().unwrap();
    let mut config = ServerConfig {
        publish_endpoint: false,
        initial_session: false,
        shell: Some(vec!["/bin/cat".into()]),
        ..Default::default()
    };
    config.remote.ssh_config = Some(private_proxy(dir.path()));
    let server = Server(server::start(config).unwrap());
    let (client, rx) = client(&server);
    let (_monitor, models) = ssh_support::client(&server);
    let (viewer, events) = ssh_support::client(&server);
    let call = |op| request(&client, &rx, op);
    let Reply::Session(session, _, _) = call(Request::CreateSession {
        name: None,
        cwd: None,
        command: None,
    }) else {
        panic!()
    };
    let Reply::Tab(_, pane) = call(Request::NewSshTab {
        session,
        host: HOST.into(),
        after: None,
    }) else {
        panic!()
    };
    client.send(ClientMsg::Attach { pane });
    viewer.send(ClientMsg::Attach { pane });
    let original = observe(&models, pane, ConnectionState::Ready, Some(false));
    assert!(matches!(&original.context.location, PaneLocation::Ssh { host, .. } if host == HOST));
    assert_eq!(original.foreground_pid, None);
    let submit = |target: &PaneInfo, text: &str, automatic: bool| {
        let op = Request::SubmitPaneInput(PaneSubmission {
            pane: target.id,
            client: client.client_id,
            generation: target.context.generation.clone(),
            foreground_pid: target.foreground_pid,
            auto_agent: automatic.then(|| "codex".to_string()),
            text: text.into(),
        });
        let Reply::PaneInput(result) = call(op) else {
            panic!()
        };
        result
    };
    // The shell-local variable and PID survive only on this interactive PTY.
    assert_eq!(
        submit(&original, "OMG_REPLAY=bad", true),
        AgentNotForeground
    );
    assert_eq!(
        submit(
            &original,
            "OMG_ORIGINAL=$$\nprintf 'MULTILINE_%s\\n' '中文'",
            false
        ),
        Sent
    );
    watch(&events, pane, "MULTILINE_中文");
    assert_eq!(
        submit(
            &original,
            "stty -echo; read -r answer; stty echo; printf 'TYPED_%s\\n' \"$answer\"",
            false
        ),
        Sent
    );
    observe(&models, pane, ConnectionState::Ready, Some(true));
    assert_eq!(submit(&original, "discard", false), PasswordInput);
    client.send(ClientMsg::Input {
        pane,
        data: b"manual\r".to_vec(),
    });
    watch(&events, pane, "TYPED_manual");
    observe(&models, pane, ConnectionState::Ready, Some(false));

    let offline = dir.path().join("offline");
    fs::write(&offline, "").unwrap();
    observe(&models, pane, ConnectionState::Reconnecting, None);
    assert_eq!(
        submit(&original, "OMG_REPLAY=offline", false),
        TargetMismatch
    );
    let Reply::Pane(local) = call(Request::SplitLocal {
        pane,
        direction: SplitDirection::Right,
        share: None,
    }) else {
        panic!()
    };
    client.send(ClientMsg::Attach { pane: local });
    viewer.send(ClientMsg::Attach { pane: local });
    let local_target = observe(&models, local, ConnectionState::Ready, Some(false));
    assert_eq!(local_target.context.location, PaneLocation::Local);
    assert_eq!(submit(&local_target, "LOCAL_INPUT", false), Sent);
    watch(&events, local, "LOCAL_INPUT");

    fs::remove_file(&offline).unwrap();
    let next = observe(&models, pane, ConnectionState::Ready, Some(false));
    assert_eq!(next.context.location, original.context.location);
    assert_ne!(next.context.generation, original.context.generation);
    assert_eq!(submit(&next, "OMG_REPLAY=unfocused", false), TargetMismatch);
    assert_eq!(call(Request::FocusPane { pane }), Reply::Ok);
    assert_eq!(submit(&original, "OMG_REPLAY=stale", false), TargetMismatch);
    assert_eq!(
        submit(
            &next,
            r#"[ "$OMG_ORIGINAL" = "$$" ] && [ -z "$OMG_REPLAY" ] && printf 'NO_%s\n' REPLAY"#,
            false
        ),
        Sent
    );
    watch(&events, pane, "NO_REPLAY");
    client.send(ClientMsg::Input {
        pane,
        data: b"exit 0\r".to_vec(),
    });
    receive(&events, |msg| match msg {
        ServerMsg::Event {
            pane: p,
            event: nex_core::proto::PaneEvent::Exited { code: 0 },
        } if p == pane => Some(()),
        _ => None,
    });
}
