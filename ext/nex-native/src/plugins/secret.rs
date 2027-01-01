//! API keys for plugins, in the macOS Keychain, where they look for them
//! (`security find-generic-password -s linear-api-key`). Saved with the
//! same `security` tool, so it may read them back without asking.

use std::io::Write;
use std::process::{Command, Stdio};

const TOOL: &str = "/usr/bin/security";

pub fn exists(service: &str) -> bool {
    // Without -w it looks the item up and leaves the key alone.
    Command::new(TOOL)
        .args(["find-generic-password", "-s", service])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

/// `keychain` is a keychain file, the person's own when `None`.
pub fn save(service: &str, secret: &str, keychain: Option<&str>) -> Result<(), String> {
    if secret.chars().any(char::is_control) {
        return Err("the key has a line break in it".into());
    }
    let account = std::env::var("USER").unwrap_or_else(|_| "nex".into());
    // Given on standard input: on a command line any program could read it.
    let command = format!(
        "add-generic-password -U -a {} -s {} -w {} {}\n",
        quoted(&account),
        quoted(service),
        quoted(secret),
        keychain.map(quoted).unwrap_or_default()
    );
    let failed = |e: std::io::Error| format!("the Keychain could not be opened: {e}");
    let mut child = Command::new(TOOL).arg("-i").stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::piped()).spawn().map_err(failed)?;
    child.stdin.take().expect("piped").write_all(command.as_bytes()).map_err(failed)?;
    let out = child.wait_with_output().map_err(failed)?;
    let said = String::from_utf8_lossy(&out.stderr);
    // `security -i` ends well even when the command in it failed.
    if out.status.success() && said.trim().is_empty() { Ok(()) } else { Err(format!("the Keychain refused the key: {}", said.trim())) }
}

fn quoted(s: &str) -> String {
    format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""))
}

fn rename_service(id: &str) -> Result<String, String> {
    if !id.starts_with("omg.ai-rename.provider.") || id.len() > 8192 || id.chars().any(char::is_control) {
        return Err("invalid AI Rename key id".into());
    }
    Ok(format!("{APP_ID}.{id}"))
}

/// The app's bundle ID, the prefix of its Keychain services. Release builds
/// set `OMG_APP_ID` at compile time to match `nsh.json`'s id.
const APP_ID: &str = match option_env!("OMG_APP_ID") {
    Some(id) => id,
    None => "com.jischeng.omg.nex.dev",
};

fn rename_command(action: &str, service: &str, keychain: Option<&str>) -> Command {
    let account = std::env::var("USER").unwrap_or_else(|_| "nex".into());
    let mut cmd = Command::new(TOOL);
    cmd.args([action, "-a", &account, "-s", service]);
    if action == "find-generic-password" {
        cmd.arg("-w");
    }
    if let Some(path) = keychain {
        cmd.arg(path);
    }
    cmd.stdin(Stdio::null()).stderr(Stdio::null());
    cmd
}

pub fn rename_key(id: &str, keychain: Option<&str>) -> Result<Option<String>, String> {
    let service = rename_service(id)?;
    let err = "Could not read the AI Rename key.";
    let out = rename_command("find-generic-password", &service, keychain).output().map_err(|_| err)?;
    match out.status.code() {
        Some(0) => Ok(Some(String::from_utf8(out.stdout).map_err(|_| err)?.trim_end_matches('\n').to_owned())),
        Some(44) => Ok(None), // errSecItemNotFound
        _ => Err(err.into()),
    }
}

pub fn set_rename_key(id: &str, key: Option<&str>, keychain: Option<&str>) -> Result<(), String> {
    let service = rename_service(id)?;
    if let Some(key) = key {
        // Never pass through tool stderr, which could include the input.
        return save(&service, key, keychain).map_err(|_| "Could not save the AI Rename key.".into());
    }
    let err = "Could not delete the AI Rename key.";
    let status = rename_command("delete-generic-password", &service, keychain)
        .stdout(Stdio::null()).status().map_err(|_| err)?;
    match status.code() {
        Some(0 | 44) => Ok(()),
        _ => Err(err.into()),
    }
}

#[test]
fn rename_keys_are_confined_to_the_development_app() {
    assert!(rename_service("linear-api-key").is_err());
    assert!(rename_service("omg.ai-rename.provider.foo\nbar").is_err());
    assert_eq!(rename_service("omg.ai-rename.provider.demo").unwrap(),
        format!("{APP_ID}.omg.ai-rename.provider.demo"));
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;

    #[test]
    fn keeps_a_key_exactly() {
        let file = std::env::temp_dir().join(format!("nex-secret-{}.keychain-db", std::process::id()));
        let path = file.to_str().unwrap();
        let tool = |args: &[&str]| Command::new(TOOL).args(args).output().unwrap();
        tool(&["create-keychain", "-p", "test", path]);
        let key = r#"lin_a"b\c $HOME 'd' `e`"#;
        let saved = save("nex-test", "first", Some(path)).and_then(|()| save("nex-test", key, Some(path)));
        let read = tool(&["find-generic-password", "-s", "nex-test", "-w", path]);
        let id = r#"omg.ai-rename.provider.["demo","openai","https://api.example/v1/chat/completions"]"#;
        let roundtrip = (|| -> Result<(), String> {
            set_rename_key(id, Some(key), Some(path))?;
            assert_eq!(rename_key(id, Some(path))?.as_deref(), Some(key));
            assert_eq!(rename_key("omg.ai-rename.provider.other", Some(path))?, None);
            set_rename_key(id, None, Some(path))?;
            assert_eq!(rename_key(id, Some(path))?, None);
            Ok(())
        })();
        tool(&["delete-keychain", path]);
        roundtrip.unwrap();
        saved.unwrap();
        assert_eq!(String::from_utf8_lossy(&read.stdout).trim_end_matches('\n'), key);
    }
}
