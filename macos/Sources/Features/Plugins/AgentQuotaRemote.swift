import Foundation

/// Reads subscription quota for an Agent running on a remote SSH host.
///
/// Mirrors the local `AgentQuotaProviders` safety guarantees over the existing
/// multiplexed SSH transport (`AgentHistoryRemoteAccess`):
/// - Never reads vendor OAuth tokens or calls vendor HTTP endpoints.
/// - Codex prefers the remote session JSONL `rate_limits` snapshot (zero
///   child processes, zero network) and falls back to a one-shot
///   `codex app-server` call when needed or manually refreshed.
/// - Antigravity runs `agy usage --json` only when triggered (manual by default).
/// - Claude reads passively from its remote `statusLine` cache file, and
///   installing the status line on a remote host is strictly opt-in.
enum AgentQuotaRemote {
    typealias CommandRunner = @Sendable (String) async throws -> String

    struct RemoteAccess: Sendable {
        let host: String
        let runCommand: CommandRunner

        static func resolved(host: String) async -> Self {
            let access = await AgentHistoryRemoteAccess.resolved(alias: host)
            return .init(host: host, runCommand: access.runCommand)
        }
    }

    // MARK: - Public entry points

    static func read(
        _ agent: SupportedAgent,
        conversationID: String?,
        remoteHost: String,
        manual: Bool,
        now: Date,
        runner: CommandRunner? = nil
    ) async -> AgentQuotaReport {
        let runCommand: CommandRunner
        if let runner {
            runCommand = runner
        } else {
            runCommand = await RemoteAccess.resolved(host: remoteHost).runCommand
        }

        switch agent {
        case .codex:
            return await readCodex(
                conversationID: conversationID,
                manual: manual,
                now: now,
                runCommand: runCommand
            )
        case .antigravity:
            return await readAntigravity(now: now, runCommand: runCommand)
        case .claude:
            return await readClaude(now: now, runCommand: runCommand)
        default:
            return .unavailable(agent, "Quota is not supported for this agent")
        }
    }

    static func consumeCodexResetCredit(
        remoteHost: String,
        idempotencyKey: String = UUID().uuidString,
        runner: CommandRunner? = nil
    ) async throws -> AgentQuotaProviders.ResetCreditOutcome {
        let runCommand: CommandRunner
        if let runner {
            runCommand = runner
        } else {
            runCommand = await RemoteAccess.resolved(host: remoteHost).runCommand
        }
        let script = codexResetCreditScript(idempotencyKey: idempotencyKey)
        let output: String
        do {
            output = try await runCommand(script)
        } catch {
            throw AgentQuotaCLI.Failure(message: "Unable to reach remote host")
        }
        return try parseCodexResetOutcome(from: Data(output.utf8))
    }

    static func installClaudeStatusLine(
        remoteHost: String,
        runner: CommandRunner? = nil
    ) async throws {
        let runCommand: CommandRunner
        if let runner {
            runCommand = runner
        } else {
            runCommand = await RemoteAccess.resolved(host: remoteHost).runCommand
        }
        let script = claudeInstallScript()
        let output: String
        do {
            output = try await runCommand(script)
        } catch {
            throw AgentQuotaCLI.Failure(message: "Unable to reach remote host")
        }
        try parseClaudeInstallResponse(from: Data(output.utf8))
    }

    // MARK: - Codex

    private static func readCodex(
        conversationID: String?,
        manual: Bool,
        now: Date,
        runCommand: CommandRunner
    ) async -> AgentQuotaReport {
        let script = codexReadScript(conversationID: conversationID, manual: manual)
        do {
            let output = try await runCommand(script)
            return parseCodexRemoteResponse(from: Data(output.utf8), now: now)
        } catch {
            return .unavailable(.codex, "Unable to read Codex quota from remote host")
        }
    }

    static func parseCodexRemoteResponse(from data: Data, now: Date) -> AgentQuotaReport {
        guard let root = decodeLastJSONObject(from: data) else {
            return .unavailable(.codex, "Remote host returned no Codex quota")
        }
        if let error = root["error"] as? String, !error.isEmpty {
            return .unavailable(.codex, error)
        }
        switch root["mode"] as? String {
        case "transcript":
            guard let encoded = root["data"] as? String,
                  let lineData = Data(base64Encoded: encoded),
                  let report = AgentQuotaProviders.codexTranscriptReport(from: lineData, now: now) else {
                return .unavailable(.codex, "Codex returned no rate limits")
            }
            return report
        case "cli":
            guard let limits = root["limits"] as? [String: Any] else {
                return .unavailable(.codex, "Codex returned no rate limits")
            }
            let account = root["account"] as? [String: Any]
            return AgentQuotaProviders.codexReport(limits: limits, account: account, now: now)
        default:
            return .unavailable(.codex, "Codex returned no rate limits")
        }
    }

