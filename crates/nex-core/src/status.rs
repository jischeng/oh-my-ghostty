//! Records reported with Rex's Program Status Protocol (OSC 7501). A report
//! replaces the record with its id; ids with slashes form a parent-child
//! tree, so a program can report sub-progress beside its own status. The
//! pane's activity and latest brief are derived from the records.

use std::collections::BTreeMap;

use crate::osc::{StatusKind, StatusReport, StatusState};
use crate::proto::{Activity, ProgramStatusTitle};

/// Most records one terminal keeps. The protocol requires at least 64 and
/// allows up to 256.
const MAX_RECORDS: usize = 256;

#[derive(Debug, Clone)]
struct Record {
    state: StatusState,
    auth: bool,
    app: Option<String>,
    title: Option<String>,
    message: Option<String>,
    /// Report order; the newest record's text is the brief.
    seq: u64,
}

#[derive(Debug, Default)]
pub struct StatusStore {
    records: BTreeMap<String, Record>,
    seq: u64,
}

impl StatusStore {
    pub fn new() -> Self {
        Self::default()
    }

    /// Applies one report: replaces its record, or handles `clear`.
    pub fn apply(&mut self, report: StatusReport) {
        let id = report.id.unwrap_or_default();
        if report.state == StatusState::Clear {
            if id.is_empty() {
                self.records.clear();
            } else {
                let prefix = format!("{id}/");
                self.records.retain(|k, _| k != &id && !k.starts_with(&prefix));
            }
            return;
        }
        if !self.records.contains_key(&id) && self.records.len() >= MAX_RECORDS {
            // Drop the record updated least recently to make room.
            if let Some(oldest) = self.records.iter().min_by_key(|(_, r)| r.seq).map(|(k, _)| k.clone()) {
                self.records.remove(&oldest);
            }
        }
        self.seq += 1;
        self.records.insert(
            id,
            Record {
                state: report.state,
                auth: report.kind == Some(StatusKind::Auth),
                app: report.app,
                title: report.title,
                message: report.message,
                seq: self.seq,
            },
        );
    }

    /// A new shell prompt ends the working and blocked records.
    pub fn drop_working_and_blocked(&mut self) {
        self.records.retain(|_, r| !matches!(r.state, StatusState::Working | StatusState::Blocked));
    }

    /// A person saw a finished pane: its done records end.
    pub fn drop_done(&mut self) {
        self.records.retain(|_, r| r.state != StatusState::Done);
    }

    /// The pane's activity: the most urgent record state. Its brief is the
    /// newest text among records in that state, using `message`, else
    /// `title`.
    pub fn summary(&self) -> (Activity, Option<String>) {
        let mut best = Activity::Idle;
        for r in self.records.values() {
            let a = state_activity(r.state);
            if rank(a) > rank(best) {
                best = a;
            }
        }
        if best == Activity::Idle {
            return (best, None);
        }
        let brief = self
            .records
            .values()
            .filter(|r| state_activity(r.state) == best)
            .filter_map(|r| {
                let text = r.message.clone().or_else(|| r.title.clone())?;
                (!text.is_empty()).then_some((r.seq, text))
            })
            .max_by_key(|(seq, _)| *seq)
            .map(|(_, text)| text);
        (best, brief)
    }

    /// A program can request protection even if it reads in raw mode.
    /// Clearing a report never overrides the underlying tty's own guard.
    pub fn auth_prompt(&self) -> bool {
        self.records.values().any(|r| r.auth)
    }

    /// Only a top-level program's explicit title may be used for naming.
    /// A child's title and the activity brief may contain task details.
    pub fn program_title(&self) -> Option<ProgramStatusTitle> {
        let (_, record) = self.records.iter()
            .filter(|(id, r)| !id.contains('/') && r.app.is_some() && r.title.is_some())
            .max_by_key(|(_, r)| r.seq)?;
        Some(ProgramStatusTitle { app: record.app.clone()?, title: record.title.clone()? })
    }

    /// The program a record belongs to: its own app, else the nearest
    /// ancestor's.
    pub fn effective_app(&self, id: &str) -> Option<&str> {
        let mut path = id;
        loop {
            if let Some(app) = self.records.get(path).and_then(|r| r.app.as_deref()) {
                return Some(app);
            }
            match path.rsplit_once('/') {
                Some((parent, _)) => path = parent,
                None if !path.is_empty() => path = "",
                None => return None,
            }
        }
    }
}

