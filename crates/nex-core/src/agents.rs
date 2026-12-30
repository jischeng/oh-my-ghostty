//! OMG's optional agent integration. Rex and upstream Nex share a different
//! skill and SessionStart command. Leave those and user-edited files alone.
//! The stub delegates to the private CLI of the pane running the agent.

use serde_json::{Map, Value as Json, json};
use std::path::{Path, PathBuf};

/// The CLI and the app must resolve the same agent configuration roots.
/// Skills shared by several agents stay under the user's .agents directory.
pub struct AgentDirs {
    shared: PathBuf,
    claude: PathBuf,
    codex: PathBuf,
}

impl AgentDirs {
    fn for_home(home: &Path) -> Self {
        Self { shared: home.join(".agents"), claude: home.join(".claude"), codex: home.join(".codex") }
    }

    pub fn current() -> Option<Self> {
        let mut roots = Self::for_home(&dirs::home_dir()?);
        for (key, path) in [("CLAUDE_CONFIG_DIR", &mut roots.claude), ("CODEX_HOME", &mut roots.codex)] {
            if let Some(dir) = std::env::var_os(key).filter(|s| !s.is_empty()) {
                *path = crate::paths::from_start_folder(dir);
            }
        }
        Some(roots)
    }
}

pub const SKILL: &str = include_str!("agents/omg/SKILL.md");

fn hook_command(agent: &str) -> String {
    // Never look up a common executable name on an unrelated terminal's PATH.
    format!(r#"/bin/sh -c 'if [ "$TERM_PROGRAM" = OMG ] && [ -n "$OMG_CLI" ]; then "$OMG_CLI" __internal session-start --agent {agent} 2>/dev/null || true; fi'"#)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Agent {
    Claude,
    Agents,
}

struct Place {
    agent: Agent,
    name: &'static str,
    skill: PathBuf,
    hook: Option<(PathBuf, &'static str)>,
}

fn places(dirs: &AgentDirs) -> Vec<Place> {
    let mut places = Vec::new();
    // Do not create project-specific agent configuration for an absent agent.
    let claude = &dirs.claude;
    if claude.is_dir() {
        places.push(Place {
            agent: Agent::Claude,
            name: "Claude Code",
            skill: claude.join("skills/omg/SKILL.md"),
            hook: Some((claude.join("settings.json"), "claude")),
        });
    }
    let codex = &dirs.codex;
    places.push(Place {
        agent: Agent::Agents,
        name: "Codex, OpenCode and Pi",
        skill: dirs.shared.join("skills/omg/SKILL.md"),
        hook: codex.is_dir().then(|| (codex.join("hooks.json"), "codex")),
    });
    places
}

/// Whether each agent has the skill and hook.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Status {
    pub agent: Agent,
    pub name: &'static str,
    pub skill: bool,
    /// `None`: the agent has no hooks file to add one to.
    pub hook: Option<bool>,
}

impl Status {
    pub fn installed(&self) -> bool {
        self.skill && self.hook != Some(false)
    }
}

fn read_json(path: &Path) -> Result<Option<Json>, String> {
    match std::fs::read_to_string(path) {
        Ok(text) if text.trim().is_empty() => Ok(Some(json!({}))),
        Ok(text) => serde_json::from_str(&text)
            .map(Some)
            .map_err(|e| format!("{} is not valid JSON ({e}); left it alone", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            if let Ok(to) = std::fs::read_link(path) {
                return Err(format!("{} links to {}, which isn't there; left it alone", path.display(), to.display()));
            }
            Ok(None)
        }
        Err(e) => Err(format!("could not read {}: {e}", path.display())),
    }
}

/// Writes an agent's configuration file in place of the old one at once.
/// A link (settings kept in a dotfiles repository) is followed, so the file
/// it names changes and the link stays; a link to nothing is left alone. The
/// file keeps its permissions (a settings file with keys in it may be the
/// user's alone), and the text is never readable by others on its way.
fn write_json(path: &Path, value: &Json) -> Result<(), String> {
    let text = serde_json::to_string_pretty(value).map_err(|e| e.to_string())? + "\n";
    let target = match std::fs::canonicalize(path) {
        Ok(real) => real,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            if std::fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_symlink()) {
                let to = std::fs::read_link(path).map(|t| t.display().to_string()).unwrap_or_default();
                return Err(format!("{} links to {to}, which isn't there; left it alone", path.display()));
            }
            path.to_path_buf()
        }
        Err(e) => return Err(format!("could not read {}: {e}", path.display())),
    };
    let dir = target.parent().unwrap_or(Path::new("."));
    std::fs::create_dir_all(dir).map_err(|e| format!("could not create {}: {e}", dir.display()))?;
    let old = match std::fs::metadata(&target) {
        Ok(m) => Some(m.permissions()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(format!("could not read {}: {e}", path.display())),
    };
    let name = target.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let tmp = dir.join(format!(".{name}.nex-{}-{}", std::process::id(), crate::server::random_token()));
    let written = (|| {
        use std::io::Write;
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let mut file = options.open(&tmp)?;
        file.write_all(text.as_bytes())?;
        file.sync_all()?;
        if let Some(p) = old {
            std::fs::set_permissions(&tmp, p)?;
        }
        std::fs::rename(&tmp, &target)
    })();
    if let Err(e) = written {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("could not write {}: {e}", path.display()));
    }
    Ok(())
}