    static func parseCodexResetOutcome(from data: Data) throws -> AgentQuotaProviders.ResetCreditOutcome {
        guard let root = decodeLastJSONObject(from: data) else {
            throw AgentQuotaCLI.Failure(message: "Unexpected response from remote codex app-server")
        }
        if let error = root["error"] as? String, !error.isEmpty {
            throw AgentQuotaCLI.Failure(message: error)
        }
        guard let raw = root["outcome"] as? String,
              let outcome = AgentQuotaProviders.ResetCreditOutcome(rawValue: raw) else {
            throw AgentQuotaCLI.Failure(message: "Unexpected response from remote codex app-server")
        }
        return outcome
    }

    // MARK: - Antigravity

    private static func readAntigravity(
        now: Date,
        runCommand: CommandRunner
    ) async -> AgentQuotaReport {
        let script = antigravityReadScript()
        do {
            let output = try await runCommand(script)
            return parseAntigravityRemoteResponse(from: Data(output.utf8), now: now)
        } catch {
            return .unavailable(.antigravity, "Unable to read Antigravity quota from remote host")
        }
    }

    static func parseAntigravityRemoteResponse(from data: Data, now: Date) -> AgentQuotaReport {
        if let root = decodeLastJSONObject(from: data) {
            if let error = root["omg_error"] as? String, !error.isEmpty {
                return .unavailable(.antigravity, error)
            }
            if let encoded = root["omg_agy_data"] as? String,
               let usageData = Data(base64Encoded: encoded) {
                let accountEmail = (root["account_email"] as? String)?
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                return AgentQuotaProviders.antigravityReport(
                    from: usageData,
                    accountEmail: accountEmail?.isEmpty == false ? accountEmail : nil,
                    now: now
                )
            }
        }
        return AgentQuotaProviders.antigravityReport(from: data, now: now)
    }

    // MARK: - Claude

    private static func readClaude(
        now: Date,
        runCommand: CommandRunner
    ) async -> AgentQuotaReport {
        let script = claudeReadScript()
        do {
            let output = try await runCommand(script)
            return parseClaudeRemoteResponse(from: Data(output.utf8), now: now)
        } catch {
            return .unavailable(.claude, "Unable to read Claude quota from remote host")
        }
    }

    static func parseClaudeRemoteResponse(from data: Data, now: Date) -> AgentQuotaReport {
        guard let root = decodeLastJSONObject(from: data) else {
            return .unavailable(.claude, "Remote host returned no Claude quota")
        }
        if let error = root["error"] as? String, !error.isEmpty {
            return .unavailable(.claude, error)
        }
        switch root["state"] as? String {
        case "not_installed":
            return .claudeStatusLineNotEnabled()
        case "no_cache":
            return .unavailable(.claude, "Claude status line has not reported yet")
        case "ok":
            guard let encoded = root["data"] as? String,
                  let cacheData = Data(base64Encoded: encoded) else {
                return .unavailable(.claude, "Claude status line cache is unreadable")
            }
            let accountEmail = (root["account_email"] as? String)?
                .trimmingCharacters(in: .whitespacesAndNewlines)
            return AgentQuotaProviders.claudeReport(
                from: cacheData,
                accountEmail: accountEmail?.isEmpty == false ? accountEmail : nil,
                now: now
            )
        default:
            return .unavailable(.claude, "Claude status line cache is unreadable")
        }
    }

    static func parseClaudeInstallResponse(from data: Data) throws {
        guard let root = decodeLastJSONObject(from: data) else {
            throw AgentQuotaCLI.Failure(message: "Failed to enable Claude status line on remote host")
        }
        if (root["ok"] as? Bool) == true {
            return
        }
        if let error = root["error"] as? String, !error.isEmpty {
            throw AgentQuotaCLI.Failure(message: error)
        }
        throw AgentQuotaCLI.Failure(message: "Failed to enable Claude status line on remote host")
    }

