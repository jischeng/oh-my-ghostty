//! Contract tests validating that Rust constants, types, and codec match
//! `control-protocol/schema/*.json` and `control-protocol/schema/fixtures/frames.json`.

use std::collections::BTreeSet;
use std::fs;
use std::path::PathBuf;

use control_protocol::{
    decode_frame, encode_line, schema, AgentActivityState, CancelParams, ClientByeParams,
    ClientHelloParams, ClientReadyParams, ClientWelcomeResult, EventNotificationParams,
    EventsOverflowParams, EventsSubscribeParams, EventsSubscribeResult, LineFramer, RpcFrame,
    RpcId, ALL_CAPABILITIES, ALL_ERROR_CODES, ALL_METHODS, ALL_TOPICS, COALESCEABLE_TOPICS,
    JSONRPC_VERSION, MAX_FRAME_BYTES, MAX_PENDING_EVENTS, MAX_READ_BYTES, PROTOCOL_VERSION_V1,
    PROTOCOL_VERSION_V2, SEND_QUEUE_HARD_LIMIT_BYTES, SEND_QUEUE_MAX_BYTES,
};
use serde::Deserialize;

#[derive(Deserialize)]
struct FixturesDoc {
    schema_version: u32,
    valid_frames: Vec<ValidFrameFixture>,
    invalid_frames: Vec<InvalidFrameFixture>,
}

#[derive(Deserialize)]
struct ValidFrameFixture {
    name: String,
    kind: String,
    #[serde(default)]
    id_number: Option<i64>,
    #[serde(default)]
    id_string: Option<String>,
    #[serde(default)]
    method: Option<String>,
    #[serde(default)]
    is_error: Option<bool>,
    #[serde(default)]
    error_code: Option<i64>,
    ndjson: String,
}

#[derive(Deserialize)]
struct InvalidFrameFixture {
    name: String,
    #[serde(default)]
    raw_line: Option<String>,
    #[serde(default)]
    oversize_bytes: Option<usize>,
    expected_error_kind: String,
    #[serde(default)]
    expected_error_code: Option<i64>,
}

fn fixtures_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("schema/fixtures/frames.json")
}

#[test]
fn schema_matches_rust_constants() {
    let proto = schema::load_protocol_schema();
    assert_eq!(proto.jsonrpc_version, JSONRPC_VERSION);
    assert_eq!(proto.min_protocol_version, PROTOCOL_VERSION_V1);
    assert_eq!(proto.max_protocol_version, PROTOCOL_VERSION_V2);
    assert_eq!(proto.protocol_version, PROTOCOL_VERSION_V2);
    assert_eq!(proto.limits.max_frame_bytes, MAX_FRAME_BYTES);
    assert_eq!(proto.limits.max_read_bytes, MAX_READ_BYTES);
    assert_eq!(proto.limits.max_pending_events, MAX_PENDING_EVENTS);
    assert_eq!(proto.limits.send_queue_max_bytes, SEND_QUEUE_MAX_BYTES);
    assert_eq!(
        proto.limits.send_queue_hard_limit_bytes,
        SEND_QUEUE_HARD_LIMIT_BYTES
    );

    // Verify all 5 AgentActivityState values deserialize cleanly.
    for state in &proto.agent_activity_states {
        let parsed: AgentActivityState =
            serde_json::from_str(&format!("\"{state}\"")).expect("valid AgentActivityState");
        let serialized = serde_json::to_string(&parsed).unwrap();
        assert_eq!(serialized, format!("\"{state}\""));
    }

    let methods = schema::load_methods_schema();
    let schema_methods: BTreeSet<&str> = methods.methods.iter().map(|m| m.name.as_str()).collect();
    let rust_methods: BTreeSet<&str> = ALL_METHODS.iter().copied().collect();
    assert_eq!(
        schema_methods, rust_methods,
        "methods.json drifted from Rust"
    );

    let events = schema::load_events_schema();
    let schema_topics: BTreeSet<&str> = events.topics.iter().map(|t| t.topic.as_str()).collect();
    let rust_topics: BTreeSet<&str> = ALL_TOPICS.iter().copied().collect();
    assert_eq!(schema_topics, rust_topics, "events.json drifted from Rust");

    let schema_coalesce: BTreeSet<&str> = events
        .topics
        .iter()
        .filter(|t| t.coalesceable)
        .map(|t| t.topic.as_str())
        .collect();
    let rust_coalesce: BTreeSet<&str> = COALESCEABLE_TOPICS.iter().copied().collect();
    assert_eq!(
        schema_coalesce, rust_coalesce,
        "coalesceable topics drifted from Rust"
    );

    let caps = schema::load_capabilities_schema();
    let schema_caps: BTreeSet<&str> = caps.capabilities.iter().map(|c| c.name.as_str()).collect();
    let rust_caps: BTreeSet<&str> = ALL_CAPABILITIES.iter().copied().collect();
    assert_eq!(
        schema_caps, rust_caps,
        "capabilities.json drifted from Rust"
    );

    let errors = schema::load_errors_schema();
    let schema_errors: BTreeSet<i64> = errors.errors.iter().map(|e| e.code).collect();
    let rust_errors: BTreeSet<i64> = ALL_ERROR_CODES.iter().copied().collect();
    assert_eq!(schema_errors, rust_errors, "errors.json drifted from Rust");
}

