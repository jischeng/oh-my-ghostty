//! Where a server says how to reach it, and where clients keep their files.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

/// The folder this process was started in, once it left it.
static START_FOLDER: OnceLock<PathBuf> = OnceLock::new();

/// Moves this process to the user's home folder. Windows deletes no folder
/// that is some process's working directory, and the server outlives the
/// window: the folder Nex was started in could not be deleted for as long as
/// a session ran. The consoles it starts for panes work where it does, too.
pub fn leave_start_folder() {
    if let (Ok(start), Some(home)) = (std::env::current_dir(), dirs::home_dir())
        && std::env::set_current_dir(home).is_ok()
    {
        let _ = START_FOLDER.set(start);
    }
}

/// `path` as the command line or environment meant it: a relative one is in
/// the folder this process was started in.
pub fn from_start_folder(path: impl AsRef<Path>) -> PathBuf {
    match START_FOLDER.get() {
        Some(start) => start.join(path),
        None => path.as_ref().to_path_buf(),
    }
}

/// What a running server writes for local clients: the address to connect
/// to and the token that admits them. Only the user can read the file.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Endpoint {
    pub address: String,
    pub token: String,
    pub pid: u32,
    pub version: String,
    /// Rex control endpoints the server listens on, when enabled.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub rex_listeners: Vec<String>,
}

/// The data and plugin directory name: `omg-nex-dev` for development builds,
/// `omg` when a release build sets `OMG_DATA_DIR_NAME` at compile time.
pub const DATA_DIR_NAME: &str = match option_env!("OMG_DATA_DIR_NAME") {
    Some(name) => name,
    None => "omg-nex-dev",
};

/// `NEX_HOME`, else the platform's local data directory, [`DATA_DIR_NAME`].
pub fn home() -> PathBuf {
    if let Some(dir) = std::env::var_os("NEX_HOME") {
        return from_start_folder(dir);
    }
    dirs::data_local_dir().unwrap_or_else(std::env::temp_dir).join(DATA_DIR_NAME)
}

pub fn endpoint_file() -> PathBuf {
    home().join("server.json")
}

pub fn read_endpoint() -> Option<Endpoint> {
    let text = std::fs::read_to_string(endpoint_file()).ok()?;
    serde_json::from_str(&text).ok()
}

pub fn write_endpoint(ep: &Endpoint) -> std::io::Result<()> {
    std::fs::create_dir_all(home())?;
    let tmp = home().join("server.json.tmp");
    std::fs::write(&tmp, serde_json::to_vec_pretty(ep).map_err(std::io::Error::other)?)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600))?;
    }
    std::fs::rename(tmp, endpoint_file())
}

pub fn remove_endpoint_if(pid: u32) {
    if read_endpoint().is_some_and(|e| e.pid == pid) {
        let _ = std::fs::remove_file(endpoint_file());
    }
}

/// The shell the user chose in the app, kept so the next server starts it
/// too (`None`: the platform's default).
pub fn shell_file() -> PathBuf {
    home().join("shell.json")
}

pub fn read_shell() -> Option<Vec<String>> {
    let text = std::fs::read_to_string(shell_file()).ok()?;
    serde_json::from_str::<Vec<String>>(&text).ok().filter(|c| !c.is_empty())
}

pub fn write_shell(command: Option<&[String]>) -> std::io::Result<()> {
    match command {
        Some(c) if !c.is_empty() => {
            std::fs::create_dir_all(home())?;
            std::fs::write(shell_file(), serde_json::to_vec(c).map_err(std::io::Error::other)?)
        }
        _ => match std::fs::remove_file(shell_file()) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        },
    }
}

/// Where the app's plugin runtime says how to reach it (`rex do`): written
/// by the app, read by `nexd rex`. Only the user can read the file.
pub fn plugins_file() -> PathBuf {
    home().join("plugins.json")
}

/// The Rex control socket a local server listens on, so Nex's `rex`
/// command (and Rex's own) can reach it from any pane. Only the user can
/// connect to it.
pub fn rex_socket() -> PathBuf {
    home().join("rex.sock")
}

