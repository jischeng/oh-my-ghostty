use super::*;
use std::os::unix::fs::{PermissionsExt, symlink};
fn sample() -> Workspace {
    Workspace {
        version: 1,
        panes: vec![Remote {
            id: 3,
            host: "user@build".into(),
            uuid: random_uuid(),
            name: Some("工作".into()),
        }],
        sessions: vec![SessionInfo {
            id: 1,
            name: "work".into(),
            tabs: vec![TabInfo::new(2, 3)],
            active_tab: 2,
            created_at: 1,
            last_active_at: 2,
            hidden: vec![],
            auto_name: false,
        }],
    }
}
#[test]
fn rejects_untrusted_routes_duplicate_ids_and_orphans() {
    let ws = sample();
    assert_eq!(ws.validate().unwrap(), 3);
    for host in ["", "-other", "x@-option", "a/../b", "alias --exec"] {
        let mut bad = ws.clone();
        bad.panes[0].host = host.into();
        assert!(bad.validate().is_err());
    }
    for uuid in [
        "",
        "abc",
        "f2a41380-6147-4c05-8928-cb509e4c252/",
        "f2a4138061474c058928cb509e4c2520",
    ] {
        let mut bad = ws.clone();
        bad.panes[0].uuid = uuid.into();
        assert!(bad.validate().is_err());
    }
    let mut bad = ws.clone();
    bad.sessions[0].hidden.push(3);
    assert!(bad.validate().is_err());
    let mut bad = ws.clone();
    bad.sessions[0].tabs[0].id = 3;
    bad.sessions[0].active_tab = 3;
    assert!(bad.validate().is_err());
    let mut bad = ws.clone();
    bad.panes.push(Remote {
        id: 4,
        ..bad.panes[0].clone()
    });
    bad.sessions[0].hidden.push(4);
    assert!(bad.validate().is_err());
    let mut bad = ws.clone();
    bad.sessions[0].id = u64::MAX;
    assert!(bad.validate().is_err());
    let mut bad = ws.clone();
    bad.sessions[0].tabs[0].layout = Layout::Split {
        axis: Axis::Horizontal,
        children: vec![(0.0, Layout::Pane(3))],
    };
    assert!(bad.validate().is_err());
    let mut bad = ws.clone();
    bad.sessions.clear();
    assert!(bad.validate().is_err());
    let mut bad = ws;
    bad.version = 2;
    assert!(bad.validate().is_err());
}
#[test]
fn prunes_local_leaves_and_repairs_focus_zoom_floats_and_hidden() {
    let mut session = sample().sessions.remove(0);
    let tab = &mut session.tabs[0];
    tab.layout = Layout::Split {
        axis: Axis::Vertical,
        children: vec![
            (0.25, Layout::Pane(3)),
            (0.25, Layout::Pane(4)),
            (0.5, Layout::Pane(5)),
        ],
    };
    tab.focused = 4;
    tab.zoomed = Some(4);
    tab.floats.push(Float {
        pane: 6,
        bounds: [0.1, 0.1, 0.5, 0.5],
        minimized: true,
    });
    session.tabs.push(TabInfo::new(9, 10));
    session.active_tab = 9;
    session.hidden = vec![7, 8];
    assert!(project(&mut session, &BTreeSet::from([3, 5, 6, 7])));
    assert_eq!(session.active_tab, 2);
    assert_eq!(session.tabs.len(), 1);
    assert_eq!(session.hidden, vec![7]);
    let tab = &session.tabs[0];
    assert_eq!(tab.focused, 3);
    assert_eq!(tab.zoomed, None);
    assert_eq!(
        tab.layout,
        Layout::Split {
            axis: Axis::Vertical,
            children: vec![(1. / 3., Layout::Pane(3)), (2. / 3., Layout::Pane(5))]
        }
    );
    assert_eq!(tab.floats[0].pane, 6);
    assert!(project(&mut session, &BTreeSet::from([6, 7])));
    assert_eq!(session.tabs[0].layout, Layout::Pane(6));
    assert_eq!(session.tabs[0].focused, 6);
    assert!(project(&mut session, &BTreeSet::from([7])));
    assert_eq!(session.active_tab, 0);
    assert!(!project(&mut session, &BTreeSet::new()));
}
#[test]
fn writes_are_private_coalesced_single_owner_and_drained() {
    let root = tempfile::tempdir().unwrap();
    let (mut store, ws) = Store::open(root.path()).unwrap().unwrap();
    assert_eq!(ws, Workspace::empty());
    assert!(Store::open(root.path()).is_err());
    let file = root.path().join("recovery").join(FILE);
    let mut expected = sample();
    for n in 0..80 {
        expected.sessions[0].name = n.to_string();
        store.submit(expected.clone());
    }
    store.barrier()();
    assert_eq!(Workspace::read(&file).unwrap(), expected);
    assert_eq!(fs::metadata(&file).unwrap().mode() & 0o777, 0o600);
    store.submit(Workspace::empty());
    drop(store);
    assert_eq!(Workspace::read(&file).unwrap(), Workspace::empty());
    assert!(Store::open(root.path()).unwrap().is_some());
}
#[test]
fn never_follows_links_or_replaces_unknown_data() {
    let root = tempfile::tempdir().unwrap();
    let dir = root.path().join("recovery");
    fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
    let path = dir.join(FILE);
    let other = root.path().join("other");
    fs::write(&other, b"unrelated").unwrap();
    symlink(&other, &path).unwrap();
    assert!(Store::open(root.path()).unwrap().is_none());
    assert_eq!(fs::read(&other).unwrap(), b"unrelated");
    fs::remove_file(&path).unwrap();
    sample().write(&dir).unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
    assert!(Store::open(root.path()).unwrap().is_none());
    fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
    fs::write(&path, b"{incomplete").unwrap();
    assert!(Store::open(root.path()).unwrap().is_none());
    assert_eq!(fs::read(&path).unwrap(), b"{incomplete");
    File::create(&path).unwrap().set_len(MAX_BYTES + 1).unwrap();
    assert!(Store::open(root.path()).unwrap().is_none());
}