    // MARK: - Remote scripts

    private static func resolvePathPrelude(binary: String) -> String {
        """
        unset SDKROOT
        PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$HOME/.bun/bin:$HOME/.cargo/bin:$HOME/.volta/bin:$HOME/.local/share/mise/shims:$HOME/.asdf/shims:$PATH"
        export PATH
        if ! command -v \(binary) >/dev/null 2>&1; then
          _omg_shell="${SHELL:-/bin/sh}"
          if [ -x "$_omg_shell" ]; then
            _omg_raw=$("$_omg_shell" -lc 'printf "__OMG_PATH_START__%s__OMG_PATH_END__" "$PATH"' </dev/null 2>/dev/null || true)
            case "$_omg_raw" in
              *__OMG_PATH_START__*__OMG_PATH_END__*)
                _omg_after="${_omg_raw#*__OMG_PATH_START__}"
                _omg_login_path="${_omg_after%%__OMG_PATH_END__*}"
                if [ -n "$_omg_login_path" ]; then
                  PATH="$_omg_login_path:$PATH"
                  export PATH
                fi
                ;;
            esac
          fi
        fi
        """
    }

    static func codexReadScript(conversationID: String?, manual: Bool) -> String {
        let manualFlag = manual ? "1" : "0"
        let convArg = shellQuote(conversationID ?? "")
        return """
        \(resolvePathPrelude(binary: "codex"))
        _omg_bin=$(command -v codex 2>/dev/null || true)
        if ! command -v python3 >/dev/null 2>&1; then
          printf '{"error":"python3 is not installed on remote host"}\\n'
          exit 0
        fi
        python3 - \(manualFlag) \(convArg) "$_omg_bin" <<'OMG_CODEX_QUOTA_PY'
        import base64, json, os, selectors, subprocess, sys, time

        manual = sys.argv[1] == "1"
        conv_id = sys.argv[2] if len(sys.argv) > 2 else ""
        codex_bin = sys.argv[3] if len(sys.argv) > 3 else ""

        def find_transcript_rate_limits():
            codex_home = os.environ.get("CODEX_HOME") or os.path.join(os.path.expanduser("~"), ".codex")
            sessions_dir = os.path.join(codex_home, "sessions")
            if not os.path.isdir(sessions_dir):
                return None
            best_named = None
            best_any = None
            inspected = 0
            for root, dirs, files in os.walk(sessions_dir):
                dirs[:] = [d for d in dirs if not d.startswith(".")]
                for name in files:
                    inspected += 1
                    if inspected > 50000:
                        break
                    if not name.endswith(".jsonl"):
                        continue
                    path = os.path.join(root, name)
                    if os.path.islink(path):
                        continue
                    try:
                        mtime = os.path.getmtime(path)
                    except OSError:
                        continue
                    if conv_id and (conv_id in name or conv_id in path[len(sessions_dir):]):
                        if best_named is None or mtime > best_named[0]:
                            best_named = (mtime, path)
                    if best_any is None or mtime > best_any[0]:
                        best_any = (mtime, path)
                if inspected > 50000:
                    break
            target = (best_named or best_any)
            if not target:
                return None
            try:
                with open(target[1], "rb") as handle:
                    handle.seek(0, os.SEEK_END)
                    size = handle.tell()
                    if size <= 0:
                        return None
                    start = max(0, size - 256 * 1024)
                    handle.seek(start)
                    tail = handle.read()
            except OSError:
                return None
            for raw_line in reversed(tail.splitlines()):
                if b"rate_limits" not in raw_line:
                    continue
                try:
                    obj = json.loads(raw_line)
                except Exception:
                    continue
                if not isinstance(obj, dict):
                    continue
                payload = obj.get("payload") if isinstance(obj.get("payload"), dict) else None
                rl = (payload.get("rate_limits") if payload else None) or obj.get("rate_limits")
                if not isinstance(rl, dict):
                    continue
                if isinstance(rl.get("primary"), dict) or isinstance(rl.get("secondary"), dict):
                    return raw_line
            return None

        def rpc_call(proc, sel, buf_state, req_id, method, params, timeout=12.0):
            req = json.dumps({"jsonrpc": "2.0", "id": req_id, "method": method, "params": params}) + "\\n"
            proc.stdin.write(req.encode("utf-8"))
            proc.stdin.flush()
            deadline = time.monotonic() + timeout
            while time.monotonic() < deadline:
                while b"\\n" in buf_state[0]:
                    line, buf_state[0] = buf_state[0].split(b"\\n", 1)
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        obj = json.loads(line)
                    except Exception:
                        continue
                    if isinstance(obj, dict) and obj.get("id") == req_id:
                        if isinstance(obj.get("error"), dict):
                            raise RuntimeError(obj["error"].get("message") or "codex app-server returned an error")
                        return obj.get("result")
                remaining = deadline - time.monotonic()
                if remaining <= 0 or not sel.select(remaining):
                    break
                chunk = os.read(proc.stdout.fileno(), 65536)
                if not chunk:
                    break
                buf_state[0] += chunk
            raise RuntimeError("codex app-server did not answer " + method)

        def emit_transcript_fallback():
            if manual:
                return False
            line = find_transcript_rate_limits()
            if line:
                print(json.dumps({"mode": "transcript", "data": base64.b64encode(line).decode("ascii")}))
                return True
            return False

        if not codex_bin:
            if emit_transcript_fallback():
                sys.exit(0)
            print(json.dumps({"error": "codex is not installed"}))
            sys.exit(0)

        proc = subprocess.Popen(
            [codex_bin, "app-server"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            bufsize=0,
        )
        sel = selectors.DefaultSelector()
        sel.register(proc.stdout, selectors.EVENT_READ)
        try:
            buf_state = [b""]
            rpc_call(proc, sel, buf_state, 1, "initialize", {"clientInfo": {"name": "omg", "title": "Oh My Ghostty", "version": "1"}})
            limits = rpc_call(proc, sel, buf_state, 2, "account/rateLimits/read", {"excludeResetCreditDetails": True})
            try:
                account = rpc_call(proc, sel, buf_state, 3, "account/read", {}, timeout=5.0)
            except Exception:
                account = None
            print(json.dumps({"mode": "cli", "limits": limits, "account": account}))
        except Exception as exc:
            if not emit_transcript_fallback():
                print(json.dumps({"error": str(exc)}))
        finally:
            try:
                sel.close()
            except Exception:
                pass
            try:
                proc.stdin.close()
            except Exception:
                pass
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=0.5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()
        OMG_CODEX_QUOTA_PY
        """
    }