#[test]
fn shared_contract_fixtures_decode_and_validate() {
    let raw = fs::read_to_string(fixtures_path()).expect("read frames.json");
    let doc: FixturesDoc = serde_json::from_str(&raw).expect("parse frames.json");
    assert_eq!(doc.schema_version, 1);
    assert!(!doc.valid_frames.is_empty());
    assert!(!doc.invalid_frames.is_empty());

    for fixture in &doc.valid_frames {
        let mut framer = LineFramer::default();
        let mut line_bytes = fixture.ndjson.as_bytes().to_vec();
        line_bytes.push(b'\n');
        let lines = framer
            .append(&line_bytes)
            .unwrap_or_else(|e| panic!("framer failed on {}: {e}", fixture.name));
        assert_eq!(lines.len(), 1, "expected 1 frame for {}", fixture.name);

        let frame = decode_frame(&lines[0])
            .unwrap_or_else(|e| panic!("decode_frame failed on {}: {e}", fixture.name));

        match (&fixture.kind[..], &frame) {
            ("request", RpcFrame::Request(req)) => {
                assert_eq!(Some(req.method.as_str()), fixture.method.as_deref());
                if let Some(n) = fixture.id_number {
                    assert_eq!(req.id, RpcId::Number(n), "{}", fixture.name);
                }
                if let Some(ref s) = fixture.id_string {
                    assert_eq!(req.id, RpcId::String(s.clone()), "{}", fixture.name);
                }
                // Strongly-typed DTO checks for v2 methods
                if req.method == "client.hello" {
                    let params: ClientHelloParams =
                        serde_json::from_value(req.params.clone().unwrap()).unwrap();
                    assert_eq!(params.protocol.min, 2);
                    assert_eq!(params.protocol.max, 2);
                } else if req.method == "client.ready" {
                    let params: ClientReadyParams =
                        serde_json::from_value(req.params.clone().unwrap()).unwrap();
                    assert_eq!(params.generation, 3);
                } else if req.method == "client.bye" {
                    let params: ClientByeParams =
                        serde_json::from_value(req.params.clone().unwrap()).unwrap();
                    assert_eq!(params.reason.as_deref(), Some("shutdown"));
                } else if req.method == "events.subscribe" {
                    let params: EventsSubscribeParams =
                        serde_json::from_value(req.params.clone().unwrap()).unwrap();
                    assert!(params.snapshot);
                    assert_eq!(params.topics.len(), 3);
                }
            }
            ("notification", RpcFrame::Notification(notif)) => {
                assert_eq!(Some(notif.method.as_str()), fixture.method.as_deref());
                if notif.method == "$/cancel" {
                    let params: CancelParams =
                        serde_json::from_value(notif.params.clone().unwrap()).unwrap();
                    assert_eq!(params.id, RpcId::Number(7));
                } else if notif.method == "event" {
                    let params: EventNotificationParams =
                        serde_json::from_value(notif.params.clone().unwrap()).unwrap();
                    assert_eq!(params.seq, 121);
                    assert_eq!(params.topic, "pane.title_changed");
                } else if notif.method == "events.overflow" {
                    let params: EventsOverflowParams =
                        serde_json::from_value(notif.params.clone().unwrap()).unwrap();
                    assert_eq!(params.dropped, 42);
                    assert_eq!(params.last_seq, 500);
                }
            }
            ("response", RpcFrame::Response(resp)) => {
                if let Some(n) = fixture.id_number {
                    assert_eq!(resp.id, Some(RpcId::Number(n)), "{}", fixture.name);
                }
                if let Some(ref s) = fixture.id_string {
                    assert_eq!(resp.id, Some(RpcId::String(s.clone())), "{}", fixture.name);
                }
                if fixture.is_error == Some(true) {
                    let err = resp.error.as_ref().expect("expected error response");
                    assert_eq!(Some(err.code), fixture.error_code, "{}", fixture.name);
                } else {
                    let res = resp.result.as_ref().expect("expected success response");
                    if fixture.name == "v2_client_hello_welcome_response" {
                        let welcome: ClientWelcomeResult =
                            serde_json::from_value(res.clone()).unwrap();
                        assert_eq!(welcome.protocol, 2);
                        assert_eq!(welcome.principal.kind, "user");
                        assert_eq!(welcome.limits.max_frame_bytes, MAX_FRAME_BYTES);
                    } else if fixture.name == "v2_events_subscribe_response" {
                        let sub: EventsSubscribeResult =
                            serde_json::from_value(res.clone()).unwrap();
                        assert_eq!(sub.subscription, "s1");
                        assert_eq!(sub.seq, 120);
                    }
                }
            }
            (expected, actual) => {
                panic!(
                    "fixture {} expected kind {expected}, got {actual:?}",
                    fixture.name
                );
            }
        }

        // Round-trip encode -> decode must preserve equality.
        let encoded = encode_line(&frame).expect("re-encode");
        let decoded_again = decode_frame(&encoded).expect("re-decode");
        assert_eq!(
            decoded_again, frame,
            "round-trip mismatch on {}",
            fixture.name
        );
    }

    for fixture in &doc.invalid_frames {
        let bytes = if let Some(size) = fixture.oversize_bytes {
            vec![b' '; size]
        } else {
            fixture
                .raw_line
                .as_ref()
                .expect("raw_line or oversize_bytes")
                .as_bytes()
                .to_vec()
        };

        let err = decode_frame(&bytes).expect_err(&format!(
            "expected decode_frame to fail for {}",
            fixture.name
        ));
        assert_eq!(
            err.error_kind(),
            fixture.expected_error_kind,
            "error kind mismatch on {}",
            fixture.name
        );
        if let Some(expected_code) = fixture.expected_error_code {
            assert_eq!(
                err.error_code(),
                Some(expected_code),
                "error code mismatch on {}",
                fixture.name
            );
        }

        if fixture.oversize_bytes.is_some() {
            let mut framer = LineFramer::default();
            let mut with_nl = bytes;
            with_nl.push(b'\n');
            let framer_err = framer
                .append(&with_nl)
                .expect_err("LineFramer must reject oversize frame");
            assert_eq!(framer_err.error_kind(), "frame_too_large");
        }
    }
}

