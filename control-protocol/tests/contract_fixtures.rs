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

#[test]
fn phase3_inspector_node_and_slot_dtos_round_trip_and_validate() {
    use control_protocol::{
        InspectorActionRole, InspectorFieldItem, InspectorListItem, InspectorNode,
        InspectorRowAction, InspectorTextStyle, InspectorTextTone, QuickInputInsertParams,
        SlotInspectorActionParams, SlotInspectorRegisterParams, SlotInspectorUnregisterParams,
        SlotInspectorUpdateParams, SlotInspectorVisibilityParams, SlotStatusClearParams,
        SlotStatusSetParams, SlotTabClearParams, SlotTabDecorateParams, SlotTabMenuParams,
        TabMenuItem, INSPECTOR_MAX_DEPTH, INSPECTOR_MAX_NODES, INSPECTOR_MAX_TEXT_BYTES,
    };
    use serde_json::json;

    let tree = InspectorNode::Section {
        title: Some("Ports".to_owned()),
        collapsible: true,
        collapsed: false,
        children: vec![
            InspectorNode::Text {
                text: "Active listeners".to_owned(),
                style: InspectorTextStyle::Headline,
                tone: InspectorTextTone::Accent,
            },
            InspectorNode::Markdown {
                markdown: "**Listening** on `127.0.0.1`".to_owned(),
            },
            InspectorNode::Fields {
                items: vec![InspectorFieldItem {
                    id: Some("host".to_owned()),
                    label: "Host".to_owned(),
                    value: "localhost".to_owned(),
                    monospaced: true,
                }],
            },
            InspectorNode::List {
                items: vec![InspectorListItem {
                    id: "3000".to_owned(),
                    title: "localhost:3000".to_owned(),
                    subtitle: Some("node".to_owned()),
                    icon: Some("network".to_owned()),
                    badge: Some("TCP".to_owned()),
                    action: Some("select".to_owned()),
                    actions: vec![
                        InspectorRowAction {
                            id: "open".to_owned(),
                            title: "Open".to_owned(),
                            icon: Some("arrow.up.right".to_owned()),
                            role: InspectorActionRole::Default,
                            payload: None,
                        },
                        InspectorRowAction {
                            id: "kill".to_owned(),
                            title: "Kill".to_owned(),
                            icon: None,
                            role: InspectorActionRole::Destructive,
                            payload: Some(json!({ "signal": "SIGTERM" })),
                        },
                    ],
                }],
            },
            InspectorNode::Button {
                title: "Refresh".to_owned(),
                action: "refresh".to_owned(),
                icon: Some("arrow.clockwise".to_owned()),
                role: InspectorActionRole::Primary,
                disabled: false,
                payload: None,
            },
            InspectorNode::Toggle {
                title: "Auto-refresh".to_owned(),
                value: true,
                action: "toggle_auto".to_owned(),
                disabled: false,
            },
            InspectorNode::Progress {
                label: Some("Scanning".to_owned()),
                value: Some(0.5),
                total: Some(1.0),
            },
            InspectorNode::Separator,
            InspectorNode::Empty {
                title: "Nothing else".to_owned(),
                message: Some("All clear".to_owned()),
                icon: Some("checkmark".to_owned()),
            },
        ],
    };

    tree.validate().expect("valid inspector node tree");
    let encoded = serde_json::to_value(&tree).unwrap();
    assert_eq!(encoded["kind"], "section");
    assert_eq!(encoded["children"][0]["kind"], "text");
    assert_eq!(encoded["children"][0]["style"], "headline");
    assert_eq!(encoded["children"][0]["tone"], "accent");
    assert_eq!(encoded["children"][7]["kind"], "separator");
    let decoded: InspectorNode = serde_json::from_value(encoded).unwrap();
    assert_eq!(decoded, tree);

    // Bounds validation: text too long
    let long_text = InspectorNode::Text {
        text: "a".repeat(INSPECTOR_MAX_TEXT_BYTES + 1),
        style: InspectorTextStyle::Body,
        tone: InspectorTextTone::Default,
    };
    assert!(long_text.validate().is_err());

    // Bounds validation: depth exceeded
    let mut deep = InspectorNode::Separator;
    for _ in 0..INSPECTOR_MAX_DEPTH {
        deep = InspectorNode::Section {
            title: None,
            collapsible: false,
            collapsed: false,
            children: vec![deep],
        };
    }
    assert!(deep.validate().is_err());

    // Bounds validation: node count exceeded
    let too_many = InspectorNode::Section {
        title: None,
        collapsible: false,
        collapsed: false,
        children: (0..INSPECTOR_MAX_NODES)
            .map(|_| InspectorNode::Separator)
            .collect(),
    };
    assert!(too_many.validate().is_err());

    // Round-trip all Phase 3 slot & quick_input DTOs
    let reg = SlotInspectorRegisterParams {
        id: "ports".to_owned(),
        title: "Ports".to_owned(),
        icon: Some("network".to_owned()),
        preferred_width: Some(320.0),
        minimum_width: Some(200.0),
        generation: Some(2),
    };
    assert_eq!(
        serde_json::from_value::<SlotInspectorRegisterParams>(serde_json::to_value(&reg).unwrap())
            .unwrap(),
        reg
    );

    let unreg = SlotInspectorUnregisterParams {
        id: "ports".to_owned(),
    };
    assert_eq!(
        serde_json::from_value::<SlotInspectorUnregisterParams>(
            serde_json::to_value(&unreg).unwrap()
        )
        .unwrap(),
        unreg
    );

    let upd = SlotInspectorUpdateParams {
        pane_id: "ports".to_owned(),
        tab_id: Some("tab-1".to_owned()),
        content: tree,
        revision: 4,
        ttl_ms: Some(30_000),
    };
    assert_eq!(
        serde_json::from_value::<SlotInspectorUpdateParams>(serde_json::to_value(&upd).unwrap())
            .unwrap(),
        upd
    );

    let vis = SlotInspectorVisibilityParams {
        pane_id: "ports".to_owned(),
        tab_id: Some("tab-1".to_owned()),
        visible: true,
        ctx: Some(json!({ "origin": "inspector", "tab_id": "tab-1" })),
    };
    assert_eq!(
        serde_json::from_value::<SlotInspectorVisibilityParams>(
            serde_json::to_value(&vis).unwrap()
        )
        .unwrap(),
        vis
    );

    let act = SlotInspectorActionParams {
        pane_id: "ports".to_owned(),
        tab_id: Some("tab-1".to_owned()),
        action: "kill".to_owned(),
        item_id: Some("3000".to_owned()),
        payload: Some(json!({ "force": false })),
        ctx: Some(json!({ "origin": "inspector" })),
    };
    assert_eq!(
        serde_json::from_value::<SlotInspectorActionParams>(serde_json::to_value(&act).unwrap())
            .unwrap(),
        act
    );

    let dec = SlotTabDecorateParams {
        tab_id: "tab-1".to_owned(),
        revision: 1,
        ttl_ms: Some(10_000),
        icon: Some("bolt".to_owned()),
        badge: Some("3".to_owned()),
        subtitle: Some("ready".to_owned()),
        tooltip: Some("3 ports".to_owned()),
    };
    assert_eq!(
        serde_json::from_value::<SlotTabDecorateParams>(serde_json::to_value(&dec).unwrap())
            .unwrap(),
        dec
    );

    let clr = SlotTabClearParams {
        tab_id: Some("tab-1".to_owned()),
    };
    assert_eq!(
        serde_json::from_value::<SlotTabClearParams>(serde_json::to_value(&clr).unwrap()).unwrap(),
        clr
    );

    let menu = SlotTabMenuParams {
        items: vec![TabMenuItem {
            id: "open_ports".to_owned(),
            title: "Show Ports".to_owned(),
            action: "show_ports".to_owned(),
            icon: Some("network".to_owned()),
            args: Some(json!({ "focus": true })),
        }],
        generation: Some(2),
    };
    assert_eq!(
        serde_json::from_value::<SlotTabMenuParams>(serde_json::to_value(&menu).unwrap()).unwrap(),
        menu
    );

    let status_set = SlotStatusSetParams {
        pane_id: "pane-1".to_owned(),
        state: AgentActivityState::NeedsAttention,
        message: Some("Approval needed".to_owned()),
        revision: Some(5),
        ttl_ms: Some(60_000),
    };
    let status_val = serde_json::to_value(&status_set).unwrap();
    assert_eq!(status_val["state"], "needsAttention");
    assert_eq!(
        serde_json::from_value::<SlotStatusSetParams>(status_val).unwrap(),
        status_set
    );

    let status_clr = SlotStatusClearParams {
        pane_id: "pane-1".to_owned(),
    };
    assert_eq!(
        serde_json::from_value::<SlotStatusClearParams>(serde_json::to_value(&status_clr).unwrap())
            .unwrap(),
        status_clr
    );

    let qi = QuickInputInsertParams {
        text: "git status".to_owned(),
        pane_id: Some("pane-1".to_owned()),
        replace: false,
    };
    let qi_val = serde_json::to_value(&qi).unwrap();
    assert!(qi_val.get("replace").is_none());
    assert_eq!(
        serde_json::from_value::<QuickInputInsertParams>(qi_val).unwrap(),
        qi
    );
}

