use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::path::Path;
use std::rc::Rc;
use std::time::Duration;

use control_protocol::{
    decode_frame, encode_line, error_code, method, CancelParams, LineFramer, RpcError, RpcFrame,
    RpcId, RpcNotification, RpcRequest, RpcResponse, MAX_FRAME_BYTES,
};
use serde_json::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;
use tokio::sync::{mpsc, oneshot, watch};

pub const DEFAULT_PING_INTERVAL: Duration = Duration::from_secs(10);
pub const DEFAULT_PING_TIMEOUT: Duration = Duration::from_secs(45);

#[derive(Debug, Clone)]
pub struct PeerConfig {
    pub ping_interval: Duration,
    pub ping_timeout: Duration,
}

impl Default for PeerConfig {
    fn default() -> Self {
        Self {
            ping_interval: DEFAULT_PING_INTERVAL,
            ping_timeout: DEFAULT_PING_TIMEOUT,
        }
    }
}

#[derive(Debug)]
pub enum IncomingMessage {
    Request(RpcRequest),
    Notification(RpcNotification),
    Disconnected(String),
}

struct PeerInner {
    next_id: Cell<i64>,
    pending: RefCell<HashMap<RpcId, oneshot::Sender<Result<Value, RpcError>>>>,
    outbound_tx: mpsc::UnboundedSender<Vec<u8>>,
    closed_tx: watch::Sender<bool>,
    closed: watch::Receiver<bool>,
}

/// Single-threaded (LocalSet) bidirectional JSON-RPC 2.0 peer over a UnixStream.
#[derive(Clone)]
pub struct RpcPeer {
    inner: Rc<PeerInner>,
}

impl RpcPeer {
    pub async fn connect(
        socket_path: &Path,
        config: PeerConfig,
    ) -> Result<(Self, mpsc::UnboundedReceiver<IncomingMessage>), String> {
        let stream = UnixStream::connect(socket_path)
            .await
            .map_err(|e| format!("failed to connect to {}: {e}", socket_path.display()))?;
        Ok(Self::from_stream(stream, config))
    }

    pub fn from_stream(
        stream: UnixStream,
        config: PeerConfig,
    ) -> (Self, mpsc::UnboundedReceiver<IncomingMessage>) {
        let (read_half, mut write_half) = stream.into_split();
        let (outbound_tx, mut outbound_rx) = mpsc::unbounded_channel::<Vec<u8>>();
        let (incoming_tx, incoming_rx) = mpsc::unbounded_channel::<IncomingMessage>();
        let (closed_tx, closed_rx) = watch::channel(false);

        let inner = Rc::new(PeerInner {
            next_id: Cell::new(1),
            pending: RefCell::new(HashMap::new()),
            outbound_tx,
            closed_tx: closed_tx.clone(),
            closed: closed_rx,
        });

        let peer = Self {
            inner: inner.clone(),
        };

        // Writer task
        let closed_tx_writer = closed_tx.clone();
        let mut closed_rx_writer = inner.closed.clone();
        let incoming_tx_writer = incoming_tx.clone();
        let inner_writer = inner.clone();
        tokio::task::spawn_local(async move {
            loop {
                tokio::select! {
                    msg = outbound_rx.recv() => {
                        let Some(bytes) = msg else { break; };
                        if let Err(err) = write_half.write_all(&bytes).await {
                            fail_all_pending(&inner_writer, &format!("write failed: {err}"));
                            let _ = closed_tx_writer.send(true);
                            let _ = incoming_tx_writer
                                .send(IncomingMessage::Disconnected(format!("write failed: {err}")));
                            return;
                        }
                    }
                    _ = closed_rx_writer.changed() => {
                        if *closed_rx_writer.borrow() {
                            break;
                        }
                    }
                }
            }
            let _ = write_half.shutdown().await;
        });

        // Reader task
        let inner_reader = inner.clone();
        let closed_tx_reader = closed_tx.clone();
        let incoming_tx_reader = incoming_tx.clone();
        tokio::task::spawn_local(async move {
            let mut reader = read_half;
            let mut framer = LineFramer::new(MAX_FRAME_BYTES);
            let mut buf = vec![0u8; 8192];

            loop {
                match reader.read(&mut buf).await {
                    Ok(0) => {
                        fail_all_pending(&inner_reader, "connection closed by peer");
                        let _ = closed_tx_reader.send(true);
                        let _ = incoming_tx_reader.send(IncomingMessage::Disconnected(
                            "connection closed by peer".to_owned(),
                        ));
                        return;
                    }
                    Ok(n) => {
                        let lines = match framer.append(&buf[..n]) {
                            Ok(lines) => lines,
                            Err(err) => {
                                let msg = format!("framing error: {err}");
                                fail_all_pending(&inner_reader, &msg);
                                let _ = closed_tx_reader.send(true);
                                let _ = incoming_tx_reader.send(IncomingMessage::Disconnected(msg));
                                return;
                            }
                        };

                        for line in lines {
                            match decode_frame(&line) {
                                Ok(RpcFrame::Response(resp)) => {
                                    if let Some(id) = resp.id {
                                        if let Some(tx) =
                                            inner_reader.pending.borrow_mut().remove(&id)
                                        {
                                            let outcome = match (resp.result, resp.error) {
                                                (Some(val), None) => Ok(val),
                                                (None, Some(err)) => Err(err),
                                                _ => Err(RpcError::invalid_request(
                                                    "malformed JSON-RPC response",
                                                )),
                                            };
                                            let _ = tx.send(outcome);
                                        }
                                    }
                                }
                                Ok(RpcFrame::Request(req)) => {
                                    let _ = incoming_tx_reader.send(IncomingMessage::Request(req));
                                }
                                Ok(RpcFrame::Notification(notif)) => {
                                    let _ = incoming_tx_reader
                                        .send(IncomingMessage::Notification(notif));
                                }
                                Err(err) => {
                                    // Malformed frame: log and continue unless framing limit exceeded
                                    eprintln!("[omg-lua] ignoring malformed frame: {err}");
                                }
                            }
                        }
                    }
                    Err(err) => {
                        let msg = format!("read error: {err}");
                        fail_all_pending(&inner_reader, &msg);
                        let _ = closed_tx_reader.send(true);
                        let _ = incoming_tx_reader.send(IncomingMessage::Disconnected(msg));
                        return;
                    }
                }
            }
        });

        // Heartbeat task: ping every `ping_interval`, disconnect if no response within `ping_timeout`
        let peer_hb = peer.clone();
        let closed_tx_hb = closed_tx;
        let incoming_tx_hb = incoming_tx;
        let inner_hb = inner;
        tokio::task::spawn_local(async move {
            let mut closed_rx = peer_hb.inner.closed.clone();
            loop {
                tokio::select! {
                    _ = tokio::time::sleep(config.ping_interval) => {}
                    _ = closed_rx.changed() => {
                        if *closed_rx.borrow() {
                            return;
                        }
                    }
                }
                if *closed_rx.borrow() {
                    return;
                }
                let ping_fut = peer_hb.call(method::PING, None);
                match tokio::time::timeout(config.ping_timeout, ping_fut).await {
                    Ok(Ok(_)) => {}
                    Ok(Err(err)) => {
                        // Host responded with an error (e.g. disconnected or protocol error).
                        // Only treat transport-level disconnect as fatal.
                        if err.code == error_code::UNAVAILABLE {
                            let _ = closed_tx_hb.send(true);
                            return;
                        }
                    }
                    Err(_) => {
                        let msg = format!(
                            "heartbeat ping timed out after {}s",
                            config.ping_timeout.as_secs()
                        );
                        fail_all_pending(&inner_hb, &msg);
                        let _ = closed_tx_hb.send(true);
                        let _ = incoming_tx_hb.send(IncomingMessage::Disconnected(msg));
                        return;
                    }
                }
            }
        });

        (peer, incoming_rx)
    }

