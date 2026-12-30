//! Non-interactive commands are scoped to one immutable pane target. Never
//! use the interactive PTY, start a second SSH connection or retry a command.
use super::*;
use std::process::{Command, Stdio};

const OUTPUT_LIMIT: usize = 1024 * 1024;
const MAX_EXECUTIONS: usize = 16;
const STALE: &str = "Pane closed or its connection or directory changed";

impl Pane {
    fn command_for(&self, generation: &str, argv: &[String]) -> Result<Command, String> {
        if self.info.context.generation != generation {
            return Err(STALE.into());
        }
        self.check_target()?;
        match &self.info.context.location {
            PaneLocation::Local => {
                let mut command = Command::new(&argv[0]);
                command.current_dir(&self.info.cwd).args(&argv[1..]);
                Ok(command)
            }
            #[cfg(unix)]
            PaneLocation::Ssh { .. } => Ok(self.viewer.as_ref().ok_or("Missing SSH viewer")?.exec(
                &self.info.cwd,
                argv,
                OUTPUT_LIMIT,
            )),
            _ => Err("No trusted execution target".into()),
        }
    }
}

impl State {
    pub(super) fn execute(
        &mut self,
        client: ClientId,
        id: u64,
        job: Request,
    ) -> Result<(), String> {
        if self.executions >= MAX_EXECUTIONS {
            return Err("Too many active pane commands".into());
        }
        if let Request::ProvisionSshHost { host, install } = job {
            return self.provision_ssh_host(client, id, host, install);
        }
        let retry = matches!(job, Request::RetrySsh { .. });
        let (pane, generation, command, timeout_ms) = match job {
            Request::ExecPane {
                pane,
                generation,
                argv,
                timeout_ms,
            } => {
                if !(1..=30_000).contains(&timeout_ms)
                    || argv
                        .first()
                        .is_none_or(|s| s.is_empty() || s.starts_with('-'))
                    || argv.len() > 512
                    || argv.iter().any(|s| s.contains('\0'))
                    || argv.iter().map(String::len).sum::<usize>() > 32 * 1024
                {
                    return Err("Invalid argv or timeout".into());
                }
                let cmd = self
                    .panes
                    .get(&pane)
                    .ok_or(STALE)?
                    .command_for(&generation, &argv)?;
                (pane, generation, cmd, timeout_ms)
            }
            #[cfg(unix)]
            Request::RetrySsh { pane, generation } => {
                let p = self.panes.get(&pane).ok_or(STALE)?;
                let viewer = p.viewer.as_ref().ok_or("Not an SSH pane")?;
                let view = viewer.view();
                if generation != p.info.context.generation
                    || view.attachment != p.attachment
                    || !matches!(
                        view.state,
                        ConnectionState::Reconnecting | ConnectionState::Attention
                    )
                {
                    return Err("SSH is not waiting to reconnect".into());
                }
                (
                    pane,
                    generation,
                    viewer.retry(view.state == ConnectionState::Attention),
                    8000,
                )
            }
            _ => return Err("Unsupported pane operation".into()),
        };
        let p = &self.panes[&pane];
        let remote = !p.info.context.is_local();
        let weak = self.weak.clone().expect("server state");
        // Do not hold State or stall this client's reader while waiting for
        // SSH. A second request, input, pane closure or reconnect must progress.
        thread::Builder::new()
            .name(format!("pane-{pane}-exec"))
            .spawn(move || {
                let current = |st: &State| {
                    st.clients.contains_key(&client)
                        && st.panes.get(&pane).is_some_and(|p| {
                            (retry || p.info.context.generation == generation)
                                && p.info.exited.is_none()
                        })
                };
                let result = run(
                    command,
                    remote,
                    Duration::from_millis(timeout_ms.into()),
                    || weak.upgrade().is_some_and(|state| current(&state.lock())),
                );
                let Some(state) = weak.upgrade() else { return };
                let mut st = state.lock();
                st.executions -= 1;
                let reply = if !current(&st) {
                    Reply::Error(STALE.into())
                } else if retry {
                    // A successful retry changes the very generation being
                    // observed. Ready still requires omgd's snapshot ACK.
                    match result {
                        Ok(Reply::Executed { code: 0, .. }) => Reply::Ok,
                        Err(e) => Reply::Error(e),
                        _ => Reply::Error("Could not retry the SSH connection".into()),
                    }
                } else if st.panes[&pane].check_target().is_err() {
                    Reply::Error(STALE.into())
                } else {
                    result.unwrap_or_else(Reply::Error)
                };
                st.flush_model();
                st.send_to(client, &ServerMsg::Reply { id, reply });
            })
            .map_err(|e| e.to_string())?;
        self.executions += 1;
        Ok(())
    }

