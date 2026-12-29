//! Checked interactive input for Quick Input. Never run a shell command or
//! redirect to the current pane. The keyboard and terminal replies share the
//! same writer, so neither can land between a paste and its Return.
use super::*;
use InputResult::*;
use std::sync::Weak;

const MAX_BYTES: usize = 1024 * 1024;
const START_TIMEOUT: Duration = Duration::from_secs(2);
const WRITE_STALL: Duration = Duration::from_secs(2);

pub(super) struct CheckedInput {
    state: Weak<Mutex<State>>,
    id: u64,
    request: PaneSubmission,
    queued: Instant,
}

impl State {
    pub(super) fn submit_input(
        &self,
        client: ClientId,
        id: u64,
        request: PaneSubmission,
    ) -> Result<(), InputResult> {
        if request.client != client {
            return Err(TargetMismatch);
        }
        // Check the bound before enqueuing. Character scanning, terminal
        // mode queries and PTY writes must not hold the server lock.
        if request.text.is_empty() || request.text.len() > MAX_BYTES {
            return Err(UnsafePayload);
        }
        let pane = self.submission_target(&request)?;
        let job = CheckedInput {
            state: self.weak.clone().expect("server state"),
            id,
            request,
            queued: Instant::now(),
        };
        pane.input.submit(job).then_some(()).ok_or(DeliveryFailed)
    }

    fn submission_target(&self, request: &PaneSubmission) -> Result<&Pane, InputResult> {
        let pane = self.panes.get(&request.pane).ok_or(TargetMismatch)?;
        let (si, ti) = self.find_pane_tab(request.pane).ok_or(TargetMismatch)?;
        let session = &self.sessions[si];
        let tab = &session.tabs[ti];
        if self.stopping
            || !self
                .clients
                .get(&request.client)
                .is_some_and(|c| c.protocol >= 10)
            || !pane.subscribers.contains(&request.client)
            || session.active_tab != tab.id
            || tab.focused != request.pane
            || tab.float(request.pane).is_some_and(|f| f.minimized)
            || request.generation.is_empty()
            || pane.info.context.generation != request.generation
        {
            return Err(TargetMismatch);
        }
        let remote_password = pane.check_target().map_err(|_| TargetMismatch)?;
        let (password, pid) = if pane.info.context.is_local() {
            context::local_input(pane.master.as_ref(), &pane.info.context)
        } else {
            (remote_password, None)
        };
        if password != Some(false)
            || pane.info.password_input != Some(false)
            || pane.status.auth_prompt()
        {
            return Err(PasswordInput);
        }
        if let Some(agent) = &request.auto_agent {
            // A viewer PID, OSC report or process title alone is never
            // permission to send. Verify the OS foreground executable too.
            if pid.is_none()
                || pid != request.foreground_pid
                || pid != pane.info.foreground_pid
                || pane.info.program != *agent
                || pane.info.activity != Activity::Done
                || !pid.is_some_and(|pid| verified_agent(pid, agent))
            {
                return Err(AgentNotForeground);
            }
        } else if (pane.info.context.is_local() && pid.is_none()) || pid != request.foreground_pid {
            return Err(TargetMismatch);
        }
        Ok(pane)
    }
}

impl CheckedInput {
    pub(super) fn write(&self, writer: &mut dyn Write, current: impl Fn() -> bool) -> InputResult {
        self.deliver(writer, current)
            .map_or_else(|reason| reason, |()| Sent)
    }

    fn deliver(
        &self,
        writer: &mut dyn Write,
        current: impl Fn() -> bool,
    ) -> Result<(), InputResult> {
        let state = self.state.upgrade().ok_or(TargetMismatch)?;
        let emu = state.lock().submission_target(&self.request)?.emu.clone();
        let (reply, rx) = channel();
        emu.send(EmuCmd::BracketedPaste { reply })
            .map_err(|_| TargetMismatch)?;
        let bracketed = rx.recv_timeout(START_TIMEOUT).map_err(|_| DeliveryFailed)?;
        let bytes = paste(
            &self.request.text,
            bracketed,
            self.request.auto_agent.is_some(),
        )?;
        if self.queued.elapsed() > START_TIMEOUT {
            return Err(DeliveryFailed);
        }

        let mut remaining = bytes.as_slice();
        let mut progress = Instant::now();
        while !remaining.is_empty() {
            // Recheck the private viewer record and live tty state even
            // during a long paste. Never finish a stale write with Return.
            if !current() {
                return Err(TargetMismatch);
            }
            // A suspended reader can fill the tty queue. Never toggle
            // O_NONBLOCK on the fd shared with the terminal's reader.
            let ready = {
                let st = state.lock();
                writable(st.submission_target(&self.request)?)?
            };
            if !ready {
                if progress.elapsed() >= WRITE_STALL {
                    return Err(DeliveryFailed);
                }
                thread::sleep(Duration::from_millis(5));
                continue;
            }
            // Keep writes small relative to the kernel's PTY buffer. The
            // server owns the only master writer.
            let chunk = &remaining[..remaining.len().min(256)];
            let count = writer.write(chunk).map_err(|_| DeliveryFailed)?;
            if count == 0 {
                return Err(DeliveryFailed);
            }
            remaining = &remaining[count..];
            progress = Instant::now();
        }
        writer.flush().map_err(|_| DeliveryFailed)
    }

