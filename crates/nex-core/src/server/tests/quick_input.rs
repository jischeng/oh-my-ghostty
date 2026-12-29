//! Real local PTYs. These fixtures never launch an installed agent.
use super::*;
use InputResult::*;

struct Fixture {
    server: ServerHandle,
    client: Connection,
    rx: Receiver<ServerMsg>,
    request: PaneSubmission,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.server.shutdown();
    }
}

impl Fixture {
    fn start(script: &str) -> Self {
        let server = server();
        let (client, rx) = connect(&server);
        let id = client.request(Request::CreateSession {
            name: None,
            cwd: None,
            command: Some(["/bin/sh", "-c", script].map(str::to_owned).to_vec()),
        });
        let Reply::Session(_, _, pane) = reply(&rx, id) else {
            panic!()
        };
        client.send(ClientMsg::Attach { pane });
        let mut emu = Emulator::new(80, 24, 100);
        wait_for(&rx, "fixture ready", |m| {
            match m {
                ServerMsg::Snapshot { data, .. } => {
                    emu = Emulator::from_snapshot(data, 100).unwrap()
                }
                ServerMsg::Output { data, .. } => emu.feed(data),
                _ => {}
            }
            emu.text().contains("FIXTURE_READY").then_some(())
        });
        let info = {
            let mut st = server.state.lock();
            st.refresh_foreground_programs();
            st.model().pane(pane).unwrap().clone()
        };
        let request = PaneSubmission {
            pane,
            client: client.client_id,
            generation: info.context.generation,
            foreground_pid: info.foreground_pid,
            auto_agent: None,
            text: "interactive-only".into(),
        };
        Self {
            server,
            client,
            rx,
            request,
        }
    }

    fn submit(&self, req: &PaneSubmission) -> InputResult {
        let id = self.client.request(Request::SubmitPaneInput(req.clone()));
        let Reply::PaneInput(result) = reply(&self.rx, id) else {
            panic!()
        };
        result
    }

    fn capture(&self, path: &Path, expected: &[u8]) {
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            let data = std::fs::read(path).unwrap_or_default();
            if data.len() >= expected.len() || Instant::now() > deadline {
                assert_eq!(data.as_slice(), expected);
                return;
            }
            thread::sleep(Duration::from_millis(10));
        }
    }
}

#[test]
fn submit_pastes_chinese_text_and_one_return_without_running_a_command() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("received");
    let f = Fixture::start(&format!(
        r#"stty raw -echo; printf '\033[?2004hFIXTURE_READY'; exec /bin/cat > '{}'"#,
        path.display()
    ));
    let mut req = f.request.clone();
    req.text = "第一行\n\t$HOME 'second'\n".into();
    assert!(!format!("{req:?}").contains("第一行"));
    assert_eq!(f.submit(&req), Sent);
    f.capture(
        &path,
        format!("\x1b[200~{}\x1b[201~\r", req.text).as_bytes(),
    );
}

#[test]
fn submit_rejects_unknown_stale_unfocused_detached_and_closed_targets() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("received");
    let f = Fixture::start(&format!(
        "printf FIXTURE_READY; exec /bin/cat > '{}'",
        path.display()
    ));
    let mut req = f.request.clone();
    req.client += 1;
    assert_eq!(f.submit(&req), TargetMismatch);
    req = f.request.clone();
    req.generation.push('x');
    assert_eq!(f.submit(&req), TargetMismatch);
    req = f.request.clone();
    req.foreground_pid = None;
    assert_eq!(f.submit(&req), TargetMismatch);
    req = f.request.clone();
    req.auto_agent = Some("codex".into());
    assert_eq!(f.submit(&req), AgentNotForeground);
    req = f.request.clone();
    req.text = "first\nsecond".into();
    assert_eq!(f.submit(&req), UnsafePayload);
    let pane = f.request.pane;
    let split = f.client.request(Request::SplitLocal {
        pane,
        direction: SplitDirection::Right,
        share: None,
    });
    assert!(matches!(reply(&f.rx, split), Reply::Pane(_)));
    assert_eq!(f.submit(&f.request), TargetMismatch);
    assert_eq!(
        reply(&f.rx, f.client.request(Request::FocusPane { pane })),
        Reply::Ok
    );
    f.client.send(ClientMsg::Detach { pane });
    assert_eq!(f.submit(&f.request), TargetMismatch);
    f.client.send(ClientMsg::Attach { pane });
    assert_eq!(f.submit(&f.request), Sent);
    f.capture(&path, b"interactive-only\n");
    assert_eq!(
        reply(&f.rx, f.client.request(Request::ClosePane { pane })),
        Reply::Ok
    );
    assert_eq!(f.submit(&f.request), TargetMismatch);
}

#[test]
fn submit_refuses_a_live_no_echo_prompt_even_when_the_client_thinks_it_is_safe() {
    let f = Fixture::start(
        r#"stty -echo; printf FIXTURE_READY; read -r answer; stty echo; printf 'GOT_%s\n' "$answer"; exec /bin/cat"#,
    );
    let pane = f.request.pane;
    {
        let mut st = f.server.state.lock();
        let p = st.panes.get_mut(&pane).unwrap();
        assert_eq!(p.info.password_input, Some(true));
        // Simulate the gap between model polls. The writer must re-read termios.
        p.info.password_input = Some(false);
    }
    assert_eq!(f.submit(&f.request), PasswordInput);
    f.client.send(ClientMsg::Input {
        pane,
        data: b"manual\r".to_vec(),
    });
    wait_for(&f.rx, "only manual input reached read", |m| match m {
        ServerMsg::Output { data, .. } if String::from_utf8_lossy(data).contains("GOT_manual") => {
            Some(())
        }
        _ => None,
    });
}

