//! End-to-end tests of the generated commands, with private agent settings,
//! a dedicated nexd process and (only when requested) the Cloud SSH fixture.
#![cfg(unix)]

use serde_json::{Value, json};
use std::{
    fs,
    path::Path,
    process::{Child, Command, Output, Stdio},
    thread,
    time::{Duration, Instant},
};

#[cfg(target_os = "linux")]
#[path = "remote_reliability_support.rs"]
mod support;

const NEXD: &str = env!("CARGO_BIN_EXE_nexd");
const HOST: &str = "omg-ssh-test";

struct Desk {
    home: tempfile::TempDir,
    server: Child,
}

fn isolated(bin: &Path, home: &Path) -> Command {
    let mut command = Command::new(bin);
    command
        .current_dir(home)
        .env("HOME", home)
        .env("NEX_HOME", home.join("OMG profile"))
        .env("XDG_CONFIG_HOME", home.join("xdg"))
        .env("NEX_NO_DAEMON", "1")
        .env("SHELL", "/usr/bin/zsh")
        .env("REX_SERVER", "unix:///no/such/rex")
        .env("REX_BLOCK", "999")
        .stdin(Stdio::null());
    for key in [
        "NEX_REX_LISTEN",
        "NEX_SHELL",
        "OMG_SERVER_PID",
        "OMG_PANE_ID",
        "OMG_CLI",
        "CODEX_HOME",
        "CLAUDE_CONFIG_DIR",
        "OMG_SSH_CONFIG",
        "LD_LIBRARY_PATH",
    ] {
        command.env_remove(key);
    }
    command
}

fn eventually<T>(mut f: impl FnMut() -> Option<T>) -> T {
    let until = Instant::now() + Duration::from_secs(15);
    loop {
        if let Some(value) = f() {
            return value;
        }
        assert!(Instant::now() < until, "timed out waiting for the test server");
        thread::sleep(Duration::from_millis(80));
    }
}

fn ok(output: Output) -> String {
    assert!(output.status.success(), "{output:?}");
    String::from_utf8(output.stdout).unwrap()
}

impl Desk {
    fn start(remote: bool) -> Self {
        let home = tempfile::tempdir().unwrap();
        let mut server = isolated(Path::new(NEXD), home.path());
        if remote {
            assert_eq!(std::env::var("HOME").unwrap(), "/home/chengjisheng/omg-dev/home");
            // The server runs with a disposable HOME. Include the tested
            // container alias by absolute path, independent of that HOME.
            let proxy = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/ssh_support/proxy.py");
            let offline = home.path().join("offline");
            let config = home.path().join("ssh-config");
            fs::write(&config, format!(
                "Host {HOST}\n StrictHostKeyChecking yes\n ProxyCommand /usr/bin/python3 '{}' '{}'\n Include /home/chengjisheng/omg-dev/home/.ssh/config\n",
                proxy.display(), offline.display()
            )).unwrap();
            server.env("OMG_SSH_CONFIG", config);
        }
        let child = server
            .args(["--shell", "/bin/sh -i"])
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        let mut desk = Self { home, server: child };
        eventually(|| {
            assert!(desk.server.try_wait().unwrap().is_none(), "server exited");
            desk.home.path().join("OMG profile/server.json").exists().then_some(())
        });
        desk
    }

    fn cli(&self, name: &str) -> Command {
        isolated(&self.home.path().join("OMG profile/bin").join(name), self.home.path())
    }

    fn run(&self, args: &[&str]) -> Output {
        self.cli("omg").args(args).output().unwrap()
    }

    fn json(&self, args: &[&str]) -> Value {
        serde_json::from_str(&ok(self.run(args))).unwrap()
    }

    fn pane(&self, bid: &str) -> Value {
        self.json(&["block", "ls", "-A", "--json"])["blocks"]
            .as_array()
            .unwrap()
            .iter()
            .find(|b| b["block_id"] == bid)
            .unwrap_or_else(|| {
                panic!(
                    "missing pane {bid}: {:?}",
                    self.run(&["wait", bid, "--json", "--for", "200ms"])
                )
            })
            .clone()
    }

