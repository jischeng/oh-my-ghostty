//! The Diagnostics window's network trace: every protocol message this
//! client sends or receives, counted and kept in a ring of the last few
//! hundred (direction, kind, pane, size on the wire, time), requests
//! matched with their replies for round-trip times, and per-second
//! throughput. Message bodies are never kept: only names, sizes and times.
//!
//! The store calls [`incoming`], [`outgoing`] and [`request`] on the
//! engine thread; TSX reads it with `Diagnostics.snapshot()`.

use std::collections::{HashMap, VecDeque};
use std::fmt;
use std::sync::{LazyLock, Mutex};

use nsh_core::JsonValue;
use nsh_core::prelude::*;
use nex_core::client::Connection;
use nex_core::proto::{ClientMsg, Reply, Request, ServerMsg};
use serde::ser::{self, Serialize, Serializer};
use serde_json::json;

/// Messages kept for the log.
const RECENT: usize = 500;
/// Requests kept with their replies.
const REQUESTS: usize = 200;
/// Seconds of throughput kept.
const SECONDS: usize = 300;
/// Round-trip times kept per method (for the median and p95).
const RTTS: usize = 200;
/// Requests awaiting a reply that are remembered.
const PENDING: usize = 1000;

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum Dir {
    In,
    Out,
}

impl Dir {
    fn word(self) -> &'static str {
        match self {
            Dir::In => "in",
            Dir::Out => "out",
        }
    }
}

struct Entry {
    seq: u64,
    t: f64,
    dir: Dir,
    kind: &'static str,
    detail: Option<String>,
    pane: Option<u64>,
    bytes: usize,
}

struct Call {
    id: u64,
    sent: f64,
    method: &'static str,
    out_bytes: usize,
    rtt: Option<f64>,
    status: Option<&'static str>,
    error: Option<String>,
    in_bytes: usize,
}

#[derive(Default)]
struct MethodStats {
    count: u64,
    errors: u64,
    bytes_out: u64,
    bytes_in: u64,
    rtts: VecDeque<f64>,
}

#[derive(Clone, Copy, Default)]
struct Second {
    sec: u64,
    in_bytes: u64,
    out_bytes: u64,
    in_count: u64,
    out_count: u64,
}

struct Recorder {
    recording: bool,
    since: f64,
    seq: u64,
    in_count: u64,
    in_bytes: u64,
    out_count: u64,
    out_bytes: u64,
    recent: VecDeque<Entry>,
    kinds: HashMap<(Dir, &'static str), (u64, u64)>,
    methods: HashMap<&'static str, MethodStats>,
    /// Requests in flight, by id: their place in `calls`.
    pending: HashMap<u64, usize>,
    /// Requests, oldest first; `calls_base` is the index of the first.
    calls: VecDeque<Call>,
    calls_base: usize,
    seconds: VecDeque<Second>,
}

impl Recorder {
    fn new() -> Self {
        Recorder {
            recording: true,
            since: now_ms(),
            seq: 0,
            in_count: 0,
            in_bytes: 0,
            out_count: 0,
            out_bytes: 0,
            recent: VecDeque::new(),
            kinds: HashMap::new(),
            methods: HashMap::new(),
            pending: HashMap::new(),
            calls: VecDeque::new(),
            calls_base: 0,
            seconds: VecDeque::new(),
        }
    }

    fn clear(&mut self) {
        let recording = self.recording;
        *self = Recorder::new();
        self.recording = recording;
    }

    fn record(&mut self, dir: Dir, kind: &'static str, detail: Option<String>, pane: Option<u64>, bytes: usize) -> f64 {
        let t = now_ms();
        self.seq += 1;
        match dir {
            Dir::In => {
                self.in_count += 1;
                self.in_bytes += bytes as u64;
            }
            Dir::Out => {
                self.out_count += 1;
                self.out_bytes += bytes as u64;
            }
        }
        let k = self.kinds.entry((dir, kind)).or_default();
        k.0 += 1;
        k.1 += bytes as u64;
        let sec = (t / 1000.0) as u64;
        if self.seconds.back().is_none_or(|s| s.sec != sec) {
            self.seconds.push_back(Second { sec, ..Second::default() });
            while self.seconds.len() > SECONDS {
                self.seconds.pop_front();
            }
        }
        if let Some(s) = self.seconds.back_mut() {
            match dir {
                Dir::In => {
                    s.in_count += 1;
                    s.in_bytes += bytes as u64;
                }
                Dir::Out => {
                    s.out_count += 1;
                    s.out_bytes += bytes as u64;
                }
            }
        }
        self.recent.push_back(Entry { seq: self.seq, t, dir, kind, detail, pane, bytes });
        while self.recent.len() > RECENT {
            self.recent.pop_front();
        }
        t
    }