    static func codexResetCreditScript(idempotencyKey: String) -> String {
        let keyArg = shellQuote(idempotencyKey)
        return """
        \(resolvePathPrelude(binary: "codex"))
        _omg_bin=$(command -v codex 2>/dev/null || true)
        if [ -z "$_omg_bin" ]; then
          printf '{"error":"codex is not installed"}\\n'
          exit 0
        fi
        if ! command -v python3 >/dev/null 2>&1; then
          printf '{"error":"python3 is not installed on remote host"}\\n'
          exit 0
        fi
        python3 - "$_omg_bin" \(keyArg) <<'OMG_CODEX_RESET_PY'
        import json, os, selectors, subprocess, sys, time

        codex_bin = sys.argv[1]
        idempotency_key = sys.argv[2]

        def rpc_call(proc, sel, buf_state, req_id, method, params, timeout=12.0):
            req = json.dumps({"jsonrpc": "2.0", "id": req_id, "method": method, "params": params}) + "\\n"
            proc.stdin.write(req.encode("utf-8"))
            proc.stdin.flush()
            deadline = time.monotonic() + timeout
            while time.monotonic() < deadline:
                while b"\\n" in buf_state[0]:
                    line, buf_state[0] = buf_state[0].split(b"\\n", 1)
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        obj = json.loads(line)
                    except Exception:
                        continue
                    if isinstance(obj, dict) and obj.get("id") == req_id:
                        if isinstance(obj.get("error"), dict):
                            raise RuntimeError(obj["error"].get("message") or "codex app-server returned an error")
                        return obj.get("result")
                remaining = deadline - time.monotonic()
                if remaining <= 0 or not sel.select(remaining):
                    break
                chunk = os.read(proc.stdout.fileno(), 65536)
                if not chunk:
                    break
                buf_state[0] += chunk
            raise RuntimeError("codex app-server did not answer " + method)

        proc = subprocess.Popen(
            [codex_bin, "app-server"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            bufsize=0,
        )
        sel = selectors.DefaultSelector()
        sel.register(proc.stdout, selectors.EVENT_READ)
        try:
            buf_state = [b""]
            rpc_call(proc, sel, buf_state, 1, "initialize", {"clientInfo": {"name": "omg", "title": "Oh My Ghostty", "version": "1"}})
            res = rpc_call(proc, sel, buf_state, 2, "account/rateLimitResetCredit/consume", {"idempotencyKey": idempotency_key})
            outcome = res.get("outcome") if isinstance(res, dict) else None
            if not isinstance(outcome, str):
                raise RuntimeError("Unexpected response from codex app-server")
            print(json.dumps({"outcome": outcome}))
        except Exception as exc:
            print(json.dumps({"error": str(exc)}))
        finally:
            try:
                sel.close()
            except Exception:
                pass
            try:
                proc.stdin.close()
            except Exception:
                pass
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=0.5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()
        OMG_CODEX_RESET_PY
        """
    }

