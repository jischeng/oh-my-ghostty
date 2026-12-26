use std::path::PathBuf;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Command {
    Serve(ServeArgs),
    Check(CheckArgs),
    Run(RunArgs),
    Version,
    Help,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServeArgs {
    pub socket: PathBuf,
    pub config: PathBuf,
    pub instance: String,
    pub generation: u64,
    pub token: Option<String>,
    pub state_dir: Option<PathBuf>,
    pub resources_lua: Option<PathBuf>,
    pub plugin_dir: Option<PathBuf>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckArgs {
    pub path: PathBuf,
    pub resources_lua: Option<PathBuf>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunArgs {
    pub script: PathBuf,
    pub action: Option<String>,
    pub socket: Option<PathBuf>,
    pub state_dir: Option<PathBuf>,
    pub resources_lua: Option<PathBuf>,
    pub script_args: Vec<String>,
}

pub fn parse_args<I>(args: I) -> Result<Command, String>
where
    I: IntoIterator<Item = String>,
{
    let mut iter = args.into_iter();
    let _program = iter.next();

    let Some(subcommand) = iter.next() else {
        return Ok(Command::Help);
    };

    match subcommand.as_str() {
        "-h" | "--help" | "help" => Ok(Command::Help),
        "-V" | "--version" | "version" => Ok(Command::Version),
        "serve" => parse_serve(iter),
        "check" => parse_check(iter),
        "run" => parse_run(iter),
        other => Err(format!("unknown subcommand `{other}`")),
    }
}

fn next_value(iter: &mut impl Iterator<Item = String>, flag: &str) -> Result<String, String> {
    iter.next()
        .ok_or_else(|| format!("missing value for `{flag}`"))
}

fn parse_serve(mut iter: impl Iterator<Item = String>) -> Result<Command, String> {
    let mut socket: Option<PathBuf> = None;
    let mut config: Option<PathBuf> = None;
    let mut instance: Option<String> = None;
    let mut generation: Option<u64> = None;
    let mut token: Option<String> = None;
    let mut state_dir: Option<PathBuf> = None;
    let mut resources_lua: Option<PathBuf> = None;
    let mut plugin_dir: Option<PathBuf> = None;

    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--socket" => socket = Some(PathBuf::from(next_value(&mut iter, "--socket")?)),
            "--config" => config = Some(PathBuf::from(next_value(&mut iter, "--config")?)),
            "--instance" => instance = Some(next_value(&mut iter, "--instance")?),
            "--generation" => {
                let raw = next_value(&mut iter, "--generation")?;
                let parsed = raw
                    .parse::<u64>()
                    .map_err(|e| format!("invalid `--generation` value `{raw}`: {e}"))?;
                generation = Some(parsed);
            }
            "--token" => token = Some(next_value(&mut iter, "--token")?),
            "--state-dir" => {
                state_dir = Some(PathBuf::from(next_value(&mut iter, "--state-dir")?));
            }
            "--resources-lua" => {
                resources_lua = Some(PathBuf::from(next_value(&mut iter, "--resources-lua")?));
            }
            "--plugin-dir" => {
                plugin_dir = Some(PathBuf::from(next_value(&mut iter, "--plugin-dir")?));
            }
            other => return Err(format!("unexpected argument `{other}` for `serve`")),
        }
    }

    let socket = socket.ok_or_else(|| "`serve` requires `--socket <path>`".to_owned())?;
    let config = config.ok_or_else(|| "`serve` requires `--config <init.lua>`".to_owned())?;
    let instance =
        instance.ok_or_else(|| "`serve` requires `--instance <user|plugin:id>`".to_owned())?;
    let generation = generation.ok_or_else(|| "`serve` requires `--generation <N>`".to_owned())?;

    let valid_instance = instance == "user"
        || instance
            .strip_prefix("plugin:")
            .is_some_and(|id| !id.is_empty());
    if !valid_instance {
        return Err(format!(
            "invalid `--instance` `{instance}`: expected `user` or `plugin:<id>`"
        ));
    }

    Ok(Command::Serve(ServeArgs {
        socket,
        config,
        instance,
        generation,
        token,
        state_dir,
        resources_lua,
        plugin_dir,
    }))
}

fn parse_check(mut iter: impl Iterator<Item = String>) -> Result<Command, String> {
    let mut path: Option<PathBuf> = None;
    let mut resources_lua: Option<PathBuf> = None;

    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--resources-lua" => {
                resources_lua = Some(PathBuf::from(next_value(&mut iter, "--resources-lua")?));
            }
            flag if flag.starts_with('-') => {
                return Err(format!("unexpected flag `{flag}` for `check`"));
            }
            positional => {
                if path.is_some() {
                    return Err(format!(
                        "unexpected extra argument `{positional}` for `check`"
                    ));
                }
                path = Some(PathBuf::from(positional));
            }
        }
    }

    let path = path.ok_or_else(|| "`check` requires `<path>`".to_owned())?;
    Ok(Command::Check(CheckArgs {
        path,
        resources_lua,
    }))
}