    fn call(&mut self, index: usize) -> Option<&mut Call> {
        index.checked_sub(self.calls_base).and_then(|i| self.calls.get_mut(i))
    }

    fn snapshot(&self) -> JsonValue {
        let now = now_ms();
        let mut kinds: Vec<_> = self
            .kinds
            .iter()
            .map(|((dir, kind), (count, bytes))| json!({ "dir": dir.word(), "kind": kind, "count": count, "bytes": bytes }))
            .collect();
        kinds.sort_by_key(|k| std::cmp::Reverse(k["bytes"].as_u64().unwrap_or(0)));
        let waiting_by: HashMap<&'static str, u64> = self.pending.values().fold(HashMap::new(), |mut m, &i| {
            if let Some(c) = i.checked_sub(self.calls_base).and_then(|i| self.calls.get(i)) {
                *m.entry(c.method).or_default() += 1;
            }
            m
        });
        let mut methods: Vec<_> = self
            .methods
            .iter()
            .map(|(method, s)| {
                let mut r: Vec<f64> = s.rtts.iter().copied().collect();
                r.sort_by(|a, b| a.total_cmp(b));
                json!({
                    "method": method,
                    "count": s.count,
                    "errors": s.errors,
                    "waiting": waiting_by.get(method).copied().unwrap_or(0),
                    "median": percentile(&r, 0.5),
                    "p95": percentile(&r, 0.95),
                    "max": r.last(),
                    "bytesOut": s.bytes_out,
                    "bytesIn": s.bytes_in,
                })
            })
            .collect();
        methods.sort_by_key(|m| std::cmp::Reverse(m["count"].as_u64().unwrap_or(0)));
        let mut all_rtts: Vec<f64> = self.calls.iter().filter_map(|c| c.rtt).collect();
        all_rtts.sort_by(|a, b| a.total_cmp(b));
        json!({
            "recording": self.recording,
            "since": self.since,
            "now": now,
            "totals": {
                "inCount": self.in_count,
                "inBytes": self.in_bytes,
                "outCount": self.out_count,
                "outBytes": self.out_bytes,
            },
            "waiting": self.pending.len(),
            "rtt": { "median": percentile(&all_rtts, 0.5), "p95": percentile(&all_rtts, 0.95) },
            "kinds": kinds,
            "methods": methods,
            "requests": self.calls.iter().map(|c| json!({
                "id": c.id,
                "sent": c.sent,
                "method": c.method,
                "rtt": c.rtt,
                "status": c.status.unwrap_or("Waiting"),
                "error": c.error,
                "outBytes": c.out_bytes,
                "inBytes": c.in_bytes,
            })).collect::<Vec<_>>(),
            "messages": self.recent.iter().map(|e| json!({
                "seq": e.seq,
                "t": e.t,
                "dir": e.dir.word(),
                "kind": e.kind,
                "detail": e.detail,
                "pane": e.pane,
                "bytes": e.bytes,
            })).collect::<Vec<_>>(),
            "seconds": self.seconds.iter().map(|s| json!({
                "t": s.sec * 1000,
                "inBytes": s.in_bytes,
                "outBytes": s.out_bytes,
                "inCount": s.in_count,
                "outCount": s.out_count,
            })).collect::<Vec<_>>(),
        })
    }
}

fn percentile(sorted: &[f64], q: f64) -> Option<f64> {
    if sorted.is_empty() {
        return None;
    }
    let i = ((sorted.len() - 1) as f64 * q).round() as usize;
    sorted.get(i).copied()
}

static RECORDER: LazyLock<Mutex<Recorder>> = LazyLock::new(|| Mutex::new(Recorder::new()));

fn with<R>(f: impl FnOnce(&mut Recorder) -> R) -> R {
    let mut r = RECORDER.lock().unwrap_or_else(|e| e.into_inner());
    f(&mut r)
}