#[cfg(target_os = "linux")]
#[test]
fn submit_auto_requires_the_actual_foreground_executable_and_process_group() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("received");
    let agent = temp.path().join("codex");
    std::fs::copy("/bin/cat", &agent).unwrap();
    let f = Fixture::start(&format!(
        r#"stty raw -echo; printf '\033[?2004h\033]7501;state=done:app=codex:title=TmFtZQ==:msg=QnJpZWY=\007FIXTURE_READY'; exec '{}' > '{}'"#,
        agent.display(),
        path.display()
    ));
    let mut req = f.request.clone();
    req.auto_agent = Some("codex".into());
    let model = model_where(&f.rx, "foreground agent", |m| {
        m.pane(req.pane)
            .is_some_and(|p| p.program == "codex" && p.activity == Activity::Done)
    });
    let info = model.pane(req.pane).unwrap();
    assert_eq!(info.activity_message.as_deref(), Some("Brief"));
    assert_eq!(info.program_status.as_ref().unwrap().title, "Name");
    req.foreground_pid = Some(0);
    assert_eq!(f.submit(&req), AgentNotForeground);
    req.foreground_pid = info.foreground_pid;
    assert_eq!(f.submit(&req), Sent);
    f.capture(&path, b"\x1b[200~interactive-only\x1b[201~\r");
}

#[test]
fn submit_revalidates_after_the_mode_query_before_writing_any_bytes() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("received");
    let f = Fixture::start(&format!(
        "printf FIXTURE_READY; exec /bin/cat > '{}'",
        path.display()
    ));
    let pane = f.request.pane;
    // Hold the writer at an actual asynchronous boundary. The reader must
    // still process a new focus, and a duplicate cannot enter the queue.
    let (tx, rx) = channel();
    let real = {
        let mut st = f.server.state.lock();
        std::mem::replace(&mut st.panes.get_mut(&pane).unwrap().emu, tx)
    };
    let first = f
        .client
        .request(Request::SubmitPaneInput(f.request.clone()));
    let EmuCmd::BracketedPaste { reply: mode } = rx.recv_timeout(Duration::from_secs(2)).unwrap()
    else {
        panic!()
    };
    f.server.state.lock().panes.get_mut(&pane).unwrap().emu = real;
    assert_eq!(f.submit(&f.request), DeliveryFailed);
    let split = f.client.request(Request::SplitLocal {
        pane,
        direction: SplitDirection::Right,
        share: None,
    });
    assert!(matches!(reply(&f.rx, split), Reply::Pane(_)));
    mode.send(true).unwrap();
    assert_eq!(reply(&f.rx, first), Reply::PaneInput(TargetMismatch));
    assert_eq!(
        reply(&f.rx, f.client.request(Request::FocusPane { pane })),
        Reply::Ok
    );
    f.client.send(ClientMsg::Input {
        pane,
        data: b"only-this\r".to_vec(),
    });
    f.capture(&path, b"only-this\n");
}

#[test]
fn submit_honors_reported_authentication_in_a_raw_mode_program() {
    let f = Fixture::start(
        r#"stty raw -echo; printf '\033[?2004h\033]7501;state=blocked:kind=auth:app=agent\007FIXTURE_READY'; exec /bin/cat"#,
    );
    model_where(&f.rx, "auth prompt", |m| {
        m.pane(f.request.pane)
            .is_some_and(|p| p.password_input == Some(true))
    });
    assert_eq!(f.submit(&f.request), PasswordInput);
}

#[cfg(target_os = "linux")]
#[test]
fn submit_stops_when_a_raw_foreground_program_does_not_read() {
    let f = Fixture::start(r#"stty raw -echo; printf '\033[?2004hFIXTURE_READY'; exec sleep 20"#);
    let mut req = f.request.clone();
    req.text = "测".repeat(40_000);
    let start = Instant::now();
    let id = f.client.request(Request::SubmitPaneInput(req));
    let deadline = start + Duration::from_secs(5);
    loop {
        let msg =
            f.rx.recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .expect("write stall must be bounded");
        if let ServerMsg::Reply { id: result, reply } = msg
            && id == result
        {
            assert_eq!(reply, Reply::PaneInput(DeliveryFailed));
            break;
        }
    }
}

#[test]
fn submit_keeps_multibyte_text_intact_across_pty_buffer_boundaries() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("received");
    let f = Fixture::start(&format!(
        r#"stty raw -echo; printf '\033[?2004hFIXTURE_READY'; exec /bin/cat > '{}'"#,
        path.display()
    ));
    let mut req = f.request.clone();
    req.text = "测".repeat((1024 * 1024) / 3) + "x";
    assert_eq!(req.text.len(), 1024 * 1024);
    assert_eq!(f.submit(&req), Sent);
    f.capture(
        &path,
        format!("\x1b[200~{}\x1b[201~\r", req.text).as_bytes(),
    );
}