    static func antigravityReadScript() -> String {
        """
        \(resolvePathPrelude(binary: "agy"))
        _omg_bin=$(command -v agy 2>/dev/null || true)
        if [ -z "$_omg_bin" ]; then
          printf '{"omg_error":"agy is not installed"}\\n'
          exit 0
        fi
        if command -v python3 >/dev/null 2>&1; then
          python3 - "$_omg_bin" <<'OMG_AGY_QUOTA_PY'
        import base64, glob, json, os, re, subprocess, sys

        def detect_email():
            home = os.path.expanduser("~")
            cli_dir = os.path.join(home, ".gemini", "antigravity-cli")
            candidates = [os.path.join(cli_dir, "cli.log")]
            log_files = glob.glob(os.path.join(cli_dir, "log", "cli-*.log"))
            log_files.sort(key=lambda p: os.path.getmtime(p) if os.path.exists(p) else 0, reverse=True)
            candidates.extend(log_files[:5])
            patterns = (
                re.compile(r"applyAuthResult:\\s*email=([^,\\s]+@[^,\\s]+)"),
                re.compile(r"authenticated successfully as\\s+([^\\s]+@[^\\s]+)"),
            )
            for path in candidates:
                if not os.path.isfile(path):
                    continue
                try:
                    with open(path, "r", encoding="utf-8", errors="ignore") as f:
                        text = f.read(128 * 1024)
                except OSError:
                    continue
                for line in reversed(text.splitlines()):
                    for pat in patterns:
                        m = pat.search(line)
                        if m:
                            return m.group(1).strip()
            for storage in (
                os.path.join(home, "Library", "Application Support", "Antigravity", "app_storage.json"),
                os.path.join(home, ".config", "Antigravity", "app_storage.json"),
            ):
                if not os.path.isfile(storage):
                    continue
                try:
                    with open(storage, "r", encoding="utf-8") as f:
                        obj = json.load(f)
                    val = obj.get("agy.onboarding.lastLoginUsername") if isinstance(obj, dict) else None
                    if isinstance(val, str) and "@" in val.strip():
                        return val.strip()
                except Exception:
                    continue
            return None

        try:
            res = subprocess.run([sys.argv[1], "usage", "--json"], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=25)
            if res.returncode != 0:
                print(json.dumps({"omg_error": "agy exited with %d" % res.returncode}))
            else:
                payload = {"omg_agy_data": base64.b64encode(res.stdout).decode("ascii")}
                email = detect_email()
                if email:
                    payload["account_email"] = email
                print(json.dumps(payload))
        except subprocess.TimeoutExpired:
            print(json.dumps({"omg_error": "agy timed out"}))
        except Exception as exc:
            print(json.dumps({"omg_error": str(exc)}))
        OMG_AGY_QUOTA_PY
        else
          "$_omg_bin" usage --json 2>/dev/null || printf '{"omg_error":"agy usage failed"}\\n'
        fi
        """
    }