fn now_ms() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

/// Records a message from the server (the store's `handle_msg`).
pub fn incoming(msg: &ServerMsg) {
    if !with(|r| r.recording) {
        return;
    }
    let m = measure(msg);
    let kind = m.variants[0].unwrap_or("?");
    with(|r| match msg {
        ServerMsg::Reply { id, reply } => {
            let status = m.variants[1];
            let call = r.pending.remove(id);
            let t = now_ms();
            let mut method = None;
            if let Some(i) = call
                && let Some(c) = r.call(i)
            {
                let rtt = t - c.sent;
                c.rtt = Some(rtt);
                c.status = status;
                c.in_bytes = m.bytes;
                if let Reply::Error(e) = reply
                    && c.method != "SubmitPaneInput"
                {
                    // Never retain a server error echoing a submitted prompt.
                    c.error = Some(e.clone());
                }
                let name = c.method;
                method = Some(name);
                let s = r.methods.entry(name).or_default();
                s.bytes_in += m.bytes as u64;
                s.rtts.push_back(rtt);
                while s.rtts.len() > RTTS {
                    s.rtts.pop_front();
                }
                if matches!(reply, Reply::Error(_)) {
                    s.errors += 1;
                }
            }
            let detail = match (method, status) {
                (Some(m), Some(s)) => format!("{m} → {s}"),
                (None, Some(s)) => s.to_owned(),
                _ => String::new(),
            };
            r.record(Dir::In, kind, Some(detail), m.pane, m.bytes);
        }
        ServerMsg::Event { .. } => {
            r.record(Dir::In, kind, m.variants[1].map(str::to_owned), m.pane, m.bytes);
        }
        ServerMsg::Model(model) => {
            let detail = format!("v{} · {} sessions · {} panes", model.version, model.sessions.len(), model.panes.len());
            r.record(Dir::In, kind, Some(detail), None, m.bytes);
        }
        ServerMsg::Snapshot { cols, rows, .. } | ServerMsg::Resized { cols, rows, .. } => {
            r.record(Dir::In, kind, Some(format!("{cols}×{rows}")), m.pane, m.bytes);
        }
        _ => {
            r.record(Dir::In, kind, None, m.pane, m.bytes);
        }
    });
}

/// Records a message to the server (the store's `send`).
pub fn outgoing(msg: &ClientMsg) {
    if !with(|r| r.recording) {
        return;
    }
    let m = measure(msg);
    let kind = m.variants[0].unwrap_or("?");
    let detail = match msg {
        ClientMsg::Resize { cols, rows, .. } => Some(format!("{cols}×{rows}")),
        ClientMsg::ResizeWithCell { cols, rows, cell_width, cell_height, .. } => {
            Some(format!("{cols}×{rows}, cells {cell_width}×{cell_height}"))
        }
        ClientMsg::Request { .. } => m.variants[1].map(str::to_owned),
        _ => None,
    };
    with(|r| r.record(Dir::Out, kind, detail, m.pane, m.bytes));
}

/// Sends `request` on `c` and records it, to be matched with its reply;
/// returns its id (the store's `request`).
pub fn request(c: &Connection, request: Request) -> u64 {
    if !with(|r| r.recording) {
        return c.request(request);
    }
    // Measure by reference. Do not clone the submitted prompt for the trace.
    let mut m = measure(&request);
    let id = c.request(request);
    // The outer ClientMsg::Request adds its one-byte tag and the request ID.
    m.bytes += 1 + varint(id);
    let method = m.variants[0].unwrap_or("?");
    with(|r| {
        let sent = r.record(Dir::Out, "Request", Some(method.to_owned()), m.pane, m.bytes);
        let s = r.methods.entry(method).or_default();
        s.count += 1;
        s.bytes_out += m.bytes as u64;
        r.calls.push_back(Call {
            id,
            sent,
            method,
            out_bytes: m.bytes,
            rtt: None,
            status: None,
            error: None,
            in_bytes: 0,
        });
        let index = r.calls_base + r.calls.len() - 1;
        while r.calls.len() > REQUESTS {
            r.calls.pop_front();
            r.calls_base += 1;
        }
        if r.pending.len() < PENDING {
            r.pending.insert(id, index);
        }
    });
    id
}

/// The client's network trace, for the Diagnostics window.
#[module]
pub struct Diagnostics;

