use std::process::ExitCode;

use lua_runtime::cli::{parse_args, usage, Command};
use lua_runtime::runtime::{run_check, run_script, run_serve, OMG_LUA_VERSION};

fn main() -> ExitCode {
    let cmd = match parse_args(std::env::args()) {
        Ok(cmd) => cmd,
        Err(err) => {
            eprintln!("omg-lua: {err}\n\n{}", usage());
            return ExitCode::from(2);
        }
    };

    match cmd {
        Command::Help => {
            println!("{}", usage());
            return ExitCode::SUCCESS;
        }
        Command::Version => {
            println!("omg-lua {OMG_LUA_VERSION}");
            return ExitCode::SUCCESS;
        }
        _ => {}
    }

    let rt = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(err) => {
            eprintln!("omg-lua: failed to build tokio runtime: {err}");
            return ExitCode::FAILURE;
        }
    };

    let local = tokio::task::LocalSet::new();
    let result = rt.block_on(local.run_until(async move {
        match cmd {
            Command::Serve(args) => run_serve(&args).await,
            Command::Check(args) => match run_check(&args).await {
                Ok(report) if report.is_ok() => Ok(()),
                Ok(report) => {
                    for diag in &report.diagnostics {
                        eprintln!("{diag}");
                    }
                    Err(format!("{} diagnostic(s) found", report.diagnostics.len()))
                }
                Err(err) => Err(err),
            },
            Command::Run(args) => run_script(&args).await,
            Command::Help | Command::Version => Ok(()),
        }
    }));

    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("omg-lua: {err}");
            ExitCode::FAILURE
        }
    }
}