fn is_our_hook(hook: &Json, agent: &str) -> bool {
    hook["type"] == "command" && hook["command"] == hook_command(agent)
}

fn has_hook(settings: &Json, agent: &str) -> bool {
    settings["hooks"]["SessionStart"].as_array().is_some_and(|entries| {
        entries.iter().any(|entry| {
            entry["hooks"].as_array().is_some_and(|hooks| hooks.iter().any(|h| is_our_hook(h, agent)))
        })
    })
}

fn has_skill(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|m| m.is_file())
        && std::fs::read_to_string(path).is_ok_and(|t| t == SKILL)
}

pub fn status(dirs: &AgentDirs) -> Vec<Status> {
    places(dirs)
        .into_iter()
        .map(|p| Status {
            agent: p.agent,
            name: p.name,
            skill: has_skill(&p.skill),
            hook: p.hook.as_ref().map(|(file, agent)| read_json(file).ok().flatten().is_some_and(|s| has_hook(&s, agent))),
        })
        .collect()
}

/// A preview uses the same ownership checks as installation. It never
/// creates directories, touches settings or runs a terminal command.
#[derive(Clone, Copy, PartialEq)]
pub enum Action {
    Setup,
    Remove,
}

pub fn setup(dirs: &AgentDirs) -> Result<Vec<String>, String> {
    configure(dirs, Action::Setup, false)
}

pub fn remove(dirs: &AgentDirs) -> Result<Vec<String>, String> {
    configure(dirs, Action::Remove, false)
}

pub fn configure(dirs: &AgentDirs, action: Action, preview: bool) -> Result<Vec<String>, String> {
    let mut changed = Vec::new();
    let mut errors = Vec::new();
    for place in places(dirs) {
        if let Err(error) = configure_place(&place, action, preview, &mut changed) {
            errors.push(error);
        }
    }
    if errors.is_empty() { Ok(changed) } else { Err(errors.join("\n")) }
}