#[module]
impl Diagnostics {
    /// Everything recorded since the last clear: `{ recording, since, now,
    /// totals: { inCount, inBytes, outCount, outBytes }, waiting, rtt: {
    /// median, p95 }, kinds: [{ dir, kind, count, bytes }], methods: [{
    /// method, count, errors, waiting, median, p95, max, bytesOut, bytesIn
    /// }], requests: [{ id, sent, method, rtt, status, error, outBytes,
    /// inBytes }], messages: [{ seq, t, dir, kind, detail, pane, bytes }],
    /// seconds: [{ t, inBytes, outBytes, inCount, outCount }] }`. Times are
    /// milliseconds since the Unix epoch; sizes are bytes on the wire
    /// (frame header included). Message bodies are never kept.
    pub fn snapshot() -> JsonValue {
        with(|r| r.snapshot())
    }

    /// Forgets everything recorded (recording carries on if it was on).
    pub fn clear() {
        with(|r| r.clear());
    }

    /// Starts (`true`) or pauses recording. It is on from launch.
    pub fn set_recording(on: bool) {
        with(|r| r.recording = on);
    }
}

// --- Sizes on the wire -----------------------------------------------------
//
// A frame is a little-endian u32 length and a postcard-encoded message.
// `Measure` walks a message as postcard would encode it, counting bytes,
// and notes the first enum variants it meets (the message kind, then a
// request's method, a reply's kind or an event's) and the first `pane`
// field.

struct Measure {
    bytes: usize,
    variants: [Option<&'static str>; 2],
    seen: usize,
    pane: Option<u64>,
}

fn measure<T: Serialize>(msg: &T) -> Measure {
    let mut m = Measure { bytes: 0, variants: [None, None], seen: 0, pane: None };
    let _ = msg.serialize(&mut m);
    m.bytes += 4;
    m
}

fn varint(v: u64) -> usize {
    if v == 0 { 1 } else { (64 - v.leading_zeros() as usize).div_ceil(7) }
}

fn varint128(v: u128) -> usize {
    if v == 0 { 1 } else { (128 - v.leading_zeros() as usize).div_ceil(7) }
}

fn zigzag(v: i64) -> u64 {
    ((v << 1) ^ (v >> 63)) as u64
}

impl Measure {
    fn variant(&mut self, index: u32, name: &'static str) {
        self.bytes += varint(index as u64);
        if self.seen < 2 {
            self.variants[self.seen] = Some(name);
        }
        self.seen += 1;
    }

    fn field<T: ?Sized + Serialize>(&mut self, key: &'static str, value: &T) -> Result<(), Never> {
        if key == "pane" && self.pane.is_none() {
            self.pane = serde_json::to_value(value).ok().and_then(|v| v.as_u64());
        }
        value.serialize(self)
    }
}

#[derive(Debug)]
struct Never;

impl fmt::Display for Never {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("unmeasurable")
    }
}

impl std::error::Error for Never {}

impl ser::Error for Never {
    fn custom<T: fmt::Display>(_: T) -> Self {
        Never
    }
}

type Done = Result<(), Never>;

impl<'a> Serializer for &'a mut Measure {
    type Ok = ();
    type Error = Never;
    type SerializeSeq = Self;
    type SerializeTuple = Self;
    type SerializeTupleStruct = Self;
    type SerializeTupleVariant = Self;
    type SerializeMap = Self;
    type SerializeStruct = Self;
    type SerializeStructVariant = Self;