fn parse_run(mut iter: impl Iterator<Item = String>) -> Result<Command, String> {
    let mut script: Option<PathBuf> = None;
    let mut action: Option<String> = None;
    let mut socket: Option<PathBuf> = None;
    let mut state_dir: Option<PathBuf> = None;
    let mut resources_lua: Option<PathBuf> = None;
    let mut script_args: Vec<String> = Vec::new();

    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--" => {
                script_args.extend(iter);
                break;
            }
            "--action" => action = Some(next_value(&mut iter, "--action")?),
            "--socket" => socket = Some(PathBuf::from(next_value(&mut iter, "--socket")?)),
            "--state-dir" => {
                state_dir = Some(PathBuf::from(next_value(&mut iter, "--state-dir")?));
            }
            "--resources-lua" => {
                resources_lua = Some(PathBuf::from(next_value(&mut iter, "--resources-lua")?));
            }
            flag if flag.starts_with('-') => {
                return Err(format!("unexpected flag `{flag}` for `run`"));
            }
            positional => {
                if script.is_none() {
                    script = Some(PathBuf::from(positional));
                } else {
                    script_args.push(positional.to_owned());
                }
            }
        }
    }

    let script = script.ok_or_else(|| "`run` requires `<script>`".to_owned())?;
    Ok(Command::Run(RunArgs {
        script,
        action,
        socket,
        state_dir,
        resources_lua,
        script_args,
    }))
}

pub fn usage() -> &'static str {
    "Usage:\n  omg-lua serve --socket <path> --config <init.lua> --instance <user|plugin:id> --generation <N> [--token <tok>] [--state-dir <dir>] [--resources-lua <dir>] [--plugin-dir <dir>]\n  omg-lua check <path> [--resources-lua <dir>]\n  omg-lua run <script> [--action <name>] [--socket <path>] [--state-dir <dir>] [--resources-lua <dir>] [-- <args...>]"
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(items: &[&str]) -> Vec<String> {
        items.iter().map(|v| (*v).to_owned()).collect()
    }

    #[test]
    fn parse_serve_full() {
        let cmd = parse_args(s(&[
            "omg-lua",
            "serve",
            "--socket",
            "/tmp/v1.sock",
            "--config",
            "/tmp/init.lua",
            "--instance",
            "user",
            "--generation",
            "3",
            "--token",
            "secret",
            "--state-dir",
            "/tmp/state",
            "--resources-lua",
            "/tmp/res/lua",
        ]))
        .unwrap();
        assert_eq!(
            cmd,
            Command::Serve(ServeArgs {
                socket: PathBuf::from("/tmp/v1.sock"),
                config: PathBuf::from("/tmp/init.lua"),
                instance: "user".to_owned(),
                generation: 3,
                token: Some("secret".to_owned()),
                state_dir: Some(PathBuf::from("/tmp/state")),
                resources_lua: Some(PathBuf::from("/tmp/res/lua")),
                plugin_dir: None,
            })
        );
    }

    #[test]
    fn parse_serve_plugin_and_rejects_empty_plugin_id() {
        let cmd = parse_args(s(&[
            "omg-lua",
            "serve",
            "--socket",
            "/tmp/v1.sock",
            "--config",
            "/tmp/plugins/com.example.ports/init.lua",
            "--instance",
            "plugin:com.example.ports",
            "--generation",
            "1",
            "--plugin-dir",
            "/tmp/plugins/com.example.ports",
        ]))
        .unwrap();
        assert_eq!(
            cmd,
            Command::Serve(ServeArgs {
                socket: PathBuf::from("/tmp/v1.sock"),
                config: PathBuf::from("/tmp/plugins/com.example.ports/init.lua"),
                instance: "plugin:com.example.ports".to_owned(),
                generation: 1,
                token: None,
                state_dir: None,
                resources_lua: None,
                plugin_dir: Some(PathBuf::from("/tmp/plugins/com.example.ports")),
            })
        );

        let err = parse_args(s(&[
            "omg-lua",
            "serve",
            "--socket",
            "/tmp/v1.sock",
            "--config",
            "/tmp/init.lua",
            "--instance",
            "plugin:",
            "--generation",
            "1",
        ]))
        .unwrap_err();
        assert!(err.contains("invalid `--instance`"));
    }

    #[test]
    fn parse_check_and_run() {
        let chk = parse_args(s(&["omg-lua", "check", "init.lua"])).unwrap();
        assert_eq!(
            chk,
            Command::Check(CheckArgs {
                path: PathBuf::from("init.lua"),
                resources_lua: None,
            })
        );

        let run = parse_args(s(&[
            "omg-lua",
            "run",
            "script.lua",
            "--action",
            "my_act",
            "--socket",
            "/tmp/s.sock",
            "--",
            "--foo",
            "bar",
        ]))
        .unwrap();
        assert_eq!(
            run,
            Command::Run(RunArgs {
                script: PathBuf::from("script.lua"),
                action: Some("my_act".to_owned()),
                socket: Some(PathBuf::from("/tmp/s.sock")),
                state_dir: None,
                resources_lua: None,
                script_args: vec!["--foo".to_owned(), "bar".to_owned()],
            })
        );
    }
}