    pub fn is_closed(&self) -> bool {
        *self.inner.closed.borrow()
    }

    pub fn close(&self) {
        let _ = self.inner.closed_tx.send(true);
        fail_all_pending(&self.inner, "connection closed");
    }

    fn alloc_id(&self) -> RpcId {
        let id = self.inner.next_id.get();
        self.inner.next_id.set(id + 1);
        RpcId::Number(id)
    }

    fn send_frame(&self, frame: &RpcFrame) -> Result<(), RpcError> {
        let bytes = encode_line(frame)
            .map_err(|e| RpcError::new(error_code::INVALID_REQUEST, e.to_string()))?;
        self.inner
            .outbound_tx
            .send(bytes)
            .map_err(|_| RpcError::new(error_code::UNAVAILABLE, "control connection is closed"))
    }

    pub async fn call(&self, method_name: &str, params: Option<Value>) -> Result<Value, RpcError> {
        let (req_id, rx) = self.start_call(method_name, params)?;
        match rx.await {
            Ok(res) => res,
            Err(_) => {
                self.inner.pending.borrow_mut().remove(&req_id);
                Err(RpcError::new(
                    error_code::UNAVAILABLE,
                    "control connection closed while awaiting response",
                ))
            }
        }
    }

    /// Starts an outbound RPC call and returns `(request_id, response_receiver)` so the caller
    /// can select on cancellation and send `$/cancel` if aborted.
    pub fn start_call(
        &self,
        method_name: &str,
        params: Option<Value>,
    ) -> Result<(RpcId, oneshot::Receiver<Result<Value, RpcError>>), RpcError> {
        let id = self.alloc_id();
        let (tx, rx) = oneshot::channel();
        self.inner.pending.borrow_mut().insert(id.clone(), tx);
        let req = RpcFrame::Request(RpcRequest::with_id(id.clone(), method_name, params));
        if let Err(err) = self.send_frame(&req) {
            self.inner.pending.borrow_mut().remove(&id);
            return Err(err);
        }
        Ok((id, rx))
    }