    fn provision_ssh_host(
        &mut self,
        client: ClientId,
        id: u64,
        host: String,
        install: bool,
    ) -> Result<(), String> {
        #[cfg(not(unix))]
        {
            let _ = (client, id, host, install);
            return Err("Managed SSH is unavailable on this platform".into());
        }
        #[cfg(unix)]
        {
            let local = home_dir();
            let provisioner = crate::remote::Provisioner::new(
                &self.config.remote,
                &host,
                install,
                Path::new(&local),
            )
            .map_err(|e| e.to_string())?;
            let (dir, revision, is_install, command) = provisioner.into_parts();
            let timeout = if is_install {
                Duration::from_secs(120)
            } else {
                Duration::from_secs(12)
            };
            let weak = self.weak.clone().expect("server state");
            thread::Builder::new()
                .name("ssh-provision".into())
                .spawn(move || {
                    let _keep_dir = dir;
                    let connected = || {
                        weak.upgrade()
                            .is_some_and(|state| state.lock().clients.contains_key(&client))
                    };
                    let result = run(command, false, timeout, connected);
                    let Some(state) = weak.upgrade() else { return };
                    let mut st = state.lock();
                    st.executions -= 1;
                    if !st.clients.contains_key(&client) {
                        return;
                    }
                    let reply = match result {
                        Ok(Reply::Executed { code: 0, stdout, stderr }) if is_install => {
                            let mut out = stdout;
                            if !out.is_empty() && !out.ends_with(b"\n") {
                                out.push(b'\n');
                            }
                            out.extend_from_slice(
                                format!("OMG_PROVISION_READY {revision}\n").as_bytes(),
                            );
                            Reply::Executed { code: 0, stdout: out, stderr }
                        }
                        Ok(reply) => reply,
                        Err(e) => Reply::Error(e),
                    };
                    st.send_to(client, &ServerMsg::Reply { id, reply });
                })
                .map_err(|e| e.to_string())?;
            self.executions += 1;
            Ok(())
        }
    }
}

fn run(
    mut command: Command,
    remote: bool,
    timeout: Duration,
    current: impl Fn() -> bool,
) -> Result<Reply, String> {
    if !current() {
        return Err(STALE.into());
    }
    let deadline = Instant::now() + timeout;
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Could not start pane command: {e}"))?;
    let (tx, rx) = channel();
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    let drain = |pipe: Box<dyn Read + Send>, is_err| {
        let tx = tx.clone();
        thread::spawn(move || {
            let mut data = Vec::new();
            let result = pipe.take(OUTPUT_LIMIT as u64 + 1).read_to_end(&mut data);
            let _ = tx.send((is_err, result.map(|_| data)));
        });
    };
    drain(Box::new(stdout), false);
    drain(Box::new(stderr), true);
    let mut out = Vec::new();
    let mut err = Vec::new();
    let mut done = 0;
    let result = loop {
        if Instant::now() >= deadline {
            break Err("Pane command timed out".into());
        }
        if !current() {
            break Err(STALE.into());
        }
        if done == 2 {
            match child.try_wait() {
                Ok(Some(status)) => {
                    let code = status.code().ok_or("Pane command was interrupted")?;
                    // omgd appends its marker even if the command already
                    // wrote to stderr. Never log command output as an error.
                    if remote {
                        let (marker, message): (&[u8], _) = match code {
                            252 => (
                                b"\x1eOMG-EXEC-LIMIT\x1f",
                                "Pane command output exceeded 1 MiB",
                            ),
                            253 => (
                                b"\x1eOMG-EXEC-UNSUPPORTED\x1f",
                                "SSH relay offline or exec unsupported",
                            ),
                            255 => (
                                b"\x1eOMG-EXEC-TRANSPORT\x1f",
                                "SSH command transport failed",
                            ),
                            _ => (b"", ""),
                        };
                        if !marker.is_empty() && err.windows(marker.len()).any(|s| s == marker) {
                            return Err(message.into());
                        }
                    }
                    return Ok(Reply::Executed {
                        code,
                        stdout: out,
                        stderr: err,
                    });
                }
                Ok(None) => thread::sleep(Duration::from_millis(5)),
                Err(e) => break Err(e.to_string()),
            }
        } else if let Ok((is_err, bytes)) = rx.recv_timeout(Duration::from_millis(20)) {
            let Ok(bytes) = bytes else {
                break Err("Cannot read pane command output".into());
            };
            if is_err {
                err = bytes;
            } else {
                out = bytes;
            }
            if out.len() + err.len() > OUTPUT_LIMIT {
                break Err("Pane command output exceeded 1 MiB".into());
            }
            done += 1;
        }
    };
    // Dropping exec-local's socket cancels the worker on the remote host.
    // On Unix include local children holding either pipe open as well.
    #[cfg(unix)]
    unsafe {
        libc::kill(-(child.id() as libc::pid_t), libc::SIGKILL);
    }
    let _ = child.kill();
    let _ = child.wait();
    result
}
