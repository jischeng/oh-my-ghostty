//! Submit a single checked operation through the existing pane relay.
//! Transport errors after dispatch are not proof that a write didn't happen.
use crate::store;
use nex_core::proto::{ConnectionState, Model, PaneId, PaneLocation, Reply, Request};
use serde::Deserialize;
use serde_json::{Value, json};

const HELPER: &str = include_str!("git_action.py");
const CHANGED: &str = "Pane or connection changed. Refresh Git before continuing.";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Target {
    pane: PaneId,
    location: PaneLocation,
    cwd: String,
    generation: String,
    server_generation: u32,
}

impl Target {
    fn matches(&self, generation: u32, model: &Model) -> bool {
        self.server_generation == generation
            && self.location != PaneLocation::Unknown
            && !self.generation.is_empty()
            && model.pane(self.pane).is_some_and(|p| {
                p.exited.is_none()
                    && p.cwd == self.cwd
                    && p.context.state == ConnectionState::Ready
                    && p.context.location == self.location
                    && p.context.generation == self.generation
            })
            && model.sessions.iter().any(|s| {
                s.tabs
                    .iter()
                    .any(|t| t.id == s.active_tab && t.focused == self.pane)
            })
    }
}

pub async fn execute(binding: Value, mut op: Value) -> Result<Value, String> {
    let target: Target = serde_json::from_value(binding.clone()).map_err(|_| CHANGED)?;
    let write = match op["kind"].as_str() {
        Some("snapshot" | "review" | "message") => false,
        Some("stage" | "unstage" | "hunk" | "commit" | "amend") => true,
        _ => return Err("Unknown Git operation".into()),
    };
    // Never accept a replacement target or executable from the operation.
    op["binding"] = binding;
    let argv = vec![
        "python3".into(),
        "-I".into(),
        "-S".into(),
        "-c".into(),
        HELPER.into(),
        op.to_string(),
    ];
    if argv.iter().map(String::len).sum::<usize>() > 32 * 1024 {
        return Err("Git request is too large. Shorten the commit message.".into());
    }
    let s = store::store();
    let current = s.status.get_untracked();
    if current.state != "connected" || !target.matches(current.generation, &s.raw.borrow()) {
        return Err(CHANGED.into());
    }
    // No suspension point between checking the native model and sending.
    // nexd rechecks generation, cwd and the actual relay attachment.
    let reply = s
        .request(Request::ExecPane {
            pane: target.pane,
            generation: target.generation,
            argv,
            timeout_ms: 30_000,
        })
        .await;
    if let Reply::Executed {
        code: 0, stdout, ..
    } = &reply
        && let Ok(response) = serde_json::from_slice::<Value>(stdout)
        && response.is_object()
    {
        return Ok(response);
    }
    if write {
        return Ok(json!({ "unknown": true }));
    }
    match reply {
        Reply::Error(e) => Err(e),
        _ => Err("Git writes require Python 3.9+ and Git 2.31+ on this host.".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_pane_never_matches_and_helper_fits_exec() {
        let target: Target = serde_json::from_value(json!({
            "pane": 1, "location": { "Ssh": { "host": "dev", "session": "s" } },
            "cwd": "/project", "serverGeneration": 4, "generation": "g"
        }))
        .unwrap();
        assert!(!target.matches(4, &Model::default()));
        assert!(HELPER.len() < 20 * 1024);
    }
}
