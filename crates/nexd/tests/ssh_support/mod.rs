use nex_core::{
    client::{ClientEvent, Connection},
    emu::Emulator,
    proto::{PaneEvent, PaneId, Reply, Request, ServerMsg},
    server::ServerHandle,
};
use std::{
    sync::mpsc::{Receiver, channel},
    time::{Duration, Instant},
};

pub struct Server(pub ServerHandle);
impl Drop for Server {
    fn drop(&mut self) {
        self.0.shutdown();
    }
}

pub fn client(server: &Server) -> (Connection, Receiver<ServerMsg>) {
    let (tx, rx) = channel();
    let conn = Connection::connect(server.0.address(), server.0.token(), "test", move |e| {
        if let ClientEvent::Message(msg) = e {
            let _ = tx.send(msg);
        }
    })
    .unwrap();
    (conn, rx)
}

pub fn receive<T>(rx: &Receiver<ServerMsg>, mut select: impl FnMut(ServerMsg) -> Option<T>) -> T {
    let deadline = Instant::now() + Duration::from_secs(12);
    loop {
        let msg = rx
            .recv_timeout(deadline.saturating_duration_since(Instant::now()))
            .expect("server event");
        if let Some(value) = select(msg) {
            return value;
        }
    }
}

pub fn request(client: &Connection, rx: &Receiver<ServerMsg>, op: Request) -> Reply {
    let wanted = client.request(op);
    receive(rx, |m| match m {
        ServerMsg::Reply { id, reply } if id == wanted => Some(reply),
        _ => None,
    })
}

pub fn watch(rx: &Receiver<ServerMsg>, pane: PaneId, marker: &str) {
    let mut screen = Emulator::new(80, 24, 100);
    receive(rx, |m| {
        match m {
            ServerMsg::Snapshot { pane: p, data, .. } if p == pane => {
                screen = Emulator::from_snapshot(&data, 100).unwrap()
            }
            ServerMsg::Output { pane: p, data } if p == pane => screen.feed(&data),
            ServerMsg::Event {
                pane: p,
                event: PaneEvent::Exited { code },
            } if p == pane => panic!("viewer exited ({code}) before {marker}: {}", screen.text()),
            _ => {}
        }
        screen.text().contains(marker).then_some(())
    });
}
