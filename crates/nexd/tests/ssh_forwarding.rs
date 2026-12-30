//! Only connect to a disposable loopback echo server on omg-ssh-test.
#![cfg(unix)]
#[path = "remote_reliability_support.rs"]
mod support;
use nex_core::proto::{
    ClientMsg, ConnectionState, ForwardInfo, PortAction, Reply, Request, ServerMsg, read_frame,
    write_frame,
};
use std::{
    io::{BufRead, BufReader, BufWriter, Read, Write},
    net::{TcpListener, TcpStream},
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant},
};
use support::*;
const WAIT: Duration = Duration::from_secs(20);
struct Echo(Child);
impl Drop for Echo {
    fn drop(&mut self) {
        drop(self.0.stdin.take());
        let _ = self.0.wait();
    }
}
fn echo_server() -> (Echo, u16) {
    let mut child = Command::new("/usr/bin/ssh")
        .args([
            "-T",
            "-o",
            "BatchMode=yes",
            "omg-ssh-test",
            r#"python3 -u -c '
import socketserver, threading, sys
class Echo(socketserver.StreamRequestHandler):
    def handle(self):
        for line in self.rfile:
            if line == b"bulk\n":
                self.wfile.write(bytes(range(256)) * 1024)
                return
            self.wfile.write(b"remote:"+line)
server=socketserver.ThreadingTCPServer(("127.0.0.1",0), Echo)
server.daemon_threads=True
print(server.server_address[1])
threading.Thread(target=server.serve_forever,daemon=True).start()
sys.stdin.read()
server.shutdown()
server.server_close()
'"#,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut out = String::new();
    BufReader::new(child.stdout.take().unwrap())
        .read_line(&mut out)
        .unwrap();
    (Echo(child), out.trim().parse().unwrap())
}
fn data(local: u16) -> TcpStream {
    let mut socket = TcpStream::connect(("127.0.0.1", local)).unwrap();
    socket
        .set_read_timeout(Some(Duration::from_secs(12)))
        .unwrap();
    socket.write_all(b"only-through-SSH\n").unwrap();
    let mut result = String::new();
    BufReader::new(&socket).read_line(&mut result).unwrap();
    assert_eq!(result, "remote:only-through-SSH\n");
    socket
}
#[track_caller]
fn closed(port: u16) {
    let deadline = Instant::now() + Duration::from_secs(5);
    while TcpListener::bind(("127.0.0.1", port)).is_err() {
        assert!(
            Instant::now() < deadline,
            "listener {port} was not released"
        );
        thread::sleep(Duration::from_millis(50));
    }
}
fn only(reply: Reply) -> ForwardInfo {
    let Reply::PortForwards(items) = reply else {
        panic!("{reply:?}")
    };
    assert_eq!(items.len(), 1);
    items[0].clone()
}
#[test]
#[cfg_attr(not(feature = "cloud-ssh-tests"), ignore = "requires omg-dev isolated-ssh")]
fn loopback_only_checked_routes_close_on_owner_exit_disconnect_and_pane_close() {
    require_ssh_target();
    let (_echo, remote) = echo_server();
    let proxy = FaultProxy::start(MODE_PASS);
    let ssh = SshFixture::new("omg-forward", proxy.port());
    let cleanup = RemoteCleanup::new();
    let srv = start_test_server(Some(ssh.config.clone()));
    let (c, rx) = connect_client(&srv);
    let Reply::Session(session, _, local_pane) = request_reply(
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
    let (other, events) = connect_client(&srv);
    c.send(ClientMsg::Attach { pane: local_pane });
    let p = wait_pane_state(&events, local_pane, ConnectionState::Ready, WAIT);
    let open = PortAction::Open { local: 0, remote };
    let local_request = Request::PortForward {
        pane: local_pane,
        generation: p.context.generation,
        action: open.clone(),
    };
    assert!(matches!(
        request_reply(&c, &rx, local_request),
        Reply::Error(_)
    ));
    let Reply::Tab(_, pane) = request_reply(
        &c,
        &rx,
        Request::NewSshTab {
            session,
            host: "omg-forward".into(),
            after: None,
        },
    ) else {
        panic!()
    };
    c.send(ClientMsg::Attach { pane });
    let p = wait_pane_state(&rx, pane, ConnectionState::Ready, WAIT);
    cleanup.track_pane(&p);
    let request = |action| Request::PortForward {
        pane,
        generation: p.context.generation.clone(),
        action,
    };
    assert!(matches!(
        request_reply(&other, &events, request(open.clone())),
        Reply::Error(_)
    ));
    other.send(ClientMsg::Attach { pane });
    let busy = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    for (local, r) in [
        (busy.local_addr().unwrap().port(), remote),
        (0, 0),
        (80, remote),
    ] {
        assert!(matches!(
            request_reply(&c, &rx, request(PortAction::Open { local, remote: r })),
            Reply::Error(_)
        ));
    }
    let forwarded = only(request_reply(&c, &rx, request(open.clone())));
    assert!(forwarded.local > 0);
    assert_eq!(forwarded.remote, remote);
    let mut stream = data(forwarded.local);
    let _second = data(forwarded.local);
    let mut bulk = TcpStream::connect(("127.0.0.1", forwarded.local)).unwrap();
    bulk.set_read_timeout(Some(Duration::from_secs(12)))
        .unwrap();
    bulk.write_all(b"bulk\n").unwrap();
    let mut bytes = Vec::new();
    bulk.read_to_end(&mut bytes).unwrap();
    assert_eq!(bytes.len(), 256 * 1024);
    assert!(bytes.iter().enumerate().all(|(i, b)| i as u8 == *b));
    assert!(only(request_reply(&c, &rx, request(PortAction::List))).connections >= 1);
    assert!(matches!(
        request_reply(&c, &rx, request(open.clone())),
        Reply::Error(_)
    ));
    let close = PortAction::Close { id: forwarded.id };
    assert_eq!(
        request_reply(&other, &events, request(PortAction::List)),
        Reply::PortForwards(vec![])
    );
    assert!(matches!(
        request_reply(&other, &events, request(close.clone())),
        Reply::Error(_)
    ));
    assert_eq!(
        request_reply(&c, &rx, request(close)),
        Reply::PortForwards(vec![])
    );
    closed(forwarded.local);
    assert!(!matches!(stream.read(&mut [0;1]),Ok(n) if n>0));

    let owned = only(request_reply(&other, &events, request(open.clone())));
    drop(other);
    closed(owned.local);
    let bound = only(request_reply(&c, &rx, request(open.clone())));
    let _before = data(bound.local);
    proxy.drop_and_refuse();
    wait_pane_state(&rx, pane, ConnectionState::Reconnecting, WAIT);
    closed(bound.local);
    proxy.resume_pass();
    let back = wait_pane_state(&rx, pane, ConnectionState::Ready, WAIT);
    assert_ne!(back.context.generation, p.context.generation);
    assert!(matches!(
        request_reply(&c, &rx, request(open.clone())),
        Reply::Error(_)
    ));
    let fresh = |action| Request::PortForward {
        pane,
        generation: back.context.generation.clone(),
        action,
    };
    assert_eq!(
        request_reply(&c, &rx, fresh(PortAction::List)),
        Reply::PortForwards(vec![])
    );
    let last = only(request_reply(&c, &rx, fresh(open)));
    assert_eq!(
        request_reply(&c, &rx, Request::ClosePane { pane }),
        Reply::Ok
    );
    closed(last.local);
}

#[test]
fn protocol_ten_remains_connected_but_cannot_open_a_forward() {
    let s = start_test_server(None);
    let conn = TcpStream::connect(s.0.address()).unwrap();
    conn.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let mut r = BufReader::new(conn.try_clone().unwrap());
    let mut w = BufWriter::new(conn);
    write_frame(
        &mut w,
        &ClientMsg::Hello {
            protocol: 10,
            token: s.0.token().into(),
            client_name: "p10".into(),
        },
    )
    .unwrap();
    assert!(matches!(
        read_frame::<_, ServerMsg>(&mut r).unwrap(),
        Some(ServerMsg::Welcome { .. })
    ));
    assert!(matches!(
        read_frame::<_, ServerMsg>(&mut r).unwrap(),
        Some(ServerMsg::Model(_))
    ));
    write_frame(
        &mut w,
        &ClientMsg::Request {
            id: 1,
            request: Request::PortForward {
                pane: 1,
                generation: "old".into(),
                action: PortAction::Open {
                    local: 0,
                    remote: 3000,
                },
            },
        },
    )
    .unwrap();
    assert!(
        matches!(read_frame::<_,ServerMsg>(&mut r).unwrap(),Some(ServerMsg::Reply{reply:Reply::Error(ref msg),..}) if msg.contains("protocol 11"))
    );
    write_frame(&mut w, &ClientMsg::Ping { nonce: 42 }).unwrap();
    assert!(matches!(
        read_frame::<_, ServerMsg>(&mut r).unwrap(),
        Some(ServerMsg::Pong { nonce: 42 })
    ));
}
