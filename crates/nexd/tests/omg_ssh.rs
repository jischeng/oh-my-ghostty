//! Real Nex server and PTYs. The optional transport fixture substitutes only
//! SSH with an omgd bridge on a private socket, never a user's live server.
#![cfg(unix)]
mod ssh_support;
use nex_core::{
    proto::{ClientMsg, PaneEvent, Reply, Request, ServerMsg},
    server::{self, ServerConfig},
};
use ssh_support::*;
use std::{
    env, fs,
    os::unix::fs::PermissionsExt,
    path::Path,
    process::{Child, Command},
    time::{Duration, Instant},
};

struct Guard(Child);
impl Drop for Guard {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn script(path: &Path, text: &str) {
    fs::write(path, text).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
}

#[test]
#[ignore = "set OMG_TEST_OMGD to a compatible omgd binary"]
fn local_and_omgd_tabs_share_a_nex_session() {
    let helper = fs::canonicalize(env::var_os("OMG_TEST_OMGD").expect("OMG_TEST_OMGD")).unwrap();
    let temp = tempfile::Builder::new()
        .prefix("omg-test-")
        .tempdir_in("/tmp")
        .unwrap();
    let root = temp.path();
    let host = root.join("host");
    fs::create_dir(&host).unwrap();
    fs::set_permissions(&host, fs::Permissions::from_mode(0o700)).unwrap();
    fs::write(host.join("policy.json"), "{}").unwrap();
    fs::write(root.join("revision"), "123abc").unwrap();
    // Reaching the second read requires the same shell to survive the transport loss.
    let shell = format!(
        r#"stty -echo
echo REMOTE_READY
read -r word
[ "$word" = ping ] || exit 8
echo PONG_OK
while [ ! -e "{}/reconnected" ]; do sleep .05; done
echo REMOTE_RESTORED
read -r word
[ "$word" = quit ] || exit 9
exit 7"#,
        root.display()
    );
    let _host = Guard(
        Command::new(&helper)
            .arg("host")
            .arg(&host)
            .args(["--", "/bin/sh", "-c", &shell])
            .env("HOME", root)
            .spawn()
            .unwrap(),
    );
    let deadline = Instant::now() + Duration::from_secs(5);
    while !host.join("host.sock").exists() {
        assert!(Instant::now() < deadline, "waiting for test host");
        std::thread::sleep(Duration::from_millis(25));
    }
    // No ssh client is executed. Verify the production handoff, then have
    // the real relay speak to the isolated host via a local bridge.
    script(
        &root.join("omgd"),
        r#"#!/usr/bin/env python3
import os,sys,json
args=sys.argv[1:]
if args[0]=='connect':
    p=args[2]
    cfg=json.load(open(p))
    assert cfg['auto_install'] is False and cfg['arguments'][-1]=='fixture'
    assert cfg['executable']=='/usr/bin/ssh'
    cfg['executable']=os.environ['OMG_RUNTIME_DIR']+'/transport'
    with open(p,'w') as f: json.dump(cfg,f)
elif args[0]!='handoff': sys.exit(1)
os.execv(os.environ['OMG_TEST_OMGD'],['omgd',*args])
"#,
    );
    script(
        &root.join("transport"),
        r#"#!/usr/bin/env python3
import os, sys, time, subprocess
from pathlib import Path
root = Path(os.environ['OMG_RUNTIME_DIR'])
bridge = [os.environ['OMG_TEST_OMGD'], 'bridge', str(root / 'host/host.sock')]
sys.stdout.buffer.write(b'R')
sys.stdout.buffer.flush()
if (root / 'cut').exists():
    (root / 'reconnected').touch()
    os.execv(bridge[0], bridge)
child = subprocess.Popen(bridge)
while child.poll() is None and not (root / 'cut').exists():
    time.sleep(.02)
if child.poll() is None:
    child.terminate()
child.wait()
"#,
    );
    let server = Server(
        server::start(ServerConfig {
            initial_session: false,
            publish_endpoint: false,
            ..Default::default()
        })
        .unwrap(),
    );
    let (a, rx) = client(&server);
    let Reply::Session(sid, _, local) = request(
        &a,
        &rx,
        Request::CreateSession {
            name: Some("work".into()),
            cwd: None,
            command: Some(vec!["/bin/cat".into()]),
        },
    ) else {
        panic!()
    };
    let Reply::Tab(_, remote) = request(
        &a,
        &rx,
        Request::NewTab {
            session: sid,
            after: None,
            cwd: None,
            command: Some(vec![
                "/usr/bin/env".into(),
                format!("OMG_RUNTIME_DIR={}", root.display()),
                format!("OMG_TEST_OMGD={}", helper.display()),
                env!("CARGO_BIN_EXE_nexd").into(),
                "omg-ssh".into(),
                "fixture".into(),
            ]),
        },
    ) else {
        panic!()
    };
    a.send(ClientMsg::Attach { pane: remote });
    watch(&rx, remote, "REMOTE_READY");
    let (b, rx2) = client(&server);
    b.send(ClientMsg::Attach { pane: remote });
    watch(&rx2, remote, "REMOTE_READY");
    b.send(ClientMsg::Input {
        pane: remote,
        data: b"ping\r".to_vec(),
    });
    watch(&rx2, remote, "PONG_OK");
    fs::write(root.join("cut"), "").unwrap();
    watch(&rx2, remote, "REMOTE_RESTORED");
    b.send(ClientMsg::Input {
        pane: remote,
        data: b"quit\r".to_vec(),
    });
    let code = receive(&rx2, |event| match event {
        ServerMsg::Event {
            pane,
            event: PaneEvent::Exited { code },
        } if pane == remote => Some(code),
        _ => None,
    });
    assert_eq!(code, 7);
    a.send(ClientMsg::Attach { pane: local });
    a.send(ClientMsg::Input {
        pane: local,
        data: b"LOCAL_ALIVE\r".to_vec(),
    });
    watch(&rx, local, "LOCAL_ALIVE");
}