#[test]
fn phase4_layer_block_tree_and_session_dtos_and_validation() {
    use control_protocol::{
        method, BlockFlavor, BlockTreeNode, InspectorNode, LayerBlockInfo, LayerBounds,
        LayerCloseBehavior, LayerCloseParams, LayerCloseResult, LayerEscapePolicy,
        LayerFocusParams, LayerInfo, LayerListParams, LayerListResult, LayerOpenParams,
        LayerOptions, LayerOutsideClickPolicy, LayerTargetParams, LayerUpdateParams,
        SessionAttachParams, SessionInfo, SessionListParams, SessionListResult,
        SessionTerminateParams, SessionTerminateResult, LAYER_MAX_BLOCKS,
    };
    use serde_json::json;

    // Verify all 10 Phase 4 methods exist in schema with expected capabilities
    let methods = schema::load_methods_schema();
    let find_cap = |name: &str| -> Option<String> {
        methods
            .methods
            .iter()
            .find(|m| m.name == name)
            .unwrap_or_else(|| panic!("missing method {name} in methods.json"))
            .capability
            .clone()
    };
    for m in [
        method::LAYER_OPEN,
        method::LAYER_CLOSE,
        method::LAYER_UPDATE,
        method::LAYER_RAISE,
        method::LAYER_LOWER,
        method::LAYER_FOCUS,
        method::LAYER_LIST,
    ] {
        assert_eq!(find_cap(m).as_deref(), Some("layer"), "method {m}");
    }
    assert_eq!(find_cap(method::SESSION_LIST), None);
    assert_eq!(
        find_cap(method::SESSION_ATTACH).as_deref(),
        Some("topology.write")
    );
    assert_eq!(
        find_cap(method::SESSION_TERMINATE).as_deref(),
        Some("topology.write")
    );

    // LayerBounds validation and [x, y, w, h] array wire format
    let full = LayerBounds::new(0.0, 0.0, 1.0, 1.0);
    assert!(full.validate().is_ok());
    let bounds = LayerBounds::new(0.1, 0.1, 0.8, 0.7);
    assert!(bounds.validate().is_ok());
    let bounds_json = serde_json::to_value(bounds).unwrap();
    assert_eq!(bounds_json, json!([0.1, 0.1, 0.8, 0.7]));
    assert_eq!(
        serde_json::from_value::<LayerBounds>(bounds_json).unwrap(),
        bounds
    );

    for bad in [
        LayerBounds::new(-0.01, 0.0, 0.5, 0.5),
        LayerBounds::new(0.0, -0.01, 0.5, 0.5),
        LayerBounds::new(0.1, 0.1, 0.0, 0.5),
        LayerBounds::new(0.1, 0.1, 0.5, 0.0),
        LayerBounds::new(0.1, 0.1, -0.2, 0.5),
        LayerBounds::new(0.5, 0.1, 0.6, 0.5),
        LayerBounds::new(0.1, 0.5, 0.5, 0.6),
        LayerBounds::new(f64::NAN, 0.0, 0.5, 0.5),
        LayerBounds::new(0.0, 0.0, f64::INFINITY, 0.5),
    ] {
        assert!(bad.validate().is_err(), "expected invalid bounds: {bad:?}");
    }

    // BlockTreeNode: 8 leaf blocks allowed, 9 rejected
    let make_widget = |label: &str| BlockTreeNode::Block {
        flavor: BlockFlavor::Widget,
        options: Some(json!({
            "content": { "kind": "text", "text": label }
        })),
        label: Some(label.to_owned()),
    };
    let pair = |a: BlockTreeNode, b: BlockTreeNode| BlockTreeNode::Horizontal {
        ratio: 0.5,
        first: Box::new(a),
        second: Box::new(b),
    };
    let quad = |prefix: &str| BlockTreeNode::Vertical {
        ratio: 0.5,
        first: Box::new(pair(
            make_widget(&format!("{prefix}1")),
            make_widget(&format!("{prefix}2")),
        )),
        second: Box::new(pair(
            make_widget(&format!("{prefix}3")),
            make_widget(&format!("{prefix}4")),
        )),
    };
    let eight = pair(quad("a"), quad("b"));
    assert_eq!(eight.block_count(), LAYER_MAX_BLOCKS);
    assert!(eight.validate().is_ok());
    assert!(!eight.has_terminal_block());
    assert!(!eight.has_non_omgd_terminal_block());

    let nine = pair(eight.clone(), make_widget("extra"));
    assert_eq!(nine.block_count(), 9);
    assert!(nine.validate().is_err());

    // Invalid split ratios rejected
    for bad_ratio in [0.0, -0.1, 1.0, 1.2, f64::NAN, f64::INFINITY] {
        let bad_split = BlockTreeNode::Horizontal {
            ratio: bad_ratio,
            first: Box::new(make_widget("a")),
            second: Box::new(make_widget("b")),
        };
        assert!(bad_split.validate().is_err());
    }

    // Widget invalid content rejected
    let bad_widget = BlockTreeNode::Block {
        flavor: BlockFlavor::Widget,
        options: Some(json!({ "content": { "kind": "button", "title": "Go", "action": "" } })),
        label: None,
    };
    assert!(bad_widget.validate().is_err());

    // persist = true rejects local exec terminal, accepts omgd terminal and widget
    let local_term = BlockTreeNode::Block {
        flavor: BlockFlavor::Terminal,
        options: Some(json!({ "cwd": "/tmp" })),
        label: Some("shell".to_owned()),
    };
    assert!(local_term.has_terminal_block());
    assert!(local_term.has_non_omgd_terminal_block());

    let persist_local = LayerOpenParams {
        tab_id: None,
        bounds,
        layout: local_term.clone(),
        options: LayerOptions {
            persist: true,
            ..LayerOptions::default()
        },
    };
    assert!(persist_local.validate().is_err());

    let detach_local = LayerOpenParams {
        tab_id: None,
        bounds,
        layout: local_term,
        options: LayerOptions {
            on_close: LayerCloseBehavior::Detach,
            ..LayerOptions::default()
        },
    };
    assert!(detach_local.validate().is_err());

    let omgd_term = BlockTreeNode::Block {
        flavor: BlockFlavor::Terminal,
        options: Some(json!({ "session": "persistent", "cwd": "/tmp" })),
        label: Some("scratch".to_owned()),
    };
    assert!(omgd_term.has_terminal_block());
    assert!(!omgd_term.has_non_omgd_terminal_block());

    let persist_omgd = LayerOpenParams {
        tab_id: Some("tab-1".to_owned()),
        bounds,
        layout: omgd_term.clone(),
        options: LayerOptions {
            modal: false,
            escape: LayerEscapePolicy::Default,
            outside_click: LayerOutsideClickPolicy::Ignore,
            on_close: LayerCloseBehavior::Detach,
            persist: true,
            focus: true,
            key: Some("scratch".to_owned()),
            idempotency_key: Some("idem-scratch-1".to_owned()),
        },
    };
    assert!(persist_omgd.validate().is_ok());

    // Verify flat wire JSON for LayerOpenParams and focus default = true
    let open_json = serde_json::to_value(&persist_omgd).unwrap();
    assert_eq!(open_json["bounds"], json!([0.1, 0.1, 0.8, 0.7]));
    assert_eq!(open_json["layout"]["kind"], "block");
    assert_eq!(open_json["layout"]["flavor"], "omg.terminal");
    assert_eq!(open_json["on_close"], "detach");
    assert_eq!(open_json["persist"], true);
    assert_eq!(open_json["key"], "scratch");
    assert_eq!(open_json["idempotency_key"], "idem-scratch-1");
    assert!(open_json.get("focus").is_none());
    let decoded_open: LayerOpenParams = serde_json::from_value(open_json).unwrap();
    assert_eq!(decoded_open, persist_omgd);
    assert!(decoded_open.options.focus);

    // Explicitly false focus is serialized and preserved
    let unfocused_open = LayerOpenParams {
        tab_id: None,
        bounds,
        layout: BlockTreeNode::Block {
            flavor: BlockFlavor::Editor,
            options: Some(json!({ "path": "/tmp/README.md", "line": 12 })),
            label: None,
        },
        options: LayerOptions {
            focus: false,
            persist: true,
            ..LayerOptions::default()
        },
    };
    assert!(unfocused_open.validate().is_ok());
    let unfoc_json = serde_json::to_value(&unfocused_open).unwrap();
    assert_eq!(unfoc_json["focus"], false);
    assert_eq!(
        serde_json::from_value::<LayerOpenParams>(unfoc_json).unwrap(),
        unfocused_open
    );

    // Round-trip remaining layer DTOs
    let close_p = LayerCloseParams {
        layer_id: None,
        key: Some("scratch".to_owned()),
        tab_id: Some("tab-1".to_owned()),
        on_close: Some(LayerCloseBehavior::Detach),
    };
    assert_eq!(
        serde_json::from_value::<LayerCloseParams>(serde_json::to_value(&close_p).unwrap())
            .unwrap(),
        close_p
    );

    let close_r = LayerCloseResult {
        closed: true,
        layer_id: Some("layer-1".to_owned()),
    };
    assert_eq!(
        serde_json::from_value::<LayerCloseResult>(serde_json::to_value(&close_r).unwrap())
            .unwrap(),
        close_r
    );

    let upd_p = LayerUpdateParams {
        layer_id: Some("layer-1".to_owned()),
        key: None,
        tab_id: None,
        bounds: Some(LayerBounds::new(0.05, 0.05, 0.9, 0.9)),
        layout: Some(BlockTreeNode::Vertical {
            ratio: 0.6,
            first: Box::new(omgd_term),
            second: Box::new(BlockTreeNode::Block {
                flavor: BlockFlavor::Viewer,
                options: Some(json!({ "path": "/tmp/doc.md" })),
                label: Some("preview".to_owned()),
            }),
        }),
        modal: Some(true),
        escape: Some(LayerEscapePolicy::Close),
        outside_click: Some(LayerOutsideClickPolicy::Close),
        on_close: Some(LayerCloseBehavior::Detach),
        persist: Some(true),
    };
    assert!(upd_p.validate().is_ok());
    assert_eq!(
        serde_json::from_value::<LayerUpdateParams>(serde_json::to_value(&upd_p).unwrap()).unwrap(),
        upd_p
    );

    let target_p = LayerTargetParams {
        layer_id: Some("layer-1".to_owned()),
        key: None,
        tab_id: None,
    };
    assert_eq!(
        serde_json::from_value::<LayerTargetParams>(serde_json::to_value(&target_p).unwrap())
            .unwrap(),
        target_p
    );

    let focus_p = LayerFocusParams {
        layer_id: Some("layer-1".to_owned()),
        key: None,
        tab_id: Some("tab-1".to_owned()),
        block_id: Some("block-2".to_owned()),
    };
    assert_eq!(
        serde_json::from_value::<LayerFocusParams>(serde_json::to_value(&focus_p).unwrap())
            .unwrap(),
        focus_p
    );

    let list_p = LayerListParams {
        tab_id: Some("tab-1".to_owned()),
    };
    assert_eq!(
        serde_json::from_value::<LayerListParams>(serde_json::to_value(&list_p).unwrap()).unwrap(),
        list_p
    );

    let list_r = LayerListResult {
        layers: vec![LayerInfo {
            id: "layer-1".to_owned(),
            tab_id: "tab-1".to_owned(),
            key: Some("scratch".to_owned()),
            owner: Some("user".to_owned()),
            bounds,
            z_index: 0,
            is_focused: true,
            modal: false,
            escape: LayerEscapePolicy::Default,
            outside_click: LayerOutsideClickPolicy::Ignore,
            on_close: LayerCloseBehavior::Detach,
            persist: true,
            blocks: vec![LayerBlockInfo {
                id: "pane-1".to_owned(),
                flavor: BlockFlavor::Terminal,
                label: Some("scratch".to_owned()),
                pane_id: Some("pane-1".to_owned()),
                session_id: Some("sess-1".to_owned()),
            }],
        }],
    };
    assert_eq!(
        serde_json::from_value::<LayerListResult>(serde_json::to_value(&list_r).unwrap()).unwrap(),
        list_r
    );

    // Round-trip & validate session DTOs
    let sess_list_p = SessionListParams {
        include_detached: Some(true),
        state: Some("running".to_owned()),
    };
    assert_eq!(
        serde_json::from_value::<SessionListParams>(serde_json::to_value(&sess_list_p).unwrap())
            .unwrap(),
        sess_list_p
    );

    let sess_list_r = SessionListResult {
        sessions: vec![SessionInfo {
            id: "sess-1".to_owned(),
            title: Some("scratch".to_owned()),
            cwd: Some("/tmp".to_owned()),
            command: Some("/bin/zsh".to_owned()),
            state: "running".to_owned(),
            attached: false,
            pane_id: None,
            tab_id: None,
            layer_id: None,
            pid: Some(4242),
            created_at_ms: Some(1_765_278_000_000),
        }],
    };
    assert_eq!(
        serde_json::from_value::<SessionListResult>(serde_json::to_value(&sess_list_r).unwrap())
            .unwrap(),
        sess_list_r
    );

    let attach_p = SessionAttachParams {
        session_id: "sess-1".to_owned(),
        target: Some("layer".to_owned()),
        tab_id: Some("tab-1".to_owned()),
        pane_id: None,
        direction: None,
        bounds: Some(bounds),
        key: Some("scratch".to_owned()),
        focus: true,
    };
    assert!(attach_p.validate().is_ok());
    assert_eq!(
        serde_json::from_value::<SessionAttachParams>(serde_json::to_value(&attach_p).unwrap())
            .unwrap(),
        attach_p
    );

    let bad_attach = SessionAttachParams {
        session_id: "".to_owned(),
        target: Some("invalid".to_owned()),
        tab_id: None,
        pane_id: None,
        direction: None,
        bounds: None,
        key: None,
        focus: true,
    };
    assert!(bad_attach.validate().is_err());

    let term_p = SessionTerminateParams {
        session_id: "sess-1".to_owned(),
        force: true,
    };
    assert!(term_p.validate().is_ok());
    assert_eq!(
        serde_json::from_value::<SessionTerminateParams>(serde_json::to_value(&term_p).unwrap())
            .unwrap(),
        term_p
    );

    let term_r = SessionTerminateResult {
        terminated: true,
        session_id: "sess-1".to_owned(),
    };
    assert_eq!(
        serde_json::from_value::<SessionTerminateResult>(serde_json::to_value(&term_r).unwrap())
            .unwrap(),
        term_r
    );

    // Ensure InspectorNode inside widget options validates cleanly
    let valid_widget_node = InspectorNode::Text {
        text: "hello".to_owned(),
        style: Default::default(),
        tone: Default::default(),
    };
    let widget_block = BlockTreeNode::Block {
        flavor: BlockFlavor::Widget,
        options: Some(json!({ "content": valid_widget_node })),
        label: None,
    };
    assert!(widget_block.validate().is_ok());
}