    pub fn cancel_outbound(&self, id: RpcId) {
        self.inner.pending.borrow_mut().remove(&id);
        let params = serde_json::to_value(CancelParams { id }).ok();
        let _ = self.notify(method::CANCEL, params);
    }

    pub fn notify(&self, method_name: &str, params: Option<Value>) -> Result<(), RpcError> {
        let frame = RpcFrame::Notification(RpcNotification::new(method_name, params));
        self.send_frame(&frame)
    }

    pub fn reply(&self, id: RpcId, result: Value) -> Result<(), RpcError> {
        let frame = RpcFrame::Response(RpcResponse::success(id, result));
        self.send_frame(&frame)
    }

    pub fn reply_error(&self, id: Option<RpcId>, error: RpcError) -> Result<(), RpcError> {
        let frame = RpcFrame::Response(RpcResponse::failure(id, error));
        self.send_frame(&frame)
    }
}

fn fail_all_pending(inner: &PeerInner, reason: &str) {
    let mut pending = inner.pending.borrow_mut();
    for (_, tx) in pending.drain() {
        let _ = tx.send(Err(RpcError::new(error_code::UNAVAILABLE, reason)));
    }
}

/// Spawns a background parent-PID watcher that triggers `tx` if the parent process exits.
pub fn spawn_parent_exit_watch(initial_ppid: u32) -> oneshot::Receiver<()> {
    let (tx, rx) = oneshot::channel();
    tokio::task::spawn_local(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(1));
        loop {
            interval.tick().await;
            let current = current_ppid();
            if current != initial_ppid || current <= 1 {
                let _ = tx.send(());
                return;
            }
        }
    });
    rx
}

pub fn current_ppid() -> u32 {
    // SAFETY: `getppid` is a standard POSIX syscall with no preconditions.
    unsafe { libc::getppid() as u32 }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tokio::net::UnixListener;

    #[tokio::test]
    async fn bidirectional_rpc_and_cancel() {
        let local = tokio::task::LocalSet::new();
        local
            .run_until(async {
                let dir =
                    std::env::temp_dir().join(format!("omg-lua-transport-{}", std::process::id()));
                let _ = std::fs::remove_dir_all(&dir);
                std::fs::create_dir_all(&dir).unwrap();
                let sock = dir.join("test.sock");
                let listener = UnixListener::bind(&sock).unwrap();

                let server_task = tokio::task::spawn_local(async move {
                    let (stream, _) = listener.accept().await.unwrap();
                    let (server_peer, mut rx) = RpcPeer::from_stream(
                        stream,
                        PeerConfig {
                            ping_interval: Duration::from_secs(60),
                            ping_timeout: Duration::from_secs(60),
                        },
                    );
                    while let Some(msg) = rx.recv().await {
                        match msg {
                            IncomingMessage::Request(req) if req.method == "echo" => {
                                server_peer
                                    .reply(req.id, req.params.unwrap_or(json!({})))
                                    .unwrap();
                                // Also send a server->client request
                                let resp = server_peer
                                    .call("action.invoke", Some(json!({"name": "hi"})))
                                    .await
                                    .unwrap();
                                assert_eq!(resp, json!({"ok": true}));
                                break;
                            }
                            _ => {}
                        }
                    }
                });

                let (client_peer, mut client_rx) = RpcPeer::connect(
                    &sock,
                    PeerConfig {
                        ping_interval: Duration::from_secs(60),
                        ping_timeout: Duration::from_secs(60),
                    },
                )
                .await
                .unwrap();

                let client_responder = {
                    let p = client_peer.clone();
                    tokio::task::spawn_local(async move {
                        while let Some(msg) = client_rx.recv().await {
                            if let IncomingMessage::Request(req) = msg {
                                assert_eq!(req.method, "action.invoke");
                                p.reply(req.id, json!({"ok": true})).unwrap();
                                break;
                            }
                        }
                    })
                };

                let echoed = client_peer
                    .call("echo", Some(json!({"v": 7})))
                    .await
                    .unwrap();
                assert_eq!(echoed, json!({"v": 7}));

                client_responder.await.unwrap();
                server_task.await.unwrap();
                let _ = std::fs::remove_dir_all(&dir);
            })
            .await;
    }

    #[tokio::test]
    async fn heartbeat_timeout_disconnects_peer() {
        let local = tokio::task::LocalSet::new();
        local
            .run_until(async {
                let (client_stream, _server_stream) = UnixStream::pair().unwrap();
                let (peer, mut rx) = RpcPeer::from_stream(
                    client_stream,
                    PeerConfig {
                        ping_interval: Duration::from_millis(30),
                        ping_timeout: Duration::from_millis(50),
                    },
                );
                let msg = tokio::time::timeout(Duration::from_secs(2), rx.recv())
                    .await
                    .expect("should disconnect on ping timeout")
                    .unwrap();
                match msg {
                    IncomingMessage::Disconnected(reason) => {
                        assert!(reason.contains("timed out"), "unexpected reason: {reason}");
                    }
                    other => panic!("expected Disconnected, got {other:?}"),
                }
                assert!(peer.is_closed());
            })
            .await;
    }
}
