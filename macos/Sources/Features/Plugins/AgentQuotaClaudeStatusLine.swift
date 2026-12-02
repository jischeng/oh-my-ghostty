import Foundation

/// Installs and removes OMG's Claude Code status line command.
///
/// Claude Code hands the configured status line command a JSON snapshot of the
/// session that includes `rate_limits` on subscription plans. OMG's command
/// records that snapshot and prints a compact usage line, so reading Claude quota
/// costs **no extra request and no credential access**: OMG never reads the
/// Keychain and never calls `api.anthropic.com`.
///
/// Installing is opt-in. OMG refuses to overwrite a status line it did not write,
/// and backs the file up before the first change.
enum AgentQuotaClaudeStatusLine {
    static let marker = "omg-claude-quota"

    enum InstallError: LocalizedError {
        case existingStatusLine(String)
        case unsafePath
        case pythonUnavailable

        var errorDescription: String? {
            switch self {
            case .existingStatusLine(let command):
                "Claude Code already has a status line command (\(command)). OMG will not replace it."
            case .unsafePath:
                "Refusing to write Claude settings through a symbolic link."
            case .pythonUnavailable:
                "No python3 interpreter was found to run the Claude status line command."
            }
        }
    }

    // MARK: - Paths

    static func claudeConfigDirectory(
        environment: [String: String] = ProcessInfo.processInfo.environment
    ) -> URL {
        if let configured = environment["CLAUDE_CONFIG_DIR"], !configured.isEmpty {
            return URL(fileURLWithPath: configured, isDirectory: true)
        }
        return FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".claude", isDirectory: true)
    }

    static func settingsURL(
        environment: [String: String] = ProcessInfo.processInfo.environment
    ) -> URL {
        claudeConfigDirectory(environment: environment).appendingPathComponent("settings.json")
    }

    /// Where OMG keeps the recorder script and the snapshot it writes.
    static var supportDirectory: URL {
        OMGApplicationEnvironment.applicationSupportURL()
            .appendingPathComponent("AgentQuota", isDirectory: true)
    }

    static var scriptURL: URL { supportDirectory.appendingPathComponent("claude-statusline.py") }
    static var cacheURL: URL { supportDirectory.appendingPathComponent("claude-usage.json") }

    // MARK: - State

    enum State: Equatable {
        case absent
        case installed
        case foreign(String)
        case unreadable

        var isInstalled: Bool { self == .installed }
    }

    static func currentState(
        environment: [String: String] = ProcessInfo.processInfo.environment
    ) -> State {
        guard let root = readSettings(environment: environment) else {
            return FileManager.default.fileExists(atPath: settingsURL(environment: environment).path)
                ? .unreadable
                : .absent
        }
        guard let statusLine = root["statusLine"] as? [String: Any],
              let command = statusLine["command"] as? String else {
            return .absent
        }
        return command.contains(marker) ? .installed : .foreign(command)
    }

    private static func readSettings(environment: [String: String]) -> [String: Any]? {
        let url = settingsURL(environment: environment)
        guard let data = try? Data(contentsOf: url) else { return nil }
        return try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    }

    // MARK: - Install

    @discardableResult
    static func install(
        environment: [String: String] = ProcessInfo.processInfo.environment
    ) throws -> String {
        let url = settingsURL(environment: environment)
        try ensureNotSymlink(url)
        try ensureNotSymlink(url.deletingLastPathComponent())

        switch currentState(environment: environment) {
        case .foreign(let command):
            throw InstallError.existingStatusLine(command)
        case .unreadable:
            throw InstallError.existingStatusLine("unreadable settings.json")
        case .installed, .absent:
            break
        }

        let interpreter = AgentQuotaCLI.executable(named: "python3") ?? "/usr/bin/python3"
        guard FileManager.default.isExecutableFile(atPath: interpreter) else {
            throw InstallError.pythonUnavailable
        }

        try OMGPrivateFileWriter.writeAtomically(
            Data(Self.recorderScript.utf8),
            to: scriptURL,
            permissions: 0o700
        )

        let command = "\(shellQuote(interpreter)) \(shellQuote(scriptURL.path)) #\(marker)"
        var root = readSettings(environment: environment) ?? [:]
        root["statusLine"] = ["type": "command", "command": command]
        try writeSettings(root, to: url)
        return command
    }

    static func uninstall(
        environment: [String: String] = ProcessInfo.processInfo.environment
    ) throws {
        let url = settingsURL(environment: environment)
        guard var root = readSettings(environment: environment) else { return }
        guard let statusLine = root["statusLine"] as? [String: Any],
              let command = statusLine["command"] as? String,
              command.contains(marker) else { return }
        try ensureNotSymlink(url)
        root.removeValue(forKey: "statusLine")
        try writeSettings(root, to: url)
    }

    // MARK: - Writing

    private static func writeSettings(_ root: [String: Any], to url: URL) throws {
        let backup = url.appendingPathExtension("omg-backup")
        if let existing = try? Data(contentsOf: url),
           !FileManager.default.fileExists(atPath: backup.path) {
            try? OMGPrivateFileWriter.writeAtomically(existing, to: backup)
        }
        let data = try JSONSerialization.data(
            withJSONObject: root,
            options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        )
        try OMGPrivateFileWriter.writeAtomically(data, to: url)
    }

    private static func ensureNotSymlink(_ url: URL) throws {
        var st = stat()
        guard Darwin.lstat(url.path, &st) == 0 else { return }
        if (st.st_mode & S_IFMT) == S_IFLNK { throw InstallError.unsafePath }
    }

    private static func shellQuote(_ value: String) -> String {
        "'" + value.replacingOccurrences(of: "'", with: "'\\''") + "'"
    }

    // MARK: - Recorder script

    static let recorderScript = """
    #!/usr/bin/env python3
    # Generated by OMG. Records Claude Code's rate limits and prints a usage line.
    # Claude Code passes the session snapshot on stdin; nothing here makes a request.
    import json, os, sys, tempfile, datetime

    CACHE = \(pythonString(cacheURL.path))


    def main():
        raw = sys.stdin.read()
        try:
            data = json.loads(raw) if raw.strip() else {}
        except Exception:
            data = {}
        if not isinstance(data, dict):
            data = {}
        limits = data.get("rate_limits")
        if isinstance(limits, dict):
            data["recorded_at"] = datetime.datetime.now(datetime.timezone.utc).isoformat()
            write_cache(json.dumps(data).encode("utf-8"))
        line = usage_line(limits)
        if line:
            sys.stdout.write(line)


    def write_cache(payload):
        try:
            directory = os.path.dirname(CACHE)
            os.makedirs(directory, mode=0o700, exist_ok=True)
            fd, temporary = tempfile.mkstemp(prefix=".claude-usage-", dir=directory)
            try:
                os.fchmod(fd, 0o600)
                with os.fdopen(fd, "wb") as handle:
                    fd = -1
                    handle.write(payload)
                    handle.flush()
                    os.fsync(handle.fileno())
                os.replace(temporary, CACHE)
            finally:
                if fd >= 0:
                    os.close(fd)
        except Exception:
            pass


    def usage_line(limits):
        if not isinstance(limits, dict):
            return ""
        parts = []
        for key, name in (("five_hour", "5h"), ("seven_day", "7d")):
            window = limits.get(key)
            if not isinstance(window, dict):
                continue
            used = window.get("used_percentage")
            if not isinstance(used, (int, float)):
                continue
            parts.append("%s %d%% left" % (name, max(0, min(100, round(100 - used)))))
        return " · ".join(parts)


    main()
    """

    private static func pythonString(_ value: String) -> String {
        let escaped = value
            .replacingOccurrences(of: "\\", with: "\\\\")
            .replacingOccurrences(of: "\"", with: "\\\"")
        return "\"\(escaped)\""
    }
}