    fn target(&self, row: &Value, command: &str, rest: &[&str]) -> Output {
        let mut cli = self.cli("omg");
        cli.args([
            command,
            "-s",
            row["session_id"].as_str().unwrap(),
            "-b",
            row["block_id"].as_str().unwrap(),
            "--generation",
            row["context"]["generation"].as_str().unwrap(),
        ]);
        if let Some(host) = row["context"]["location"]["Ssh"]["host"].as_str() {
            cli.args(["--host", host]);
        } else {
            cli.arg("--local");
        }
        cli.args(rest).output().unwrap()
    }
}

impl Drop for Desk {
    fn drop(&mut self) {
        let _ = isolated(Path::new(NEXD), self.home.path()).arg("--stop").output();
        let _ = self.server.kill();
        let _ = self.server.wait();
    }
}

#[test]
fn the_omg_skill_and_hook_can_coexist_with_rex() {
    let desk = Desk::start(false);
    let home = desk.home.path();
    let rex = home.join(".agents/skills/rex/SKILL.md");
    let skill = home.join(".agents/skills/omg/SKILL.md");
    let hooks = home.join(".codex/hooks.json");
    fs::create_dir_all(rex.parent().unwrap()).unwrap();
    fs::create_dir_all(hooks.parent().unwrap()).unwrap();
    fs::create_dir_all(home.join(".claude")).unwrap();
    fs::write(&rex, "Run rex __internal skill").unwrap();
    let original = json!({"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"rex __internal session-start --agent codex"}]}]}, "custom":42});
    fs::write(&hooks, original.to_string()).unwrap();
    assert!(!desk.run(&["skill", "setup", "--bad-flag"]).status.success());
    assert!(!skill.exists());
    assert_eq!(desk.json(&["skill", "status", "--json"])["installed"], false);
    assert!(!ok(desk.run(&["skill", "setup", "--dry-run"])).is_empty());
    assert!(!skill.exists());
    assert_eq!(fs::read_to_string(&hooks).unwrap(), original.to_string());
    ok(desk.run(&["skill", "setup"]));
    ok(desk.run(&["skill", "setup"]));
    assert_eq!(desk.json(&["skill", "status", "--json"])["installed"], true);
    assert!(!ok(desk.run(&["skill", "remove", "--dry-run"])).is_empty());
    let stub = fs::read_to_string(&skill).unwrap();
    assert_eq!(stub, nex_core::agents::SKILL);
    let guide = ok(desk.run(&["__internal", "skill"]));
    assert_eq!(guide, ok(desk.run(&["skill", "show"])));
    assert_eq!(
        guide,
        ok(desk.cli("rex").args(["__internal", "skill"]).output().unwrap())
    );
    let settings: Value = serde_json::from_slice(&fs::read(&hooks).unwrap()).unwrap();
    let entries = settings["hooks"]["SessionStart"].as_array().unwrap();
    assert_eq!(entries.len(), 2);
    let hook = entries[1]["hooks"][0]["command"].as_str().unwrap();
    let outside = isolated(Path::new("/bin/sh"), home)
        .args(["-c", hook])
        .env("TERM_PROGRAM", "Rex")
        .output()
        .unwrap();
    assert!(ok(outside).is_empty());

    // Run the installed hook in an actual server-created pane. Its
    // environment must select the OMG command even with a different PATH.
    let sid = desk.json(&["ls", "--json"])["sessions"][0]["session_id"]
        .as_str()
        .unwrap()
        .to_owned();
    let script = format!(
        "test -x \"$OMG_CLI\" && test \"$OMG_PANE_ID\" = \"$NEX_PANE_ID\" && {hook} > context && \"$OMG_CLI\" whoami --json > identity && rex __internal session-start --agent codex > legacy"
    );
    let created = desk.json(&[
        "run",
        "--local",
        "-s",
        &sid,
        "--shell=none",
        "--keep-open",
        "--wait",
        "--json",
        "--",
        "/bin/sh",
        "-c",
        &script,
    ]);
    let identity: Value = serde_json::from_slice(&fs::read(home.join("identity")).unwrap()).unwrap();
    assert_eq!(identity["session_id"], sid);
    assert_eq!(identity["block_id"], created["block_ids"][0]);
    let context = fs::read_to_string(home.join("context")).unwrap();
    assert!(context.contains("OMG (Oh My Ghostty)") && context.contains("$OMG_CLI"));
    assert!(fs::read_to_string(home.join("legacy")).unwrap().is_empty());
    ok(desk.run(&["skill", "remove"]));
    ok(desk.run(&["skill", "remove"]));
    assert!(!skill.exists());
    assert_eq!(fs::read_to_string(rex).unwrap(), "Run rex __internal skill");
    assert_eq!(
        serde_json::from_slice::<Value>(&fs::read(hooks).unwrap()).unwrap(),
        original
    );
}

#[test]
fn setup_uses_explicit_profile_directories() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    let claude = home.join("my Claude config");
    let codex = home.join("codex profile");
    for path in [&claude, &codex] {
        fs::create_dir_all(path).unwrap();
    }
    let run = |action| {
        ok(isolated(Path::new(NEXD), home)
            .env("CODEX_HOME", &codex)
            .env("CLAUDE_CONFIG_DIR", &claude)
            .args(["omg", "skill", action])
            .output()
            .unwrap())
    };
    run("setup");
    assert!(claude.join("skills/omg/SKILL.md").is_file());
    assert!(home.join(".agents/skills/omg/SKILL.md").is_file());
    assert!(claude.join("settings.json").is_file());
    assert!(codex.join("hooks.json").is_file());
    assert!(!home.join(".claude").exists());
    assert!(!home.join(".codex").exists());
    run("remove");
    assert!(!claude.join("skills/omg").exists());
    assert!(!home.join(".agents/skills/omg").exists());
}

#[test]
fn explicit_ids_and_local_jobs_use_the_owning_server() {
    let desk = Desk::start(false);
    let first = desk.json(&["block", "ls", "-A", "--json"])["blocks"][0].clone();
    let sid = first["session_id"].as_str().unwrap();
    let bid = first["block_id"].as_str().unwrap();
    assert_eq!(first["context"]["location"], "Local");
    assert_eq!(
        ok(desk.target(&first, "exec", &["--", "printf", "%s", "a b' $()"])),
        "a b' $()"
    );
    let second = desk.json(&["new", "--local", "Other", "--json"]);
    let other = second["session_id"].as_str().unwrap();
    let size = || {
        desk.json(&["block", "ls", "-A", "--json"])["blocks"]
            .as_array()
            .unwrap()
            .len()
    };
    let before = size();
    for args in [
        &["run", "--local", "-s", "missing", "--", "true"][..],
        &["run", "--local", "-s", sid, "-b", bid, "--", "true"],
        &["run", "-s", sid, "--", "true"],
        &["run", "--local", "-s", sid, "-c", "missing-work-dir", "--", "true"],
        &["run", "--local", "--host", HOST, "-s", sid, "--", "true"],
        &["run", "--local", "-s", sid, "-S", HOST, "--", "true"],
        &[
            "run", "--local", "-s", other, "-b", bid, "--split", "right", "--", "true",
        ],
        &["capture", "-s", other, "-b", bid],
        &["capture", "-b", bid],
        &["split", "--local", "-s", sid, "-b", bid, "right"],
        &[
            "exec",
            "--local",
            "-s",
            sid,
            "-b",
            bid,
            "--generation",
            "stale",
            "--",
            "true",
        ],
        &[
            "exec",
            "--host",
            HOST,
            "-s",
            sid,
            "-b",
            bid,
            "--generation",
            first["context"]["generation"].as_str().unwrap(),
            "--",
            "true",
        ],
    ] {
        assert!(!desk.run(args).status.success(), "{args:?}");
    }
    // The old skill may still be installed and select the compatibility
    // shim. Reject ignored server flags and never create a local tab in
    // place of the requested split.
    let rex = |args: &[&str]| desk.cli("rex").env_remove("REX_SERVER").args(args).output().unwrap();
    ok(rex(&["ls", "--json"]));
    for args in [
        &["run", "-s", sid, "--host", HOST, "--", "true"][..],
        &["run", "-s", sid, "-S", HOST, "--", "true"],
        &["-S", "", "run", "-s", sid, "--", "true"],
        &["run", "-s", sid, "-b", bid, "--", "true"],
        &["run", "-s", "missing", "-b", bid, "--split", "right", "--", "true"],
    ] {
        let output = rex(args);
        assert!(!output.status.success() && output.stdout.is_empty(), "{args:?}: {output:?}");
    }
    assert_eq!(size(), before);
    assert!(
        !desk
            .cli("omg")
            .env("OMG_SERVER_PID", "0")
            .args(["ls"])
            .status()
            .unwrap()
            .success()
    );
    let result = desk.json(&[
        "run",
        "--local",
        "-s",
        sid,
        "-b",
        bid,
        "--split",
        "right",
        "--shell=none",
        "--focus=false",
        "--keep-open",
        "--json",
        "--",
        "/bin/sh",
        "-c",
        "echo JOB_OK; exit 7",
    ]);
    let job = result["block_ids"][0].as_str().unwrap();
    let wait = desk.run(&["wait", "--json", "--for", "5s", job]);
    assert_eq!(wait.status.code(), Some(7), "{wait:?}");
    assert!(ok(desk.run(&["capture", "-s", sid, "-b", job, "--trim"])).contains("JOB_OK"));
    assert_eq!(desk.pane(bid)["focused"], true);
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn a_short_lived_cli_observes_the_new_cwd_and_respects_echo() {
    let desk = Desk::start(false);
    let dir = desk.home.path().join("new cwd");
    fs::create_dir(&dir).unwrap();
    let initial = desk.json(&["block", "ls", "-A", "--json"])["blocks"][0].clone();
    let bid = initial["block_id"].as_str().unwrap();
    let sid = initial["session_id"].as_str().unwrap();
    let first = eventually(|| {
        let row = desk.pane(bid);
        (row["password_input"] == false).then_some(row)
    });
    ok(desk.target(
        &first,
        "send",
        &["--submit", "--", "cd 'new cwd' && printf 'MOVED_%s\\n' OK"],
    ));
    // No GUI or persistent subscriber. Wait for the interactive shell itself
    // to finish, then check the very first model returned to a new client.
    eventually(|| {
        ok(desk.run(&["capture", "-s", sid, "-b", bid, "--trim"]))
            .contains("MOVED_OK")
            .then_some(())
    });
    let next = desk.pane(bid);
    assert_eq!(next["cwd"], dir.canonicalize().unwrap().to_str().unwrap());
    assert_ne!(next["context"]["generation"], first["context"]["generation"]);
    assert!(!desk.target(&first, "exec", &["--", "pwd"]).status.success());
    assert_eq!(
        ok(desk.target(&next, "exec", &["--", "pwd"])).trim(),
        next["cwd"].as_str().unwrap()
    );
    ok(desk.target(&next, "send", &["--submit", "--", "stty -echo && read -r answer"]));
    let locked = eventually(|| {
        let row = desk.pane(bid);
        (row["password_input"] == true).then_some(row)
    });
    let refused = desk.target(&locked, "send", &["--submit", "--", "do not deliver"]);
    assert!(!refused.status.success());
    assert!(
        String::from_utf8_lossy(&refused.stderr).contains("PasswordInput"),
        "{refused:?}"
    );
}

#[cfg(target_os = "linux")]
#[test]
#[ignore = "requires OMG Cloud's isolated omg-ssh-test target"]
fn managed_ssh_stays_remote_across_splits_and_reconnects() {
    // A server shutdown detaches the omgd PTYs. Reap only sessions created
    // by this test if it fails before both shells can exit normally.
    let cleanup = support::RemoteCleanup::new();
    let desk = Desk::start(true);
    let sessions = desk.json(&["ls", "--json"]);
    let sid = sessions["sessions"][0]["session_id"].as_str().unwrap();
    let created = desk.json(&["ssh", "-s", sid, HOST, "--json"]);
    let bid = created["block_ids"][0].as_str().unwrap();
    let ready = |id: &str| {
        eventually(|| {
            let row = desk.pane(id);
            if let Some(uuid) = row["context"]["location"]["Ssh"]["session"].as_str() {
                cleanup.track_session(uuid);
            }
            (row["context"]["state"] == "Ready" && row["cwd"] != "" && row["password_input"] == false).then_some(row)
        })
    };
    let row = ready(bid);
    assert_eq!(row["context"]["location"]["Ssh"]["host"], HOST);
    let out = desk.target(
        &row,
        "exec",
        &[
            "--",
            "sh",
            "-c",
            "id -un; printf '%s' \"$1\" >&2; exit 7",
            "sh",
            "literal ' $(false)",
        ],
    );
    assert_eq!(out.status.code(), Some(7), "{out:?}");
    assert_eq!(out.stdout, b"omgtest\n");
    assert_eq!(out.stderr, b"literal ' $(false)");
    // Only checked submissions can affect this interactive shell's cwd.
    ok(desk.target(&row, "send", &["--submit", "--", "cd ~/repos/demo-repo"]));
    let changed = eventually(|| {
        let p = desk.pane(bid);
        (p["cwd"] == "/home/omgtest/repos/demo-repo").then_some(p)
    });
    assert!(!desk.target(&row, "exec", &["--", "pwd"]).status.success());
    let split: Value = serde_json::from_str(&ok(desk.target(&changed, "split", &["right", "--json"]))).unwrap();
    let new = ready(split["block_ids"][0].as_str().unwrap());
    assert_eq!(new["context"]["location"]["Ssh"]["host"], HOST);
    assert_ne!(new["context"]["location"], changed["context"]["location"]);
    assert_eq!(new["cwd"], changed["cwd"]);
    assert_eq!(
        ok(desk.target(&new, "exec", &["--", "pwd"])).trim(),
        changed["cwd"].as_str().unwrap()
    );
    assert!(
        !desk
            .target(&changed, "send", &["--submit", "--", "echo NOT_FOCUSED"])
            .status
            .success()
    );
    let marker = desk.home.path().join("wrong-host");
    let path = marker.to_str().unwrap();
    let generation = changed["context"]["generation"].as_str().unwrap();
    for args in [
        &[
            "run", "--local", "-s", sid, "--split", "right", "-b", bid, "--", "touch", path,
        ][..],
        &[
            "exec",
            "--local",
            "-s",
            sid,
            "-b",
            bid,
            "--generation",
            generation,
            "--",
            "touch",
            path,
        ],
        &[
            "exec",
            "--host",
            "wrong",
            "-s",
            sid,
            "-b",
            bid,
            "--generation",
            generation,
            "--",
            "touch",
            path,
        ],
    ] {
        assert!(!desk.run(args).status.success(), "{args:?}");
    }

    // Interrupt only this test's private ProxyCommand, not the SSH target.
    let offline = desk.home.path().join("offline");
    fs::write(&offline, "").unwrap();
    let down = eventually(|| {
        let p = desk.pane(bid);
        (p["context"]["state"] == "Reconnecting").then_some(p)
    });
    for target in [&changed, &down] {
        assert!(!desk.target(target, "exec", &["--", "touch", path]).status.success());
        assert!(!desk.target(target, "split", &["right"]).status.success());
        assert!(
            !desk
                .target(target, "send", &["--submit", "--", "echo OFFLINE"])
                .status
                .success()
        );
    }
    fs::remove_file(offline).unwrap();
    let restored = ready(bid);
    assert_eq!(restored["context"]["location"], changed["context"]["location"]);
    assert_ne!(restored["context"]["generation"], generation);
    assert!(!desk.target(&changed, "exec", &["--", "touch", path]).status.success());
    assert_eq!(
        ok(desk.target(&restored, "exec", &["--", "id", "-un"])).trim(),
        "omgtest"
    );
    assert!(!marker.exists());
    for id in [new["block_id"].as_str().unwrap(), bid] {
        let p = ready(id);
        ok(desk.target(&p, "send", &["--submit", "--", "exit 0"]));
        ok(desk.run(&["wait", "--for", "6s", id]));
    }
}