    fn is_human_readable(&self) -> bool {
        false
    }
    fn serialize_bool(self, _: bool) -> Done {
        self.bytes += 1;
        Ok(())
    }
    fn serialize_i8(self, _: i8) -> Done {
        self.bytes += 1;
        Ok(())
    }
    fn serialize_i16(self, v: i16) -> Done {
        self.bytes += varint(zigzag(v as i64));
        Ok(())
    }
    fn serialize_i32(self, v: i32) -> Done {
        self.bytes += varint(zigzag(v as i64));
        Ok(())
    }
    fn serialize_i64(self, v: i64) -> Done {
        self.bytes += varint(zigzag(v));
        Ok(())
    }
    fn serialize_i128(self, v: i128) -> Done {
        self.bytes += varint128(((v << 1) ^ (v >> 127)) as u128);
        Ok(())
    }
    fn serialize_u8(self, _: u8) -> Done {
        self.bytes += 1;
        Ok(())
    }
    fn serialize_u16(self, v: u16) -> Done {
        self.bytes += varint(v as u64);
        Ok(())
    }
    fn serialize_u32(self, v: u32) -> Done {
        self.bytes += varint(v as u64);
        Ok(())
    }
    fn serialize_u64(self, v: u64) -> Done {
        self.bytes += varint(v);
        Ok(())
    }
    fn serialize_u128(self, v: u128) -> Done {
        self.bytes += varint128(v);
        Ok(())
    }
    fn serialize_f32(self, _: f32) -> Done {
        self.bytes += 4;
        Ok(())
    }
    fn serialize_f64(self, _: f64) -> Done {
        self.bytes += 8;
        Ok(())
    }
    fn serialize_char(self, v: char) -> Done {
        self.bytes += 1 + v.len_utf8();
        Ok(())
    }
    fn serialize_str(self, v: &str) -> Done {
        self.bytes += varint(v.len() as u64) + v.len();
        Ok(())
    }
    fn serialize_bytes(self, v: &[u8]) -> Done {
        self.bytes += varint(v.len() as u64) + v.len();
        Ok(())
    }
    fn serialize_none(self) -> Done {
        self.bytes += 1;
        Ok(())
    }
    fn serialize_some<T: ?Sized + Serialize>(self, v: &T) -> Done {
        self.bytes += 1;
        v.serialize(self)
    }
    fn serialize_unit(self) -> Done {
        Ok(())
    }
    fn serialize_unit_struct(self, _: &'static str) -> Done {
        Ok(())
    }
    fn serialize_unit_variant(self, _: &'static str, index: u32, name: &'static str) -> Done {
        self.variant(index, name);
        Ok(())
    }
    fn serialize_newtype_struct<T: ?Sized + Serialize>(self, _: &'static str, v: &T) -> Done {
        v.serialize(self)
    }
    fn serialize_newtype_variant<T: ?Sized + Serialize>(self, _: &'static str, index: u32, name: &'static str, v: &T) -> Done {
        self.variant(index, name);
        v.serialize(self)
    }
    fn serialize_seq(self, len: Option<usize>) -> Result<Self, Never> {
        self.bytes += varint(len.unwrap_or(0) as u64);
        Ok(self)
    }
    fn serialize_tuple(self, _: usize) -> Result<Self, Never> {
        Ok(self)
    }
    fn serialize_tuple_struct(self, _: &'static str, _: usize) -> Result<Self, Never> {
        Ok(self)
    }
    fn serialize_tuple_variant(self, _: &'static str, index: u32, name: &'static str, _: usize) -> Result<Self, Never> {
        self.variant(index, name);
        Ok(self)
    }
    fn serialize_map(self, len: Option<usize>) -> Result<Self, Never> {
        self.bytes += varint(len.unwrap_or(0) as u64);
        Ok(self)
    }
    fn serialize_struct(self, _: &'static str, _: usize) -> Result<Self, Never> {
        Ok(self)
    }
    fn serialize_struct_variant(self, _: &'static str, index: u32, name: &'static str, _: usize) -> Result<Self, Never> {
        self.variant(index, name);
        Ok(self)
    }
}

impl ser::SerializeSeq for &mut Measure {
    type Ok = ();
    type Error = Never;
    fn serialize_element<T: ?Sized + Serialize>(&mut self, v: &T) -> Done {
        v.serialize(&mut **self)
    }
    fn end(self) -> Done {
        Ok(())
    }
}

impl ser::SerializeTuple for &mut Measure {
    type Ok = ();
    type Error = Never;
    fn serialize_element<T: ?Sized + Serialize>(&mut self, v: &T) -> Done {
        v.serialize(&mut **self)
    }
    fn end(self) -> Done {
        Ok(())
    }
}

impl ser::SerializeTupleStruct for &mut Measure {
    type Ok = ();
    type Error = Never;
    fn serialize_field<T: ?Sized + Serialize>(&mut self, v: &T) -> Done {
        v.serialize(&mut **self)
    }
    fn end(self) -> Done {
        Ok(())
    }
}