fn configure_place(place: &Place, action: Action, preview: bool, changed: &mut Vec<String>) -> Result<(), String> {
    let path = &place.skill;
    let dir = path.parent().expect("skill directory");
    let install = action == Action::Setup;
    let owned = has_skill(path);
    if install && !owned && std::fs::symlink_metadata(path).is_ok() {
        return Err(format!("{} exists and isn't this skill; left it alone", path.display()));
    }
    // Validate the settings before installing a stub. A malformed file
    // must not leave an agent half enabled.
    let hook = if let Some((file, agent)) = &place.hook {
        let mut settings = read_json(file)?.unwrap_or_else(|| json!({}));
        if install == has_hook(&settings, agent) {
            None
        } else {
            if install {
                add_hook(&mut settings, agent).map_err(|e| format!("{}: {e}", file.display()))?;
            } else {
                remove_hook(&mut settings, agent);
            }
            Some((file, settings))
        }
    } else {
        None
    };

    if install && !owned {
        if !preview {
            use std::io::Write;
            std::fs::create_dir_all(dir)
                .and_then(|_| std::fs::File::create_new(path))
                .and_then(|mut file| file.write_all(SKILL.as_bytes()))
                .map_err(|e| format!("could not write {}: {e}", path.display()))?;
        }
        changed.push(format!("install skill at {}", path.display()));
    }
    if let Some((file, settings)) = hook {
        if !preview {
            write_json(file, &settings)?;
        }
        let verb = if install { "add" } else { "remove" };
        changed.push(format!("{verb} OMG session hook in {}", file.display()));
    }
    if !install && owned {
        if !preview {
            std::fs::remove_file(path).map_err(|e| format!("could not remove {}: {e}", path.display()))?;
            let _ = std::fs::remove_dir(dir);
        }
        changed.push(format!("remove skill at {}", path.display()));
    }
    Ok(())
}

fn add_hook(settings: &mut Json, agent: &str) -> Result<(), String> {
    let root = settings.as_object_mut().ok_or("its top level isn't an object")?;
    let hooks = root.entry("hooks").or_insert_with(|| Json::Object(Map::new()));
    let hooks = hooks.as_object_mut().ok_or("its \"hooks\" isn't an object")?;
    let start = hooks.entry("SessionStart").or_insert_with(|| json!([]));
    let start = start.as_array_mut().ok_or("its \"hooks.SessionStart\" isn't a list")?;
    let mut hook = json!({ "type": "command", "command": hook_command(agent), "timeout": 5 });
    if agent == "codex" {
        hook["statusMessage"] = json!("Loading OMG terminal context");
    }
    start.push(json!({ "hooks": [hook] }));
    Ok(())
}