#[test]
fn phase5_block_and_topology_schema_and_dtos() {
    use control_protocol::{
        method, BlockCallParams, BlockCallResult, BlockContainer, BlockContentInfo,
        BlockDescribeParams, BlockDescriptor, BlockDockParams, BlockFlavor, BlockFloatParams,
        BlockFloatResult, BlockListParams, BlockListResult, BlockMoveParams, LayerBlockInfo,
        LayerBounds, LayerCloseBehavior, LayerEscapePolicy, LayerInfo, LayerOptions,
        LayerOutsideClickPolicy, PaneMoveParams, PaneResizeParams, PaneSwapParams, TabMoveParams,
    };
    use serde_json::json;

    let methods = schema::load_methods_schema();
    let find_method = |name: &str| {
        methods
            .methods
            .iter()
            .find(|m| m.name == name)
            .unwrap_or_else(|| panic!("missing method {name} in methods.json"))
    };

    assert_eq!(find_method(method::BLOCK_LIST).capability.as_deref(), None);
    assert_eq!(
        find_method(method::BLOCK_DESCRIBE).capability.as_deref(),
        None
    );
    assert_eq!(find_method(method::BLOCK_CALL).capability.as_deref(), None);
    assert_eq!(
        find_method(method::BLOCK_MOVE).capability.as_deref(),
        Some("topology.write")
    );
    assert_eq!(
        find_method(method::BLOCK_FLOAT).capability.as_deref(),
        Some("layer")
    );
    assert_eq!(
        find_method(method::BLOCK_DOCK).capability.as_deref(),
        Some("topology.write")
    );

    for topo_method in [
        method::TAB_MOVE,
        method::PANE_MOVE,
        method::PANE_SWAP,
        method::PANE_RESIZE,
    ] {
        let m = find_method(topo_method);
        assert_eq!(m.since_protocol, 2);
        assert_eq!(m.capability.as_deref(), Some("topology.write"));
    }

    // Verify Section 12.1 minimal wire format decodes cleanly into BlockDescriptor
    let minimal_desc_json = json!({
        "id": "pane-1",
        "flavor": "omg.terminal",
        "container": { "kind": "base", "tab_id": "tab-1" },
        "label": "tests",
        "content": { "pane_id": "pane-1", "session_id": "sess-1" }
    });
    let minimal_desc: BlockDescriptor = serde_json::from_value(minimal_desc_json).unwrap();
    assert_eq!(minimal_desc.id, "pane-1");
    assert_eq!(minimal_desc.flavor, BlockFlavor::Terminal);
    assert_eq!(
        minimal_desc.container,
        BlockContainer::Base {
            tab_id: "tab-1".to_owned(),
            pane_id: None,
        }
    );
    assert!(!minimal_desc.is_focused);
    assert_eq!(minimal_desc.content.pane_id.as_deref(), Some("pane-1"));
    assert_eq!(minimal_desc.content.session_id.as_deref(), Some("sess-1"));

    // Round-trip base overlay deck block and layer block
    let editor_desc = BlockDescriptor {
        id: "block:editor-1".to_owned(),
        flavor: BlockFlavor::Editor,
        container: BlockContainer::Base {
            tab_id: "tab-1".to_owned(),
            pane_id: Some("pane-1".to_owned()),
        },
        label: Some("README.md".to_owned()),
        is_focused: true,
        content: BlockContentInfo {
            pane_id: Some("pane-1".to_owned()),
            path: Some("/tmp/README.md".to_owned()),
            line: Some(42),
            title: Some("README.md".to_owned()),
            ..BlockContentInfo::default()
        },
    };
    let layer_desc = BlockDescriptor {
        id: "pane-2".to_owned(),
        flavor: BlockFlavor::Terminal,
        container: BlockContainer::Layer {
            tab_id: "tab-1".to_owned(),
            layer_id: "layer-1".to_owned(),
            layer_key: Some("scratch".to_owned()),
        },
        label: Some("scratch".to_owned()),
        is_focused: false,
        content: BlockContentInfo {
            pane_id: Some("pane-2".to_owned()),
            session_id: Some("sess-2".to_owned()),
            cwd: Some("/tmp".to_owned()),
            ..BlockContentInfo::default()
        },
    };

    let list_res = BlockListResult {
        blocks: vec![editor_desc.clone(), layer_desc.clone()],
    };
    let list_res_json = serde_json::to_value(&list_res).unwrap();
    assert_eq!(list_res_json["blocks"][0]["container"]["kind"], "base");
    assert_eq!(list_res_json["blocks"][0]["container"]["pane_id"], "pane-1");
    assert_eq!(list_res_json["blocks"][1]["container"]["kind"], "layer");
    assert_eq!(
        list_res_json["blocks"][1]["container"]["layer_id"],
        "layer-1"
    );
    assert_eq!(
        serde_json::from_value::<BlockListResult>(list_res_json).unwrap(),
        list_res
    );

    // BlockListParams validation
    let valid_list_p = BlockListParams {
        tab_id: Some("tab-1".to_owned()),
        container_kind: Some("layer".to_owned()),
        layer_id: Some("layer-1".to_owned()),
        flavor: Some(BlockFlavor::Terminal),
    };
    assert!(valid_list_p.validate().is_ok());
    assert_eq!(
        serde_json::from_value::<BlockListParams>(serde_json::to_value(&valid_list_p).unwrap())
            .unwrap(),
        valid_list_p
    );
    assert!(BlockListParams {
        container_kind: Some("dock".to_owned()),
        ..BlockListParams::default()
    }
    .validate()
    .is_err());

    // BlockDescribeParams
    let desc_p = BlockDescribeParams {
        block_id: "pane-1".to_owned(),
    };
    assert!(desc_p.validate().is_ok());
    assert_eq!(
        serde_json::from_value::<BlockDescribeParams>(serde_json::to_value(&desc_p).unwrap())
            .unwrap(),
        desc_p
    );
    assert!(BlockDescribeParams {
        block_id: "  ".to_owned(),
    }
    .validate()
    .is_err());

    // BlockCallParams / BlockCallResult
    let call_p = BlockCallParams {
        block_id: "pane-1".to_owned(),
        method: "read".to_owned(),
        params: Some(json!({ "scope": "viewport" })),
    };
    assert!(call_p.validate().is_ok());
    assert_eq!(
        serde_json::from_value::<BlockCallParams>(serde_json::to_value(&call_p).unwrap()).unwrap(),
        call_p
    );
    assert!(BlockCallParams {
        block_id: "pane-1".to_owned(),
        method: "".to_owned(),
        params: None,
    }
    .validate()
    .is_err());

    let call_r = BlockCallResult {
        block_id: "pane-1".to_owned(),
        method: "title".to_owned(),
        result: json!({ "title": "zsh" }),
    };
    assert_eq!(
        serde_json::from_value::<BlockCallResult>(serde_json::to_value(&call_r).unwrap()).unwrap(),
        call_r
    );

    // BlockMoveParams
    let move_p = BlockMoveParams {
        block_id: "pane-1".to_owned(),
        target_tab_id: Some("tab-2".to_owned()),
        target_pane_id: Some("pane-9".to_owned()),
        target_layer_id: None,
        direction: Some("right".to_owned()),
        focus: true,
    };
    assert!(move_p.validate().is_ok());
    let move_json = serde_json::to_value(&move_p).unwrap();
    assert!(move_json.get("focus").is_none()); // default true omitted
    assert_eq!(
        serde_json::from_value::<BlockMoveParams>(move_json).unwrap(),
        move_p
    );
    assert!(BlockMoveParams {
        block_id: "pane-1".to_owned(),
        target_tab_id: None,
        target_pane_id: Some("pane-2".to_owned()),
        target_layer_id: Some("layer-1".to_owned()),
        direction: None,
        focus: true,
    }
    .validate()
    .is_err());
    assert!(BlockMoveParams {
        block_id: "pane-1".to_owned(),
        target_tab_id: None,
        target_pane_id: None,
        target_layer_id: None,
        direction: None,
        focus: true,
    }
    .validate()
    .is_err());
    assert!(BlockMoveParams {
        block_id: "pane-1".to_owned(),
        target_tab_id: None,
        target_pane_id: None,
        target_layer_id: None,
        direction: Some("diagonal".to_owned()),
        focus: true,
    }
    .validate()
    .is_err());

    // BlockFloatParams & BlockFloatResult
    let float_p = BlockFloatParams {
        block_id: "pane-1".to_owned(),
        bounds: Some(LayerBounds::new(0.1, 0.1, 0.8, 0.7)),
        options: LayerOptions {
            key: Some("floated-term".to_owned()),
            focus: false,
            ..LayerOptions::default()
        },
    };
    assert!(float_p.validate().is_ok());
    let float_json = serde_json::to_value(&float_p).unwrap();
    assert_eq!(float_json["block_id"], "pane-1");
    assert_eq!(float_json["bounds"], json!([0.1, 0.1, 0.8, 0.7]));
    assert_eq!(float_json["key"], "floated-term");
    assert_eq!(float_json["focus"], false);
    assert_eq!(
        serde_json::from_value::<BlockFloatParams>(float_json).unwrap(),
        float_p
    );
    assert!(BlockFloatParams {
        block_id: "pane-1".to_owned(),
        bounds: Some(LayerBounds::new(0.8, 0.0, 0.5, 0.5)),
        options: LayerOptions::default(),
    }
    .validate()
    .is_err());

    let float_res = BlockFloatResult {
        block: layer_desc.clone(),
        layer: LayerInfo {
            id: "layer-1".to_owned(),
            tab_id: "tab-1".to_owned(),
            key: Some("scratch".to_owned()),
            owner: Some("user".to_owned()),
            bounds: LayerBounds::new(0.1, 0.1, 0.8, 0.7),
            z_index: 0,
            is_focused: true,
            modal: false,
            escape: LayerEscapePolicy::Default,
            outside_click: LayerOutsideClickPolicy::Ignore,
            on_close: LayerCloseBehavior::Terminate,
            persist: false,
            blocks: vec![LayerBlockInfo {
                id: "pane-2".to_owned(),
                flavor: BlockFlavor::Terminal,
                label: Some("scratch".to_owned()),
                pane_id: Some("pane-2".to_owned()),
                session_id: Some("sess-2".to_owned()),
            }],
        },
    };
    assert_eq!(
        serde_json::from_value::<BlockFloatResult>(serde_json::to_value(&float_res).unwrap())
            .unwrap(),
        float_res
    );

    // BlockDockParams
    let dock_p = BlockDockParams {
        block_id: "pane-2".to_owned(),
        tab_id: Some("tab-1".to_owned()),
        target_pane_id: Some("pane-1".to_owned()),
        direction: Some("down".to_owned()),
        focus: true,
    };
    assert!(dock_p.validate().is_ok());
    assert_eq!(
        serde_json::from_value::<BlockDockParams>(serde_json::to_value(&dock_p).unwrap()).unwrap(),
        dock_p
    );
    assert!(BlockDockParams {
        block_id: "pane-2".to_owned(),
        tab_id: None,
        target_pane_id: None,
        direction: Some("sideways".to_owned()),
        focus: true,
    }
    .validate()
    .is_err());

    // Section 5.3 topology DTOs
    let tab_move = TabMoveParams {
        tab_id: "tab-1".to_owned(),
        window_id: Some("win-2".to_owned()),
        workspace_id: None,
        index: Some(0),
    };
    assert!(tab_move.validate().is_ok());
    assert_eq!(
        serde_json::from_value::<TabMoveParams>(serde_json::to_value(&tab_move).unwrap()).unwrap(),
        tab_move
    );
    assert!(TabMoveParams {
        tab_id: "tab-1".to_owned(),
        window_id: None,
        workspace_id: None,
        index: None,
    }
    .validate()
    .is_err());

    let pane_move = PaneMoveParams {
        pane_id: "pane-1".to_owned(),
        target_tab_id: None,
        target_pane_id: Some("pane-2".to_owned()),
        direction: Some("left".to_owned()),
        focus: false,
    };
    assert!(pane_move.validate().is_ok());
    assert_eq!(
        serde_json::from_value::<PaneMoveParams>(serde_json::to_value(&pane_move).unwrap())
            .unwrap(),
        pane_move
    );

    let pane_swap = PaneSwapParams {
        pane_id: "pane-1".to_owned(),
        target_pane_id: "pane-2".to_owned(),
    };
    assert!(pane_swap.validate().is_ok());
    assert_eq!(
        serde_json::from_value::<PaneSwapParams>(serde_json::to_value(&pane_swap).unwrap())
            .unwrap(),
        pane_swap
    );
    assert!(PaneSwapParams {
        pane_id: "pane-1".to_owned(),
        target_pane_id: "pane-1".to_owned(),
    }
    .validate()
    .is_err());

    let pane_resize = PaneResizeParams {
        pane_id: "pane-1".to_owned(),
        direction: "right".to_owned(),
        amount: 40,
    };
    assert!(pane_resize.validate().is_ok());
    assert_eq!(
        serde_json::from_value::<PaneResizeParams>(serde_json::to_value(&pane_resize).unwrap())
            .unwrap(),
        pane_resize
    );
    assert!(PaneResizeParams {
        pane_id: "pane-1".to_owned(),
        direction: "right".to_owned(),
        amount: 0,
    }
    .validate()
    .is_err());
}