impl ser::SerializeTupleVariant for &mut Measure {
    type Ok = ();
    type Error = Never;
    fn serialize_field<T: ?Sized + Serialize>(&mut self, v: &T) -> Done {
        v.serialize(&mut **self)
    }
    fn end(self) -> Done {
        Ok(())
    }
}

impl ser::SerializeMap for &mut Measure {
    type Ok = ();
    type Error = Never;
    fn serialize_key<T: ?Sized + Serialize>(&mut self, k: &T) -> Done {
        k.serialize(&mut **self)
    }
    fn serialize_value<T: ?Sized + Serialize>(&mut self, v: &T) -> Done {
        v.serialize(&mut **self)
    }
    fn end(self) -> Done {
        Ok(())
    }
}

impl ser::SerializeStruct for &mut Measure {
    type Ok = ();
    type Error = Never;
    fn serialize_field<T: ?Sized + Serialize>(&mut self, key: &'static str, v: &T) -> Done {
        self.field(key, v)
    }
    fn end(self) -> Done {
        Ok(())
    }
}

impl ser::SerializeStructVariant for &mut Measure {
    type Ok = ();
    type Error = Never;
    fn serialize_field<T: ?Sized + Serialize>(&mut self, key: &'static str, v: &T) -> Done {
        self.field(key, v)
    }
    fn end(self) -> Done {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use nex_core::proto::{PaneEvent, ServerMsg};

    fn wire<T: Serialize>(msg: &T) -> usize {
        postcard_len(msg) + 4
    }

    // nex-core writes frames with postcard; compare against its writer.
    fn postcard_len<T: Serialize>(msg: &T) -> usize {
        let mut buf = Vec::new();
        nex_core::proto::write_frame(&mut buf, msg).unwrap();
        buf.len() - 4
    }

    #[test]
    fn checked_input_trace_retains_only_metadata_even_if_an_error_echoes_the_text() {
        use nex_core::proto::{InputResult, PaneSubmission};
        use nex_core::server::{self, ServerConfig};

        let server = server::start(ServerConfig {
            publish_endpoint: false,
            initial_session: false,
            ..ServerConfig::default()
        }).unwrap();
        let client = Connection::connect(server.address(), server.token(), "trace-test", |_| {}).unwrap();
        let prompt = "private-dialogue-中文";
        let op = Request::SubmitPaneInput(PaneSubmission {
            pane: 312,
            client: client.client_id,
            generation: "private-target".into(),
            foreground_pid: Some(321),
            auto_agent: None,
            text: prompt.into(),
        });
        for reply in [Reply::PaneInput(InputResult::Sent), Reply::Error(prompt.into())] {
            let id = request(&client, op.clone());
            let msg = ClientMsg::Request { id, request: op.clone() };
            assert!(!format!("{msg:?}").contains(prompt));
            let trace = with(|r| r.snapshot());
            let call = trace["requests"].as_array().unwrap().last().unwrap();
            assert_eq!(call["method"], "SubmitPaneInput");
            assert_eq!(call["outBytes"], wire(&msg));
            assert_eq!(trace["messages"].as_array().unwrap().last().unwrap()["pane"], 312);
            incoming(&ServerMsg::Reply { id, reply });
            let snapshot = with(|r| r.snapshot()).to_string();
            assert!(!snapshot.contains(prompt));
            assert!(!snapshot.contains("private-target"));
        }
        server.shutdown();
    }

    #[test]
    fn sizes_match_the_wire() {
        let msgs = [
            ServerMsg::Output { pane: 300, data: vec![b'x'; 1000] },
            ServerMsg::Event { pane: 2, event: PaneEvent::Notify { title: Some("hi".into()), body: "body".into() } },
            ServerMsg::Reply { id: 7, reply: Reply::Tab(1, 2) },
            ServerMsg::Model(Default::default()),
        ];
        for msg in &msgs {
            assert_eq!(measure(msg).bytes, wire(msg));
        }
        let m = measure(&msgs[1]);
        assert_eq!(m.variants, [Some("Event"), Some("Notify")]);
        assert_eq!(m.pane, Some(2));
        let req = ClientMsg::Request { id: 1, request: Request::ClosePane { pane: 9 } };
        let m = measure(&req);
        assert_eq!(m.bytes, wire(&req));
        assert_eq!(m.variants, [Some("Request"), Some("ClosePane")]);
        assert_eq!(m.pane, Some(9));
    }
}