#[derive(Deserialize)]
struct KeysFixturesDoc {
    schema_version: u32,
    valid_specs: Vec<ValidKeySpecFixture>,
    invalid_specs: Vec<InvalidKeySpecFixture>,
}

#[derive(Deserialize)]
struct ValidKeySpecFixture {
    name: String,
    input: String,
    canonical: String,
    kind: String,
    #[serde(default)]
    mode: Option<String>,
    chords: Vec<ExpectedChordFixture>,
}

#[derive(Deserialize)]
struct ExpectedChordFixture {
    modifiers: Vec<String>,
    key_kind: String,
    key: String,
    canonical: String,
}

#[derive(Deserialize)]
struct InvalidKeySpecFixture {
    name: String,
    input: String,
    expected_error_kind: String,
}

fn key_fixtures_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("schema/fixtures/keys.json")
}

#[test]
fn shared_key_notation_fixtures_decode_and_canonicalize() {
    let raw = fs::read_to_string(key_fixtures_path()).expect("read keys.json");
    let doc: KeysFixturesDoc = serde_json::from_str(&raw).expect("parse keys.json");
    assert_eq!(doc.schema_version, 1);
    assert!(!doc.valid_specs.is_empty());
    assert!(!doc.invalid_specs.is_empty());

    for fixture in &doc.valid_specs {
        let parsed = control_protocol::KeyBindingSpec::parse(&fixture.input).unwrap_or_else(|e| {
            panic!(
                "failed to parse `{}` ({}): {e}",
                fixture.input, fixture.name
            )
        });
        assert_eq!(
            parsed.canonical(),
            fixture.canonical,
            "canonical mismatch on {}",
            fixture.name
        );
        assert_eq!(
            parsed.kind().as_str(),
            fixture.kind,
            "kind mismatch on {}",
            fixture.name
        );
        assert_eq!(
            parsed.mode, fixture.mode,
            "mode mismatch on {}",
            fixture.name
        );
        assert_eq!(
            parsed.chords.len(),
            fixture.chords.len(),
            "chord count mismatch on {}",
            fixture.name
        );
        for (actual, expected) in parsed.chords.iter().zip(fixture.chords.iter()) {
            let actual_mods: Vec<&str> = actual.modifiers.iter().map(|m| m.as_str()).collect();
            let expected_mods: Vec<&str> = expected.modifiers.iter().map(String::as_str).collect();
            assert_eq!(actual_mods, expected_mods, "modifiers on {}", fixture.name);
            assert_eq!(
                actual.key.kind_str(),
                expected.key_kind,
                "key_kind on {}",
                fixture.name
            );
            assert_eq!(
                actual.key.value_str(),
                expected.key,
                "key value on {}",
                fixture.name
            );
            assert_eq!(
                actual.canonical(),
                expected.canonical,
                "chord canonical on {}",
                fixture.name
            );
        }

        // Re-parsing the canonical string must be idempotent.
        let reparsed = control_protocol::KeyBindingSpec::parse(&parsed.canonical())
            .expect("canonical must reparse");
        assert_eq!(reparsed, parsed, "round-trip mismatch on {}", fixture.name);
    }

    for fixture in &doc.invalid_specs {
        let err = control_protocol::KeyBindingSpec::parse(&fixture.input).expect_err(&format!(
            "expected parse failure on `{}` ({})",
            fixture.input, fixture.name
        ));
        assert_eq!(
            err.error_kind(),
            fixture.expected_error_kind,
            "error_kind mismatch on {}",
            fixture.name
        );
    }
}