    static func claudeReadScript() -> String {
        let markerArg = shellQuote(AgentQuotaClaudeStatusLine.marker)
        return """
        unset SDKROOT
        PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$PATH"
        export PATH
        if ! command -v python3 >/dev/null 2>&1; then
          printf '{"error":"python3 is not installed on remote host"}\\n'
          exit 0
        fi
        python3 - \(markerArg) <<'OMG_CLAUDE_QUOTA_PY'
        import base64, json, os, sys

        marker = sys.argv[1]
        claude_dir = os.environ.get("CLAUDE_CONFIG_DIR") or os.path.join(os.path.expanduser("~"), ".claude")
        settings_path = os.path.join(claude_dir, "settings.json")
        xdg = os.environ.get("XDG_CACHE_HOME") or os.path.join(os.path.expanduser("~"), ".cache")
        cache_path = os.path.join(xdg, "oh-my-ghostty", "agent-quota", "claude-usage.json")

        installed = False
        try:
            with open(settings_path, "r", encoding="utf-8") as f:
                root = json.load(f)
            if isinstance(root, dict):
                sl = root.get("statusLine")
                if isinstance(sl, dict) and isinstance(sl.get("command"), str) and marker in sl["command"]:
                    installed = True
        except Exception:
            installed = False

        if not installed:
            print(json.dumps({"state": "not_installed"}))
            sys.exit(0)

        account_email = None
        for candidate in (
            os.path.join(os.path.expanduser("~"), ".claude.json"),
            os.path.join(claude_dir, ".claude.json"),
        ):
            if os.path.islink(candidate) or not os.path.isfile(candidate):
                continue
            try:
                with open(candidate, "r", encoding="utf-8") as cf:
                    croot = json.load(cf)
                oa = croot.get("oauthAccount") if isinstance(croot, dict) else None
                email = oa.get("emailAddress") if isinstance(oa, dict) else None
                if isinstance(email, str) and email.strip():
                    account_email = email.strip()
                    break
            except Exception:
                continue

        try:
            with open(cache_path, "rb") as f:
                data = f.read()
            payload = {"state": "ok", "data": base64.b64encode(data).decode("ascii")}
            if account_email:
                payload["account_email"] = account_email
            print(json.dumps(payload))
        except FileNotFoundError:
            print(json.dumps({"state": "no_cache"}))
        except Exception as exc:
            print(json.dumps({"error": str(exc)}))
        OMG_CLAUDE_QUOTA_PY
        """
    }