fn remove_hook(settings: &mut Json, agent: &str) {
    // An entry may contain other commands. Preserve even pre-existing
    // empty groups because hook approval can depend on position.
    if let Some(start) = settings["hooks"]["SessionStart"].as_array_mut() {
        start.retain_mut(|entry| {
            let Some(hooks) = entry.get_mut("hooks").and_then(Json::as_array_mut) else { return true };
            let before = hooks.len();
            hooks.retain(|h| !is_our_hook(h, agent));
            before == 0 || !hooks.is_empty()
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_home(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("nex-agents-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn setup_is_idempotent_and_keeps_other_settings() {
        let home = temp_home("setup");
        let dirs = AgentDirs::for_home(&home);
        std::fs::create_dir_all(home.join(".claude")).unwrap();
        std::fs::write(
            home.join(".claude/settings.json"),
            r#"{"model":"opus","hooks":{"Stop":[{"hooks":[{"type":"command","command":"x"}]}]},"alpha":1}"#,
        )
        .unwrap();
        let first = setup(&dirs).unwrap();
        assert_eq!(first.len(), 3, "{first:?}"); // two skills, Claude's hook; no ~/.codex
        assert!(setup(&dirs).unwrap().is_empty());
        let text = std::fs::read_to_string(home.join(".claude/settings.json")).unwrap();
        let settings: Json = serde_json::from_str(&text).unwrap();
        assert_eq!(settings["model"], "opus");
        assert_eq!(settings["hooks"]["Stop"][0]["hooks"][0]["command"], "x");
        assert!(has_hook(&settings, "claude"));
        // Key order is kept.
        assert!(text.find("\"model\"").unwrap() < text.find("\"alpha\"").unwrap());
        assert!(!home.join(".codex/hooks.json").exists());
        let st = status(&dirs);
        assert!(st.iter().all(|s| s.skill));
        assert_eq!(st[0].hook, Some(true));

        let removed = remove(&dirs).unwrap();
        assert_eq!(removed.len(), 3, "{removed:?}");
        let settings: Json = serde_json::from_str(&std::fs::read_to_string(home.join(".claude/settings.json")).unwrap()).unwrap();
        assert!(!has_hook(&settings, "claude"));
        assert_eq!(settings["hooks"]["Stop"][0]["hooks"][0]["command"], "x");
        assert!(!home.join(".claude/skills/omg").exists());
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn remove_keeps_the_users_hooks_beside_ours() {
        let home = temp_home("mixed");
        let dirs = AgentDirs::for_home(&home);
        std::fs::create_dir_all(home.join(".claude")).unwrap();
        let ours = hook_command("claude");
        std::fs::write(
            home.join(".claude/settings.json"),
            json!({"hooks": {"SessionStart": [
                {"hooks": [{"type": "command", "command": "mine.sh"}, {"type": "command", "command": ours}]},
                {"hooks": [{"type": "command", "command": ours}]},
                {"hooks": []}
            ]}}).to_string(),
        )
        .unwrap();
        remove(&dirs).unwrap();
        let settings: Json = serde_json::from_str(&std::fs::read_to_string(home.join(".claude/settings.json")).unwrap()).unwrap();
        let start = settings["hooks"]["SessionStart"].as_array().unwrap();
        assert_eq!(start.len(), 2);
        assert_eq!(start[1], json!({"hooks": []}));
        assert_eq!(start[0]["hooks"].as_array().unwrap().len(), 1);
        assert_eq!(start[0]["hooks"][0]["command"], "mine.sh");
        let _ = std::fs::remove_dir_all(&home);
    }

    #[cfg(unix)]
    #[test]
    fn a_linked_private_settings_file_stays_linked_and_private() {
        use std::os::unix::fs::PermissionsExt;
        let home = temp_home("link");
        let dirs = AgentDirs::for_home(&home);
        std::fs::create_dir_all(home.join("dotfiles")).unwrap();
        std::fs::create_dir_all(home.join(".claude")).unwrap();
        let real = home.join("dotfiles/claude-settings.json");
        std::fs::write(&real, r#"{"env":{"KEY":"secret"}}"#).unwrap();
        std::fs::set_permissions(&real, std::fs::Permissions::from_mode(0o600)).unwrap();
        let link = home.join(".claude/settings.json");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        for step in [setup, remove] {
            step(&dirs).unwrap();
            assert!(std::fs::symlink_metadata(&link).unwrap().file_type().is_symlink());
            assert_eq!(std::fs::metadata(&real).unwrap().permissions().mode() & 0o777, 0o600);
            let settings: Json = serde_json::from_str(&std::fs::read_to_string(&real).unwrap()).unwrap();
            assert_eq!(settings["env"]["KEY"], "secret");
        }
        let settings: Json = serde_json::from_str(&std::fs::read_to_string(&real).unwrap()).unwrap();
        assert!(!has_hook(&settings, "claude"));
        let _ = std::fs::remove_dir_all(&home);
    }

    #[cfg(unix)]
    #[test]
    fn a_link_to_nothing_is_left_alone() {
        let home = temp_home("dangling");
        let dirs = AgentDirs::for_home(&home);
        std::fs::create_dir_all(home.join(".claude")).unwrap();
        let link = home.join(".claude/settings.json");
        std::os::unix::fs::symlink(home.join("unmounted/settings.json"), &link).unwrap();
        std::fs::create_dir_all(home.join(".agents/skills/omg")).unwrap();
        let skill = home.join(".agents/skills/omg/SKILL.md");
        std::os::unix::fs::symlink(home.join("unmounted/SKILL.md"), &skill).unwrap();
        let err = setup(&dirs).unwrap_err();
        assert!(err.contains("isn't there"), "{err}");
        assert!(err.contains("SKILL.md exists"), "{err}");
        assert!(std::fs::symlink_metadata(&skill).unwrap().file_type().is_symlink());
        assert!(std::fs::symlink_metadata(&link).unwrap().file_type().is_symlink());
        assert!(!home.join("unmounted").exists());
        assert!(!home.join(".claude/skills").exists());
        let leftovers: Vec<_> = std::fs::read_dir(home.join(".claude")).unwrap().flatten().map(|e| e.file_name()).collect();
        assert!(leftovers.iter().all(|n| !n.to_string_lossy().contains(".nex-")), "{leftovers:?}");
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn foreign_and_edited_skills_never_grant_ownership() {
        let home = temp_home("foreign");
        let dirs = AgentDirs::for_home(&home);
        let codex = home.join(".codex");
        let dir = home.join(".agents/skills/omg");
        std::fs::create_dir_all(&codex).unwrap();
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("SKILL.md");
        let edited = format!("{SKILL}\nMore instructions");
        std::fs::write(&path, &edited).unwrap();
        let file = codex.join("hooks.json");
        let foreign = json!({"hooks":{"SessionStart":[{"hooks":[
            {"type":"command", "command": format!("echo {}", hook_command("codex"))}
        ]}]}});
        std::fs::write(&file, foreign.to_string()).unwrap();
        assert!(setup(&dirs).is_err());
        assert!(remove(&dirs).unwrap().is_empty());
        assert_eq!(read_json(&file).unwrap().unwrap(), foreign);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), edited);
        assert!(!home.join(".claude").exists());
        assert!(status(&dirs).iter().all(|s| !s.installed()));
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn rex_is_independent_and_bad_json_is_left_alone() {
        let home = temp_home("rex");
        let dirs = AgentDirs::for_home(&home);
        std::fs::create_dir_all(home.join(".claude/skills/rex")).unwrap();
        std::fs::write(home.join(".claude/skills/rex/SKILL.md"), "Run `rex __internal skill --feature-session-naming=false`").unwrap();
        std::fs::write(
            home.join(".claude/settings.json"),
            r#"{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"/bin/sh -c 'rex __internal session-start --agent claude --feature-session-naming=false 2>/dev/null || true'"}]}]}}"#,
        )
        .unwrap();
        std::fs::create_dir_all(home.join(".codex")).unwrap();
        std::fs::write(home.join(".codex/hooks.json"), "{ not json").unwrap();
        let rex = home.join(".claude/skills/rex/SKILL.md");
        let original = std::fs::read(&rex).unwrap();
        assert!(status(&dirs).iter().all(|s| !s.installed()));
        let err = setup(&dirs).unwrap_err();
        assert!(err.contains("hooks.json is not valid JSON"), "{err}");
        assert_eq!(std::fs::read_to_string(home.join(".codex/hooks.json")).unwrap(), "{ not json");
        assert!(!home.join(".agents/skills/omg").exists());
        let st = status(&dirs);
        assert!(st[0].installed());
        let settings: Json = serde_json::from_str(&std::fs::read_to_string(home.join(".claude/settings.json")).unwrap()).unwrap();
        assert_eq!(settings["hooks"]["SessionStart"].as_array().unwrap().len(), 2);
        assert!(remove(&dirs).is_err());
        assert_eq!(std::fs::read(rex).unwrap(), original);
        let settings = read_json(&home.join(".claude/settings.json")).unwrap().unwrap();
        let hooks = settings["hooks"]["SessionStart"].as_array().unwrap();
        assert_eq!(hooks.len(), 1);
        assert!(hooks[0]["hooks"][0]["command"].as_str().unwrap().contains("rex __internal"));
        let _ = std::fs::remove_dir_all(&home);
    }
}