    pub(super) fn reply(&self, result: InputResult) {
        if let Some(state) = self.state.upgrade() {
            state.lock().send_to(
                self.request.client,
                &ServerMsg::Reply {
                    id: self.id,
                    reply: Reply::PaneInput(result),
                },
            );
        }
    }
}

#[cfg(unix)]
fn writable(pane: &Pane) -> Result<bool, InputResult> {
    let mut fd = libc::pollfd {
        fd: pane.master.as_raw_fd().ok_or(DeliveryFailed)?,
        events: libc::POLLOUT,
        revents: 0,
    };
    // SAFETY: the pane owns this open master for the duration of the
    // nonblocking poll and fd refers to one initialized pollfd.
    let n = unsafe { libc::poll(&mut fd, 1, 0) };
    if n < 0 || fd.revents & (libc::POLLERR | libc::POLLHUP | libc::POLLNVAL) != 0 {
        return Err(DeliveryFailed);
    }
    Ok(fd.revents & libc::POLLOUT != 0)
}

#[cfg(not(unix))]
fn writable(_pane: &Pane) -> Result<bool, InputResult> {
    Err(DeliveryFailed)
}

fn paste(text: &str, bracketed: bool, automatic: bool) -> Result<Vec<u8>, InputResult> {
    // Reject control-key injection, including ESC, C1 CSI, embedded Return
    // and bracketed-paste delimiters. Without DECSET 2004 an LF or tab
    // would run a command or trigger completion. Never send those raw.
    if text.len() > MAX_BYTES
        || text.trim().is_empty()
        || text
            .chars()
            .any(|c| c.is_control() && !(bracketed && matches!(c, '\n' | '\t')))
    {
        return Err(UnsafePayload);
    }
    let mut bytes = Vec::with_capacity(text.len() + 13);
    if bracketed {
        bytes.extend_from_slice(b"\x1b[200~");
        bytes.extend_from_slice(text.as_bytes());
        bytes.extend_from_slice(b"\x1b[201~");
    } else {
        if automatic {
            return Err(AgentNotForeground);
        }
        // A canonical tty may silently truncate longer lines before Return.
        let max_line = if cfg!(target_os = "linux") {
            4095
        } else {
            1023
        };
        if text.len() > max_line {
            return Err(UnsafePayload);
        }
        bytes.extend_from_slice(text.as_bytes());
    }
    bytes.push(b'\r');
    Ok(bytes)
}

fn verified_agent(pid: u32, expected: &str) -> bool {
    matches!(
        expected,
        "codex" | "claude" | "gemini" | "opencode" | "pi" | "hermes" | "agy" | "aider"
    ) && executable(pid)
        .as_deref()
        .and_then(Path::file_name)
        .is_some_and(|file| file == expected)
}

#[cfg(target_os = "linux")]
fn executable(pid: u32) -> Option<PathBuf> {
    std::fs::read_link(format!("/proc/{pid}/exe")).ok()
}

#[cfg(target_os = "macos")]
fn executable(pid: u32) -> Option<PathBuf> {
    use std::os::unix::ffi::OsStrExt;
    let mut path = [0u8; 4096];
    // SAFETY: proc_pidpath writes at most path.len() bytes into this buffer.
    let len =
        unsafe { libc::proc_pidpath(pid as i32, path.as_mut_ptr().cast(), path.len() as u32) };
    (len > 0).then(|| PathBuf::from(std::ffi::OsStr::from_bytes(&path[..len as usize])))
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn executable(_pid: u32) -> Option<PathBuf> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_text_and_explicit_bracketed_newlines_reach_the_pty() {
        let text = "第一行\n\tsecond\n";
        assert_eq!(
            paste(text, true, false).unwrap(),
            format!("\x1b[200~{text}\x1b[201~\r").as_bytes()
        );
        assert_eq!(paste("printf ok", false, false).unwrap(), b"printf ok\r");
        for input in ["\r", "\t", "a\nb", "a\tb", "x\r\ny", &"x".repeat(4096)] {
            assert_eq!(paste(input, false, false), Err(UnsafePayload));
        }
        for input in [
            "",
            " \n ",
            "x\r",
            "a\0b",
            "\x03ls",
            "\x7f",
            "\x1b[201~",
            "\u{9b}201~",
            &"界".repeat(MAX_BYTES / 3 + 1),
        ] {
            assert_eq!(paste(input, true, false), Err(UnsafePayload));
        }
        assert_eq!(paste("ok", false, true), Err(AgentNotForeground));
        assert!(!verified_agent(std::process::id(), "codex"));
    }
}