fn state_activity(state: StatusState) -> Activity {
    match state {
        StatusState::Idle | StatusState::Clear => Activity::Idle,
        StatusState::Working => Activity::Working,
        StatusState::Done => Activity::Done,
        StatusState::Blocked => Activity::Blocked,
        StatusState::Error => Activity::Error,
    }
}

fn rank(activity: Activity) -> u8 {
    match activity {
        Activity::Blocked => 4,
        Activity::Error => 3,
        Activity::Working => 2,
        Activity::Done => 1,
        Activity::Idle => 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn report(state: StatusState, id: Option<&str>, title: Option<&str>, message: Option<&str>) -> StatusReport {
        StatusReport {
            state,
            id: id.map(str::to_owned),
            kind: None,
            progress: None,
            app: None,
            title: title.map(str::to_owned),
            message: message.map(str::to_owned),
        }
    }

    #[test]
    fn latest_child_brief_is_the_summary() {
        let mut s = StatusStore::new();
        s.apply(report(StatusState::Working, None, None, Some("Deploying v2.4.1")));
        assert_eq!(s.summary(), (Activity::Working, Some("Deploying v2.4.1".into())));
        s.apply(report(StatusState::Working, Some("us-east"), Some("US East"), Some("Pushing image")));
        assert_eq!(s.summary(), (Activity::Working, Some("Pushing image".into())));
        s.apply(report(StatusState::Blocked, Some("eu-west"), Some("EU West"), Some("Approve deploy?")));
        assert_eq!(s.summary(), (Activity::Blocked, Some("Approve deploy?".into())));
    }

    #[test]
    fn clear_removes_the_subtree() {
        let mut s = StatusStore::new();
        s.apply(report(StatusState::Working, None, None, Some("root")));
        s.apply(report(StatusState::Working, Some("build"), None, Some("building")));
        s.apply(report(StatusState::Working, Some("build/test"), None, Some("testing")));
        s.apply(report(StatusState::Working, Some("us-east"), None, Some("deploying")));
        s.apply(report(StatusState::Clear, Some("build"), None, None));
        assert_eq!(s.summary(), (Activity::Working, Some("deploying".into())));
        s.apply(report(StatusState::Clear, None, None, None));
        assert_eq!(s.summary(), (Activity::Idle, None));
    }

    #[test]
    fn explicit_program_titles_and_auth_never_come_from_messages_or_children() {
        let mut s = StatusStore::new();
        let mut parent = report(StatusState::Working, Some("turn"), Some("Name"), Some("Brief"));
        parent.app = Some("codex".into());
        s.apply(parent.clone());
        let mut child = report(StatusState::Blocked, Some("turn/worker"), Some("Task"), None);
        child.kind = Some(StatusKind::Auth);
        child.app = Some("worker".into());
        s.apply(child);
        assert!(s.auth_prompt());
        assert_eq!(s.program_title(), Some(ProgramStatusTitle { app: "codex".into(), title: "Name".into() }));
        parent.title = None;
        s.apply(parent);
        assert_eq!(s.program_title(), None);
        s.apply(report(StatusState::Clear, Some("turn"), None, None));
        assert!(!s.auth_prompt());
    }

    #[test]
    fn replacement_drops_missing_fields() {
        let mut s = StatusStore::new();
        s.apply(report(StatusState::Working, None, Some("Build"), Some("building")));
        s.apply(report(StatusState::Done, None, Some("Build"), None));
        assert_eq!(s.summary(), (Activity::Done, Some("Build".into())));
    }

    #[test]
    fn prompt_and_seen_drop_ephemeral_records() {
        let mut s = StatusStore::new();
        s.apply(report(StatusState::Working, None, None, Some("working")));
        s.apply(report(StatusState::Done, Some("task"), None, Some("finished")));
        s.drop_working_and_blocked();
        assert_eq!(s.summary(), (Activity::Done, Some("finished".into())));
        s.drop_done();
        assert_eq!(s.summary(), (Activity::Idle, None));
    }

    #[test]
    fn inherited_app_and_record_cap() {
        let mut s = StatusStore::new();
        let mut root = report(StatusState::Working, None, None, Some("root"));
        root.app = Some("deploy".into());
        s.apply(root);
        s.apply(report(StatusState::Working, Some("us-east"), None, Some("east")));
        assert_eq!(s.effective_app("us-east"), Some("deploy"));
        for i in 0..300 {
            s.apply(report(StatusState::Working, Some(&format!("task/{i}")), None, Some("x")));
        }
        // Root was updated least recently and is the first to go.
        assert_eq!(s.effective_app("us-east"), None);
        assert_eq!(s.records.len(), MAX_RECORDS);
    }
}