    static func claudeInstallScript() -> String {
        let markerArg = shellQuote(AgentQuotaClaudeStatusLine.marker)
        return """
        unset SDKROOT
        PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$PATH"
        export PATH
        if ! command -v python3 >/dev/null 2>&1; then
          printf '{"error":"No python3 interpreter was found on remote host."}\\n'
          exit 0
        fi
        python3 - \(markerArg) <<'OMG_CLAUDE_INSTALL_PY'
        import json, os, shlex, sys, tempfile

        marker = sys.argv[1]
        claude_dir = os.environ.get("CLAUDE_CONFIG_DIR") or os.path.join(os.path.expanduser("~"), ".claude")
        settings_path = os.path.join(claude_dir, "settings.json")
        xdg = os.environ.get("XDG_CACHE_HOME") or os.path.join(os.path.expanduser("~"), ".cache")
        support_dir = os.path.join(xdg, "oh-my-ghostty", "agent-quota")
        script_path = os.path.join(support_dir, "claude-statusline.py")
        cache_path = os.path.join(support_dir, "claude-usage.json")

        def write_atomic(path, payload, mode=0o600):
            directory = os.path.dirname(path)
            os.makedirs(directory, mode=0o700, exist_ok=True)
            fd, temp = tempfile.mkstemp(prefix=".omg-tmp-", dir=directory)
            try:
                os.fchmod(fd, mode)
                with os.fdopen(fd, "wb") as handle:
                    fd = -1
                    handle.write(payload)
                    handle.flush()
                    os.fsync(handle.fileno())
                os.replace(temp, path)
            finally:
                if fd >= 0:
                    os.close(fd)

        try:
            if os.path.islink(claude_dir) or os.path.islink(settings_path):
                print(json.dumps({"error": "Refusing to write Claude settings through a symbolic link."}))
                sys.exit(0)

            root = {}
            if os.path.exists(settings_path):
                try:
                    with open(settings_path, "r", encoding="utf-8") as f:
                        loaded = json.load(f)
                    if not isinstance(loaded, dict):
                        raise ValueError("settings.json is not a JSON object")
                    root = loaded
                except Exception:
                    print(json.dumps({"error": "Claude Code already has an unreadable settings.json. OMG will not replace it."}))
                    sys.exit(0)
                sl = root.get("statusLine")
                if isinstance(sl, dict) and isinstance(sl.get("command"), str) and marker not in sl["command"]:
                    print(json.dumps({"error": "Claude Code already has a status line command (%s). OMG will not replace it." % sl["command"]}))
                    sys.exit(0)

            recorder = (
                "#!/usr/bin/env python3\\n"
                "# Generated by OMG. Records Claude Code's rate limits and prints a usage line.\\n"
                "import json, os, sys, tempfile, datetime\\n"
                "CACHE = " + json.dumps(cache_path) + "\\n"
                "def main():\\n"
                "    raw = sys.stdin.read()\\n"
                "    try:\\n"
                "        data = json.loads(raw) if raw.strip() else {}\\n"
                "    except Exception:\\n"
                "        data = {}\\n"
                "    if not isinstance(data, dict):\\n"
                "        data = {}\\n"
                "    limits = data.get('rate_limits')\\n"
                "    if isinstance(limits, dict):\\n"
                "        data['recorded_at'] = datetime.datetime.now(datetime.timezone.utc).isoformat()\\n"
                "        write_cache(json.dumps(data).encode('utf-8'))\\n"
                "    line = usage_line(limits)\\n"
                "    if line:\\n"
                "        sys.stdout.write(line)\\n"
                "def write_cache(payload):\\n"
                "    try:\\n"
                "        d = os.path.dirname(CACHE)\\n"
                "        os.makedirs(d, mode=0o700, exist_ok=True)\\n"
                "        fd, tmp = tempfile.mkstemp(prefix='.claude-usage-', dir=d)\\n"
                "        try:\\n"
                "            os.fchmod(fd, 0o600)\\n"
                "            with os.fdopen(fd, 'wb') as h:\\n"
                "                fd = -1\\n"
                "                h.write(payload)\\n"
                "                h.flush()\\n"
                "                os.fsync(h.fileno())\\n"
                "            os.replace(tmp, CACHE)\\n"
                "        finally:\\n"
                "            if fd >= 0:\\n"
                "                os.close(fd)\\n"
                "    except Exception:\\n"
                "        pass\\n"
                "def usage_line(limits):\\n"
                "    if not isinstance(limits, dict):\\n"
                "        return ''\\n"
                "    parts = []\\n"
                "    for key, name in (('five_hour', '5h'), ('seven_day', '7d')):\\n"
                "        w = limits.get(key)\\n"
                "        if not isinstance(w, dict):\\n"
                "            continue\\n"
                "        used = w.get('used_percentage')\\n"
                "        if not isinstance(used, (int, float)):\\n"
                "            continue\\n"
                "        parts.append('%s %d%% left' % (name, max(0, min(100, round(100 - used)))))\\n"
                "    return ' · '.join(parts)\\n"
                "main()\\n"
            )
            write_atomic(script_path, recorder.encode("utf-8"), mode=0o700)

            backup_path = settings_path + ".omg-backup"
            if os.path.exists(settings_path) and not os.path.exists(backup_path):
                try:
                    with open(settings_path, "rb") as f:
                        write_atomic(backup_path, f.read(), mode=0o600)
                except Exception:
                    pass

            command = "%s %s #%s" % (shlex.quote(sys.executable), shlex.quote(script_path), marker)
            root["statusLine"] = {"type": "command", "command": command}
            encoded = (json.dumps(root, indent=2, sort_keys=True) + "\\n").encode("utf-8")
            write_atomic(settings_path, encoded, mode=0o600)
            print(json.dumps({"ok": True}))
        except Exception as exc:
            print(json.dumps({"error": str(exc)}))
        OMG_CLAUDE_INSTALL_PY
        """
    }

    // MARK: - Helpers

    private static func decodeLastJSONObject(from data: Data) -> [String: Any]? {
        if let direct = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            return direct
        }
        guard let text = String(data: data, encoding: .utf8) else { return nil }
        for line in text.split(separator: "\n", omittingEmptySubsequences: true).reversed() {
            guard let lineData = String(line).data(using: .utf8),
                  let object = try? JSONSerialization.jsonObject(with: lineData) as? [String: Any] else {
                continue
            }
            return object
        }
        return nil
    }

    private static func shellQuote(_ value: String) -> String {
        "'" + value.replacingOccurrences(of: "'", with: "'\\''") + "'"
    }
}