/// `unix://PATH` for a socket path, with characters a URL can't hold
/// (spaces in `Application Support`) percent-encoded, as Rex writes
/// `REX_SERVER`.
pub fn unix_endpoint(path: &std::path::Path) -> String {
    let mut out = String::from("unix://");
    for b in path.to_string_lossy().bytes() {
        if b.is_ascii_alphanumeric() || b"/-._~".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// The socket path of a `unix://` endpoint, percent-decoded.
pub fn unix_endpoint_path(endpoint: &str) -> Option<PathBuf> {
    let rest = endpoint.strip_prefix("unix://")?;
    let bytes = rest.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && bytes[i + 1].is_ascii_hexdigit()
            && bytes[i + 2].is_ascii_hexdigit()
            && let Ok(b) = u8::from_str_radix(&rest[i + 1..i + 3], 16)
        {
            out.push(b);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    Some(PathBuf::from(String::from_utf8_lossy(&out).into_owned()))
}

/// Private OMG and Rex compatibility commands. Panes and the programs
/// plugins run get it first on their PATH; it is never added to the
/// system's PATH, so a real Rex elsewhere is unaffected.
pub fn rex_bin_dir() -> PathBuf {
    home().join("bin")
}

/// `nexd`: this program when it is `nexd`, else the one beside it (the app
/// bundles both).
pub fn nexd_exe() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let stem = exe.file_stem()?.to_string_lossy().to_lowercase();
    if stem == "nexd" {
        return Some(exe);
    }
    let sibling = exe.with_file_name(if cfg!(windows) { "nexd.exe" } else { "nexd" });
    sibling.is_file().then_some(sibling)
}

/// Install both commands beside each other, without changing the user's PATH.
pub fn install_rex_command() -> Option<PathBuf> {
    install_rex_command_in(&rex_bin_dir(), &nexd_exe()?).ok()
}

pub fn install_rex_command_in(
    dir: &std::path::Path,
    nexd: &std::path::Path,
) -> std::io::Result<PathBuf> {
    std::fs::create_dir_all(dir)?;
    for name in ["rex", "omg"] {
        install_command(dir, nexd, name)?;
    }
    Ok(dir.to_path_buf())
}

fn install_command(dir: &Path, nexd: &Path, name: &str) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        let script = format!("@\"{}\" {name} %*\r\n", nexd.display().to_string().replace('%', "%%"));
        let path = dir.join(format!("{name}.cmd"));
        if std::fs::read_to_string(&path).ok().as_deref() != Some(script.as_str()) {
            std::fs::write(&path, script)?;
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // A script, not a link: `nexd` moves when the app updates, and the
        // script names it by its path each time it is written.
        let script = format!(
            "#!/bin/sh\nexec '{}' {name} \"$@\"\n",
            nexd.display().to_string().replace('\'', r"'\''")
        );
        let path = dir.join(name);
        if std::fs::read_to_string(&path).ok().as_deref() != Some(script.as_str()) {
            let tmp = dir.join(format!(".{name}.{}", crate::server::random_token()));
            std::fs::write(&tmp, &script)?;
            std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755))?;
            std::fs::rename(tmp, &path)?;
        }
    }
    Ok(())
}

/// `PATH` with `dir` first (once).
pub fn path_with_first(dir: &std::path::Path) -> std::ffi::OsString {
    let mut parts = vec![dir.to_path_buf()];
    if let Some(path) = std::env::var_os("PATH") {
        parts.extend(std::env::split_paths(&path).filter(|p| p != dir));
    }
    std::env::join_paths(parts).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn pane_commands_select_their_own_nexd_subcommand() {
        let dir = std::env::temp_dir().join(format!("nex-rex-bin-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        install_rex_command_in(&dir, std::path::Path::new("/bin/echo")).unwrap();
        for name in ["rex", "omg"] {
            let out = std::process::Command::new(dir.join(name))
                .args(["do", "a b"])
                .output()
                .unwrap();
            assert_eq!(String::from_utf8_lossy(&out.stdout), format!("{name} do a b\n"));
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn path_puts_the_folder_first_once() {
        let dir = std::path::Path::new("/opt/nex-test-bin");
        let path = path_with_first(dir);
        let parts: Vec<_> = std::env::split_paths(&path).collect();
        assert_eq!(parts[0], dir);
        assert_eq!(parts.iter().filter(|p| *p == dir).count(), 1);
    }
}
