import AppKit
import CryptoKit
import Darwin
import Foundation
import Network
import os

struct SessionRuntimePolicy: Codable, Equatable, Sendable {
    var detachedTTLSeconds = 259_200
    var expiresAt: Int?
    var closeOnAgentDone = false
    var agentDoneGraceSeconds = 60
    var terminateGraceSeconds = 5
    var hostIdleSeconds = 300
    var recordRetentionSeconds = 604_800

    enum CodingKeys: String, CodingKey {
        case detachedTTLSeconds = "detached_ttl_seconds"
        case expiresAt = "expires_at"
        case closeOnAgentDone = "close_on_agent_done"
        case agentDoneGraceSeconds = "agent_done_grace_seconds"
        case terminateGraceSeconds = "terminate_grace_seconds"
        case hostIdleSeconds = "host_idle_seconds"
        case recordRetentionSeconds = "record_retention_seconds"
    }
}

enum SessionRuntimeConnectionState: Equatable, Sendable {
    case connecting(attempt: Int)
    case reconnecting(attempt: Int, retryInMilliseconds: Int?)
    case attention(attempt: Int, message: String?)
    case sessionGone(message: String?)
    case ready
    case failed(message: String?, retryable: Bool = true)
    case exited(exitCode: Int)

    private struct Payload: Decodable {
        let state: String
        var attempt: Int?
        var retryInMS: Int?
        var message: String?
        var retryable: Bool?
        var sessionGone: Bool?
        var exitCode: Int?

        enum CodingKeys: String, CodingKey {
            case state, attempt, message, retryable
            case retryInMS = "retry_in_ms"
            case sessionGone = "session_gone"
            case exitCode = "exit_code"
        }
    }

    static func sanitizeMessage(_ raw: String?) -> String? {
        raw.map { value in
            String(value.unicodeScalars.prefix(2_048).map {
                CharacterSet.controlCharacters.contains($0) ? " " : Character($0)
            })
        }
    }

    static func decode(_ metadata: String) -> Self? {
        guard metadata.utf8.count <= 8_192,
              let data = metadata.data(using: .utf8),
              let payload = try? JSONDecoder().decode(Payload.self, from: data) else { return nil }
        let attempt = max(0, min(payload.attempt ?? 0, 1_000_000))
        let retry = payload.retryInMS.map { max(0, min($0, 86_400_000)) }
        let message = sanitizeMessage(payload.message)
        if payload.state == "exited" {
            guard let exitCode = payload.exitCode else { return nil }
            return .exited(exitCode: exitCode)
        }
        if payload.state == "session_gone" || payload.sessionGone == true {
            return .sessionGone(message: message)
        }
        return switch payload.state {
        case "connecting": .connecting(attempt: attempt)
        case "reconnecting": .reconnecting(attempt: attempt, retryInMilliseconds: retry)
        case "attention": .attention(attempt: attempt, message: message)
        case "ready": .ready
        case "failed": .failed(message: message, retryable: payload.retryable ?? true)
        default: nil
        }
    }

    var isSessionGone: Bool {
        if case .sessionGone = self { return true }
        return false
    }

    var canRetry: Bool {
        switch self {
        case .ready, .connecting, .exited: false
        case .reconnecting(_, let delay): delay != nil
        case .attention, .sessionGone: true
        case .failed(_, let retryable): retryable
        }
    }

    var attempt: Int {
        switch self {
        case .connecting(let attempt), .attention(let attempt, _): attempt
        case .reconnecting(let attempt, _): attempt
        case .sessionGone, .ready, .failed, .exited: 0
        }
    }
}

struct SessionRuntimeRecreateRequest: Codable, Equatable, Sendable {
    var version = "recreate/1"
    let id: String
    var cwd: String?
    var cols: UInt16?
    var rows: UInt16?
    var pixelWidth: UInt16?
    var pixelHeight: UInt16?
    var term: String?
    var colorterm: String?
    var termProgram: String?
    var termProgramVersion: String?
    var colorScheme: String?
    var foreground: [UInt8]?
    var background: [UInt8]?
    var cursor: [UInt8]?
    var resume: SessionRuntimeHandoffResume?
    var interactive: Bool?

    enum CodingKeys: String, CodingKey {
        case version, id, cwd, cols, rows, term, colorterm, foreground, background, cursor, resume, interactive
        case pixelWidth = "pixel_width"
        case pixelHeight = "pixel_height"
        case termProgram = "term_program"
        case termProgramVersion = "term_program_version"
        case colorScheme = "color_scheme"
    }
}

struct SessionRuntimeDescriptor: Codable, Equatable, Sendable {
    static let environmentKey = "OMG_SESSION_RUNTIME_DESCRIPTOR"
    static let localRuntimeEnvironmentKey = "OMG_RUNTIME_LOCAL"
    static let attachExistingEnvironmentKey = "OMG_RUNTIME_ATTACH_EXISTING"
    static let resurrectWorkingDirectoryEnvironmentKey = "OMG_RUNTIME_RESURRECT_CWD"
    static let recreateIfGoneEnvironmentKey = "OMG_RUNTIME_RECREATE_IF_GONE"
    static let handoffResumeEnvironmentKey = "OMG_RUNTIME_HANDOFF_RESUME"
    static let unifiedRemoteHostModel = "single-host-v1"
    /// Nil identifies a local host runtime. Older archives always contain an SSH connection.
    var connection: GitSSHConnection?
    var revision: String
    var policy: SessionRuntimePolicy
    var localWorkingDirectory: String?
    /// Used only when creating this pane. Reattach never changes a live cwd.
    var initialWorkingDirectory: String?
    /// Identifies the remote host state model (`"single-host-v1"` for unified
    /// snapshot-scoped `omgd host-remote` + `session-holder`; `nil` for legacy
    /// monolithic per-revision remote `omgd host` archives such as v0.22.1).
    var remoteHostModel: String?
    var attachOnlyOnRestore: Bool?

    var isLocal: Bool { connection == nil }
    var usesUnifiedRemoteHost: Bool {
        !isLocal && remoteHostModel == Self.unifiedRemoteHostModel
    }
    var displayEndpoint: String {
        connection?.displayEndpoint ?? localWorkingDirectory ?? FileManager.default.homeDirectoryForCurrentUser.path
    }
    var launchWorkingDirectory: String {
        connection?.localWorkingDirectory ?? localWorkingDirectory
            ?? FileManager.default.homeDirectoryForCurrentUser.path
    }

    static func validWorkingDirectory(_ value: String?) -> String? {
        guard let value, value.hasPrefix("/"), value.utf8.count <= 4096, !value.contains("\0") else { return nil }
        return value
    }

    var identity: String {
        let input: String
        if let connection {
            input = connection.identity + "\0" + revision
        } else {
            let supportPath = SessionRuntimeConnections.normalizedSupportPath(
                OMGApplicationEnvironment.applicationSupportURL()
            )
            input = "local:\(supportPath)"
        }
        return SHA256.hash(data: Data(input.utf8))
            .map { String(format: "%02x", $0) }.joined()
    }

    func configure(_ config: inout Ghostty.SurfaceConfiguration) throws {
        config.environmentVariables[Self.environmentKey] = String(data: try JSONEncoder().encode(self), encoding: .utf8)
        config.environmentVariables[Self.localRuntimeEnvironmentKey] = isLocal ? "1" : ""
        config.environmentVariables[Self.attachExistingEnvironmentKey] = ""
        config.environmentVariables.removeValue(forKey: Self.recreateIfGoneEnvironmentKey)
    }

    func configureAttachExisting(_ config: inout Ghostty.SurfaceConfiguration) throws {
        try configure(&config)
        config.environmentVariables[Self.attachExistingEnvironmentKey] = "1"
    }

    func configureSavedRestore(
        _ config: inout Ghostty.SurfaceConfiguration,
        createRuntime: Bool,
        recreateIfGone: Bool = true
    ) throws {
        if createRuntime {
            try configure(&config)
            config.environmentVariables.removeValue(forKey: Self.resurrectWorkingDirectoryEnvironmentKey)
            config.environmentVariables.removeValue(forKey: Self.recreateIfGoneEnvironmentKey)
            config.workingDirectory = isLocal
                ? initialWorkingDirectory ?? config.workingDirectory ?? localWorkingDirectory
                : nil
        } else {
            let savedWorkingDirectory = Self.validWorkingDirectory(
                config.workingDirectory ?? localWorkingDirectory
            )
            try configureAttachExisting(&config)
            config.environmentVariables[Self.recreateIfGoneEnvironmentKey] =
                recreateIfGone && attachOnlyOnRestore != true ? "1" : ""
            if isLocal {
                if let resurrectWorkingDirectory = savedWorkingDirectory
                    ?? Self.validWorkingDirectory(FileManager.default.homeDirectoryForCurrentUser.path) {
                    config.environmentVariables[Self.resurrectWorkingDirectoryEnvironmentKey] = resurrectWorkingDirectory
                } else {
                    config.environmentVariables.removeValue(forKey: Self.resurrectWorkingDirectoryEnvironmentKey)
                }
            } else {
                config.environmentVariables.removeValue(forKey: Self.resurrectWorkingDirectoryEnvironmentKey)
            }
            config.workingDirectory = nil
        }
    }

    func openRequest(
        pane: UUID,
        attachExisting: Bool,
        recreateIfGone: Bool = false,
        fallbackWorkingDirectory: String? = nil,
        cols: UInt16? = nil,
        rows: UInt16? = nil,
        pixelWidth: UInt16? = nil,
        pixelHeight: UInt16? = nil,
        term: String? = nil,
        colorterm: String? = nil,
        termProgram: String? = nil,
        termProgramVersion: String? = nil,
        resume: SessionRuntimeHandoffResume? = nil
    ) throws -> String {
        struct Request: Encodable {
            let id: String
            let policy: SessionRuntimePolicy
            let create: Bool
            let cwd: String?
            let recreateIfGone: Bool?
            let cols: UInt16?
            let rows: UInt16?
            let pixelWidth: UInt16?
            let pixelHeight: UInt16?
            let term: String?
            let colorterm: String?
            let termProgram: String?
            let termProgramVersion: String?
            let resume: SessionRuntimeHandoffResume?

            enum CodingKeys: String, CodingKey {
                case id, policy, create, cwd, resume
                case recreateIfGone = "recreate_if_gone"
                case cols, rows
                case pixelWidth = "pixel_width"
                case pixelHeight = "pixel_height"
                case term, colorterm
                case termProgram = "term_program"
                case termProgramVersion = "term_program_version"
            }
        }
        let directory: String? = if attachExisting {
            recreateIfGone
                ? Self.validWorkingDirectory(
                    fallbackWorkingDirectory ?? initialWorkingDirectory ?? localWorkingDirectory
                )
                : nil
        } else {
            Self.validWorkingDirectory(
                fallbackWorkingDirectory ?? initialWorkingDirectory ?? (isLocal ? localWorkingDirectory : nil)
            )
        }
        let remoteSpawns = !isLocal && (!attachExisting || recreateIfGone)
        let bundleVersion = (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let data = try JSONEncoder().encode(Request(
            id: pane.uuidString.lowercased(),
            policy: policy,
            create: !attachExisting,
            cwd: directory,
            recreateIfGone: attachExisting && recreateIfGone ? true : nil,
            cols: cols,
            rows: rows,
            pixelWidth: pixelWidth,
            pixelHeight: pixelHeight,
            term: term,
            colorterm: colorterm ?? (remoteSpawns ? "truecolor" : nil),
            termProgram: termProgram ?? (remoteSpawns ? "ghostty" : nil),
            termProgramVersion: termProgramVersion ?? (remoteSpawns ? (bundleVersion?.isEmpty == false ? bundleVersion : nil) : nil),
            resume: remoteSpawns ? resume : nil
        ))
        guard let result = String(data: data, encoding: .utf8) else { throw CocoaError(.fileReadCorruptFile) }
        return result
    }
}

enum SessionRuntimeRetryCommand {
    static func arguments(socket: URL, interactive: Bool) -> [String] {
        ["retry-local", socket.path] + (interactive ? ["--interactive"] : [])
    }
}

enum SessionRuntimeRestorationPolicy {
    static func attachesSavedRuntime(for mode: OMGStartupMode) -> Bool {
        mode == .restoreSessions
    }

    static func createsFreshPaneIDsFromSavedState(for mode: OMGStartupMode) -> Bool {
        mode == .restoreTabs
    }
}

@MainActor
struct SessionRuntimeCloseCopy: Equatable {
    let hasPersistentRuntime: Bool
    let hasOrdinaryProcess: Bool
    let hasRuntimeSession: Bool
    let hasRemoteSSH: Bool
    let hasOrdinaryOnlyProcess: Bool
    private var quitPolicy: SessionRuntimeQuitPolicy?
    private var quitSessions: [SessionRuntimeQuitSession]?
    private var deferredPaneIDs = Set<UUID>()

    init(
        hasPersistentRuntime: Bool,
        hasOrdinaryProcess: Bool,
        hasRemoteSSH: Bool = false
    ) {
        self.hasPersistentRuntime = hasPersistentRuntime
        self.hasOrdinaryProcess = hasOrdinaryProcess
        self.hasRuntimeSession = hasPersistentRuntime || hasRemoteSSH
        self.hasRemoteSSH = hasRemoteSSH
        self.hasOrdinaryOnlyProcess = hasOrdinaryProcess
    }

    init(surfaces: [Ghostty.SurfaceView], quitPolicy: SessionRuntimeQuitPolicy? = nil,
         records: [SessionRuntimeQuitSession]? = nil, deferred: Set<UUID> = []) {
        hasPersistentRuntime = surfaces.contains { $0.runtimeDescriptor != nil }
        hasOrdinaryProcess = surfaces.contains { $0.runtimeDescriptor == nil }
        hasRuntimeSession = surfaces.contains {
            $0.runtimeDescriptor != nil || $0.runtimeInlineSession != nil
        }
        hasRemoteSSH = surfaces.contains {
            $0.runtimeDescriptor?.isLocal == false || $0.runtimeInlineSession != nil
        }
        hasOrdinaryOnlyProcess = surfaces.contains {
            $0.runtimeDescriptor == nil && $0.runtimeInlineSession == nil
        }
        self.quitPolicy = quitPolicy
        quitSessions = quitPolicy.map { _ in records ?? surfaces.map(SessionRuntimeQuitSession.init) }
        deferredPaneIDs = deferred
    }

    func tabMessage(retentionMinutes: Double, strings: SettingsStrings) -> String {
        closeUndoMessage(isTab: true, retentionMinutes: retentionMinutes, strings: strings)
    }

    func splitMessage(retentionMinutes: Double, strings: SettingsStrings) -> String {
        closeUndoMessage(isTab: false, retentionMinutes: retentionMinutes, strings: strings)
    }

    private func closeUndoMessage(
        isTab: Bool,
        retentionMinutes: Double,
        strings: SettingsStrings
    ) -> String {
        let canRecoverViaUndo = hasRuntimeSession && retentionMinutes.isFinite && retentionMinutes > 0
        if canRecoverViaUndo {
            let formatted = Self.formattedRetentionMinutes(retentionMinutes)
            let durationEN = "\(formatted) \(formatted == "1" ? "minute" : "minutes")"
            let durationZH = "\(formatted) 分钟"
            switch (hasRemoteSSH, hasOrdinaryOnlyProcess) {
            case (true, true):
                return strings.t(
                    isTab
                        ? "Persistent sessions in this tab (including remote SSH sessions) will remain recoverable via Undo (Cmd+Shift+T / Cmd+Z) for \(durationEN) before ending. Ordinary terminal processes will be terminated."
                        : "Persistent sessions in this split (including remote SSH sessions) will remain recoverable via Undo (Cmd+Shift+T / Cmd+Z) for \(durationEN) before ending. Ordinary terminal processes will be terminated.",
                    isTab
                        ? "此标签页中的持久会话（包含远程 SSH 会话）在关闭后 \(durationZH)内可通过撤销（Cmd+Shift+T / Cmd+Z）恢复，超时后结束。普通终端进程将被终止。"
                        : "此分屏中的持久会话（包含远程 SSH 会话）在关闭后 \(durationZH)内可通过撤销（Cmd+Shift+T / Cmd+Z）恢复，超时后结束。普通终端进程将被终止。"
                )
            case (true, false):
                return strings.t(
                    isTab
                        ? "Sessions in this tab (including remote SSH sessions) will remain recoverable via Undo (Cmd+Shift+T / Cmd+Z) for \(durationEN) before ending."
                        : "This session (including remote SSH sessions) will remain recoverable via Undo (Cmd+Shift+T / Cmd+Z) for \(durationEN) before ending.",
                    isTab
                        ? "此标签页中的会话（包含远程 SSH 会话）在关闭后 \(durationZH)内可通过撤销（Cmd+Shift+T / Cmd+Z）恢复，超时后结束。"
                        : "此分屏中的会话（包含远程 SSH 会话）在关闭后 \(durationZH)内可通过撤销（Cmd+Shift+T / Cmd+Z）恢复，超时后结束。"
                )
            case (false, true):
                return strings.t(
                    isTab
                        ? "Persistent sessions in this tab will remain recoverable via Undo (Cmd+Shift+T / Cmd+Z) for \(durationEN) before ending. Ordinary terminal processes will be terminated."
                        : "Persistent sessions in this split will remain recoverable via Undo (Cmd+Shift+T / Cmd+Z) for \(durationEN) before ending. Ordinary terminal processes will be terminated.",
                    isTab
                        ? "此标签页中的持久会话在关闭后 \(durationZH)内可通过撤销（Cmd+Shift+T / Cmd+Z）恢复，超时后结束。普通终端进程将被终止。"
                        : "此分屏中的持久会话在关闭后 \(durationZH)内可通过撤销（Cmd+Shift+T / Cmd+Z）恢复，超时后结束。普通终端进程将被终止。"
                )
            case (false, false):
                return strings.t(
                    "This session will remain recoverable via Undo (Cmd+Shift+T / Cmd+Z) for \(durationEN) before ending.",
                    "此会话在关闭后 \(durationZH)内可通过撤销（Cmd+Shift+T / Cmd+Z）恢复，超时后结束。"
                )
            }
        }

        if hasRemoteSSH {
            return strings.t(
                isTab
                    ? "The terminal still has a running process. Closing this tab will immediately end its sessions (including remote SSH sessions)."
                    : "The terminal still has a running process. Closing this terminal will immediately end its sessions (including remote SSH sessions).",
                isTab
                    ? "终端仍有运行中的进程。关闭此标签页后，会话（包含远程 SSH 会话）将被立即结束。"
                    : "终端仍有运行中的进程。关闭此终端后，会话（包含远程 SSH 会话）将被立即结束。"
            )
        }

        return strings.t(
            isTab
                ? "The terminal still has a running process. If you close the tab, the process will be killed."
                : "The terminal still has a running process. If you close the terminal, the process will be killed.",
            isTab
                ? "终端仍有运行中的进程。关闭此标签页后，该进程将被立即终止。"
                : "终端仍有运行中的进程。关闭此终端后，该进程将被立即终止。"
        )
    }

    private static func formattedRetentionMinutes(_ minutes: Double) -> String {
        let clamped = min(max(minutes, 0), 1440)
        if clamped.rounded() == clamped {
            return String(Int(clamped))
        }
        var text = String(format: "%.2f", clamped)
        while text.last == "0" { text.removeLast() }
        if text.last == "." { text.removeLast() }
        return text
    }

    func windowMessage(allWindows: Bool, strings: SettingsStrings) -> String {
        switch (hasPersistentRuntime, hasOrdinaryProcess) {
        case (true, true):
            return strings.t(
                allWindows
                    ? "Ordinary terminal processes will be terminated; persistent sessions will continue in the background."
                    : "Ordinary terminal processes in this window will be terminated; persistent sessions will continue in the background.",
                allWindows
                    ? "普通终端进程将被终止；持久会话会在后台继续运行。"
                    : "此窗口中的普通终端进程将被终止；持久会话会在后台继续运行。"
            )
        case (true, false):
            return strings.t(
                allWindows
                    ? "Persistent sessions will continue running in the background."
                    : "Persistent sessions in this window will continue running in the background.",
                allWindows
                    ? "持久会话会在后台继续运行。"
                    : "此窗口中的持久会话会在后台继续运行。"
            )
        case (false, true):
            return strings.t(
                allWindows
                    ? "All terminal sessions will be terminated."
                    : "All terminal sessions in this window will be terminated.",
                allWindows
                    ? "所有终端会话都将被终止。"
                    : "此窗口中的所有终端会话都将被终止。"
            )
        case (false, false):
            return ""
        }
    }

    func quitMessage(multipleWindows: Bool, strings: SettingsStrings) -> String {
        if let quitPolicy, let quitSessions {
            return quitPolicy.message(sessions: quitSessions, ordinary: hasOrdinaryProcess, strings: strings,
                                      deferred: deferredPaneIDs)
        }
        switch (hasPersistentRuntime, hasOrdinaryProcess) {
        case (true, true):
            return strings.t(
                multipleWindows
                    ? "If you quit without reviewing windows, ordinary terminal processes will be terminated; persistent sessions will continue in the background."
                    : "Ordinary terminal processes will be terminated; persistent sessions will continue in the background.",
                multipleWindows
                    ? "如果不检查窗口就退出，普通终端进程将被终止；持久会话会在后台继续运行。"
                    : "普通终端进程将被终止；持久会话会在后台继续运行。"
            )
        case (true, false):
            return strings.t(
                "Persistent sessions will continue running in the background after OMG quits.",
                "退出 OMG 后，持久会话会在后台继续运行。"
            )
        case (false, true):
            return strings.t(
                multipleWindows
                    ? "If you don't review your windows, any running processes will be terminated."
                    : "The terminal still has a running process. If you quit, the process will be killed.",
                multipleWindows
                    ? "如果不检查窗口，所有运行中的进程都将被终止。"
                    : "终端仍有运行中的进程。退出后，该进程将被终止。"
            )
        case (false, false):
            return ""
        }
    }

    func quitButtonTitle(multipleWindows: Bool, strings: SettingsStrings) -> String {
        if let quitPolicy, let quitSessions {
            let continuing = quitSessions.contains {
                $0.descriptor.map(quitPolicy.keeps) == true || $0.inline != nil && quitPolicy.keepSSH
            }
            return continuing ? strings.t("Quit", "退出") : strings.t("Terminate Sessions", "结束会话")
        }
        if hasPersistentRuntime {
            return strings.t("Quit", "退出")
        }
        return multipleWindows
            ? strings.t("Terminate Processes", "终止进程")
            : strings.t("Terminate", "终止")
    }
}

final class TerminalPaneIDRemapping {
    var ids: [String: String] = [:]
}

enum TerminalPaneIDDecodeContext {
    private static let key = "omg.terminal.restore-pane-id-remapping"

    static func withRemapping<T>(
        _ remapping: TerminalPaneIDRemapping,
        decode: () throws -> T
    ) rethrows -> T {
        let dictionary = Thread.current.threadDictionary
        let previous = dictionary[key]
        dictionary[key] = remapping
        defer {
            if let previous {
                dictionary[key] = previous
            } else {
                dictionary.removeObject(forKey: key)
            }
        }
        return try decode()
    }

    static func record(archivedID: UUID, restoredID: UUID) {
        guard archivedID != restoredID,
              let remapping = Thread.current.threadDictionary[key] as? TerminalPaneIDRemapping else { return }
        remapping.ids[archivedID.uuidString] = restoredID.uuidString
    }
}

enum SessionRuntimeBridgeStorage {
    static func directory(
        for descriptor: SessionRuntimeDescriptor,
        pane: UUID,
        purpose: String,
        applicationSupportRoot: URL? = nil,
        homeDirectory: URL? = nil
    ) throws -> URL {
        guard descriptor.isLocal,
              !purpose.isEmpty,
              purpose.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || "-_".contains($0)) }) else {
            throw CocoaError(.validationMissingMandatoryProperty)
        }
        let home = homeDirectory ?? FileManager.default.homeDirectoryForCurrentUser
        let root = SessionRuntimeConnections.localStateDirectory(
            for: descriptor,
            applicationSupportRoot: applicationSupportRoot,
            homeDirectory: home
        )
        let directories = [
            home.appendingPathComponent(".omg", isDirectory: true),
            home.appendingPathComponent(".omg/run", isDirectory: true),
            root,
            root.appendingPathComponent("bridges", isDirectory: true),
            root.appendingPathComponent("bridges/\(pane.uuidString.lowercased())", isDirectory: true),
            root.appendingPathComponent("bridges/\(pane.uuidString.lowercased())/\(purpose)", isDirectory: true),
        ]
        for directory in directories { try ensurePrivateDirectory(directory) }
        return directories[directories.count - 1]
    }

    static func capabilityToken(in directory: URL) throws -> String {
        let tokenURL = directory.appendingPathComponent("capability")
        let path = tokenURL.path
        let existing = Darwin.open(path, O_RDONLY | O_NOFOLLOW)
        if existing >= 0 {
            defer { Darwin.close(existing) }
            return try readToken(existing)
        }
        guard errno == ENOENT else { throw POSIXError(.init(rawValue: errno) ?? .EIO) }

        let token = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
            + UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
        let fd = Darwin.open(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
        guard fd >= 0 else {
            if errno == EEXIST { return try capabilityToken(in: directory) }
            throw POSIXError(.init(rawValue: errno) ?? .EIO)
        }
        defer { Darwin.close(fd) }
        guard fchmod(fd, 0o600) == 0 else { throw POSIXError(.init(rawValue: errno) ?? .EIO) }
        var info = stat()
        guard fstat(fd, &info) == 0,
              info.st_uid == getuid(),
              info.st_mode & S_IFMT == S_IFREG,
              info.st_mode & 0o777 == 0o600 else {
            throw CocoaError(.fileWriteNoPermission)
        }
        let bytes = Array(token.utf8)
        var offset = 0
        while offset < bytes.count {
            let written = bytes.withUnsafeBytes {
                Darwin.write(fd, $0.baseAddress!.advanced(by: offset), bytes.count - offset)
            }
            guard written > 0 else { throw POSIXError(.init(rawValue: errno) ?? .EIO) }
            offset += written
        }
        guard fsync(fd) == 0 else { throw POSIXError(.init(rawValue: errno) ?? .EIO) }
        return token
    }

    static func readPrivateFile(at url: URL, maximumSize: Int) throws -> Data {
        let fd = Darwin.open(url.path, O_RDONLY | O_NOFOLLOW)
        guard fd >= 0 else { throw POSIXError(.init(rawValue: errno) ?? .EIO) }
        defer { Darwin.close(fd) }
        var info = stat()
        guard fstat(fd, &info) == 0,
              info.st_uid == getuid(),
              info.st_mode & S_IFMT == S_IFREG,
              info.st_mode & 0o077 == 0,
              info.st_size >= 0, info.st_size <= maximumSize else {
            throw CocoaError(.fileReadNoPermission)
        }
        var data = Data()
        data.reserveCapacity(Int(info.st_size))
        var buffer = [UInt8](repeating: 0, count: 16 * 1024)
        while true {
            let count = buffer.withUnsafeMutableBytes {
                Darwin.read(fd, $0.baseAddress, $0.count)
            }
            if count == 0 { break }
            guard count > 0, data.count + count <= maximumSize else {
                throw CocoaError(.fileReadTooLarge)
            }
            data.append(contentsOf: buffer.prefix(count))
        }
        return data
    }

    static func writePrivateFile(at url: URL, data: Data, permissions: mode_t) throws {
        let fd = Darwin.open(url.path, O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW, permissions)
        guard fd >= 0 else { throw POSIXError(.init(rawValue: errno) ?? .EIO) }
        defer { Darwin.close(fd) }
        guard fchmod(fd, permissions) == 0 else { throw POSIXError(.init(rawValue: errno) ?? .EIO) }
        var info = stat()
        guard fstat(fd, &info) == 0,
              info.st_uid == getuid(),
              info.st_mode & S_IFMT == S_IFREG,
              info.st_mode & 0o077 == 0 else {
            throw CocoaError(.fileWriteNoPermission)
        }
        try data.withUnsafeBytes { bytes in
            var offset = 0
            while offset < bytes.count {
                let count = Darwin.write(fd, bytes.baseAddress!.advanced(by: offset), bytes.count - offset)
                guard count > 0 else { throw POSIXError(.init(rawValue: errno) ?? .EIO) }
                offset += count
            }
        }
        guard fsync(fd) == 0 else { throw POSIXError(.init(rawValue: errno) ?? .EIO) }
    }

    static func ensurePrivateDirectory(_ url: URL) throws {
        let path = url.path
        if mkdir(path, 0o700) != 0 {
            guard errno == EEXIST else { throw POSIXError(.init(rawValue: errno) ?? .EIO) }
        } else if chmod(path, 0o700) != 0 {
            throw POSIXError(.init(rawValue: errno) ?? .EIO)
        }
        var info = stat()
        guard lstat(path, &info) == 0,
              hasPrivateDirectoryMetadata(owner: info.st_uid, mode: info.st_mode, expectedOwner: getuid()) else {
            throw CocoaError(.fileWriteNoPermission)
        }
    }

    static func hasPrivateDirectoryMetadata(
        owner: uid_t,
        mode: mode_t,
        expectedOwner: uid_t = getuid()
    ) -> Bool {
        owner == expectedOwner && mode & S_IFMT == S_IFDIR && mode & 0o077 == 0
    }

    private static func readToken(_ fd: Int32) throws -> String {
        var info = stat()
        guard fstat(fd, &info) == 0,
              info.st_uid == getuid(),
              info.st_mode & S_IFMT == S_IFREG,
              info.st_mode & 0o777 == 0o600,
              info.st_size == 64 else {
            throw CocoaError(.fileReadNoPermission)
        }
        var bytes = [UInt8](repeating: 0, count: 64)
        let count = bytes.withUnsafeMutableBytes { Darwin.read(fd, $0.baseAddress, $0.count) }
        guard count == bytes.count,
              let token = String(bytes: bytes, encoding: .utf8),
              token.allSatisfy(\.isHexDigit) else {
            throw CocoaError(.fileReadCorruptFile)
        }
        return token
    }
}

@MainActor
protocol SessionRuntimeRetrying {
    func retryInline(
        socket: URL,
        interactive: Bool,
        onFailure: @escaping @MainActor @Sendable (String) -> Void
    ) throws
    func retry(
        _ descriptor: SessionRuntimeDescriptor,
        onFailure: @escaping @MainActor @Sendable (String) -> Void
    ) throws
    func recreate(
        _ descriptor: SessionRuntimeDescriptor,
        socketOverride: URL?,
        request: SessionRuntimeRecreateRequest,
        onFailure: @escaping @MainActor @Sendable (String) -> Void
    ) throws
}

extension SessionRuntimeRetrying {
    func retryInline(
        socket: URL,
        interactive: Bool,
        onFailure: @escaping @MainActor @Sendable (String) -> Void
    ) throws {
        throw CocoaError(.featureUnsupported)
    }

    func recreate(
        _ descriptor: SessionRuntimeDescriptor,
        socketOverride: URL?,
        request: SessionRuntimeRecreateRequest,
        onFailure: @escaping @MainActor @Sendable (String) -> Void
    ) throws {
        _ = socketOverride
        _ = request
        try retry(descriptor, onFailure: onFailure)
    }
}

/// Owns one relay process per exact host/revision. Each surface gets a descriptor,
/// never a process-global SSH target. Remote PTYs outlive this coordinator.
@MainActor
final class SessionRuntimeConnections: SessionRuntimeRetrying {
    static let shared = SessionRuntimeConnections()
    private struct Relay {
        let process: Process
        let socket: URL
        let allowsInteractiveFirstAttempt: Bool
        let revision: String
    }
    private var relays: [String: Relay] = [:]
    private var pathMonitor: NWPathMonitor?
    private var lastPath: NWPath?
    private var wakeObserver: NSObjectProtocol?
    private var recoveryTask: Task<Void, Never>?

    private init() {
        guard !OMGApplicationEnvironment.isRunningTests else { return }
        wakeObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didWakeNotification, object: nil, queue: .main
        ) { [weak self] _ in
            Task { @MainActor in self?.scheduleNetworkRecovery() }
        }
        let monitor = NWPathMonitor()
        pathMonitor = monitor
        monitor.pathUpdateHandler = { [weak self] path in
            Task { @MainActor in
                guard let self, self.pathMonitor != nil else { return }
                let previous = self.lastPath
                self.lastPath = path
                if path.status != .satisfied {
                    self.recoveryTask?.cancel()
                } else if let previous, previous != path {
                    self.scheduleNetworkRecovery()
                }
            }
        }
        monitor.start(queue: DispatchQueue(label: "com.oh-my-ghostty.session-network"))
    }

    static func recoveryTargets(
        surfaces: [Ghostty.SurfaceView], foreground: Ghostty.SurfaceView?,
        directSocket: (SessionRuntimeDescriptor) -> URL?
    ) -> [(surface: Ghostty.SurfaceView, socket: URL)] {
        var seen = Set<URL>()
        let ordered = [foreground].compactMap { $0 } + surfaces.filter { $0 !== foreground }
        return ordered.compactMap { surface in
            let socket: URL?
            if let inline = surface.runtimeInlineSession {
                guard case .reconnecting(_, .some) = surface.inlineRuntimeConnectionState,
                      inline.isRunningInThisBoot else { return nil }
                socket = inline.socket
            } else {
                guard let descriptor = surface.runtimeDescriptor, !descriptor.isLocal,
                      case .reconnecting(_, .some) = surface.runtimeConnectionState else { return nil }
                socket = directSocket(descriptor)
            }
            guard let socket, seen.insert(socket).inserted else { return nil }
            return (surface, socket)
        }
    }

    private func scheduleNetworkRecovery() {
        guard pathMonitor != nil else { return }
        recoveryTask?.cancel()
        recoveryTask = Task { @MainActor [weak self] in
            do {
                var attempted = Set<URL>()
                for delay in [350, 2500] {
                    try await Task.sleep(for: .milliseconds(delay))
                    guard let self, self.lastPath?.status == .satisfied else { return }
                    let controllers = TerminalWorkspaceCoordinator.shared.liveControllers
                    let foreground = (NSApp.keyWindow?.windowController as? TerminalController)?.focusedSurface
                    let surfaces = controllers.flatMap { Array($0.surfaceTree) }
                    let lookup: (SessionRuntimeDescriptor) -> URL? = { self.relays[$0.identity]?.socket }
                    let targets = Self.recoveryTargets(surfaces: surfaces, foreground: foreground, directSocket: lookup)
                    for (surface, socket) in targets where !attempted.contains(socket) {
                        try Task.checkCancellation()
                        guard surface.window != nil, Self.recoveryTargets(
                            surfaces: [surface], foreground: nil, directSocket: lookup
                        ).first?.socket == socket else { continue }
                        attempted.insert(socket)
                        try? self.launchRetryRequest(socket: socket, interactive: false)
                        try await Task.sleep(for: .milliseconds(150))
                    }
                }
            } catch {}
        }
    }
    private var installationTasks: [String: Task<Void, Error>] = [:]

    nonisolated private static let activeRemoteRelaySockets = OSAllocatedUnfairLock(
        initialState: [String: (connection: GitSSHConnection, socket: URL)]()
    )
    nonisolated private static let activeRemoteRelayOwners = OSAllocatedUnfairLock(
        initialState: [String: ObjectIdentifier]()
    )
    nonisolated private static let activeInlineRelaySessions = OSAllocatedUnfairLock(
        initialState: [String: SessionRuntimeInlineSession]()
    )

    nonisolated static func syncInlineRelaySession(
        old: SessionRuntimeInlineSession?,
        new: SessionRuntimeInlineSession?
    ) {
        activeInlineRelaySessions.withLock { sessions in
            if let old, old.connectionID != new?.connectionID {
                sessions.removeValue(forKey: old.connectionID)
            }
            if let new, new.descriptor.connection != nil {
                sessions[new.connectionID] = new
            }
        }
    }

    nonisolated static func unregisterInlineRelaySession(_ session: SessionRuntimeInlineSession) {
        activeInlineRelaySessions.withLock { _ = $0.removeValue(forKey: session.connectionID) }
    }

    nonisolated static func setTestInlineRelaySession(
        _ session: SessionRuntimeInlineSession?,
        key: String = "test-inline"
    ) {
        activeInlineRelaySessions.withLock { sessions in
            if let session {
                sessions[key] = session
            } else {
                sessions.removeValue(forKey: key)
            }
        }
    }

    nonisolated private static func registerActiveRemoteRelaySocket(
        identity: String,
        connection: GitSSHConnection,
        socket: URL,
        process: Process
    ) {
        let owner = ObjectIdentifier(process)
        activeRemoteRelayOwners.withLock { $0[identity] = owner }
        activeRemoteRelaySockets.withLock { $0[identity] = (connection: connection, socket: socket) }
    }

    nonisolated private static func unregisterActiveRemoteRelaySocket(
        identity: String,
        socket: URL,
        process: Process
    ) {
        let owner = ObjectIdentifier(process)
        let shouldRemove = activeRemoteRelayOwners.withLock { owners -> Bool in
            guard owners[identity] == owner else { return false }
            owners.removeValue(forKey: identity)
            return true
        }
        guard shouldRemove else { return }
        activeRemoteRelaySockets.withLock { sockets in
            if sockets[identity]?.socket == socket {
                sockets.removeValue(forKey: identity)
            }
        }
    }

    nonisolated private static func clearActiveRemoteRelaySocket(identity: String) {
        activeRemoteRelayOwners.withLock { $0.removeValue(forKey: identity) }
        activeRemoteRelaySockets.withLock { $0.removeValue(forKey: identity) }
    }

    nonisolated static func setTestActiveRelaySocket(_ socket: URL?, for connection: GitSSHConnection) {
        let key = "test:\(connection.identity)"
        activeRemoteRelaySockets.withLock { sockets in
            if let socket {
                sockets[key] = (connection: connection, socket: socket)
            } else {
                sockets.removeValue(forKey: key)
            }
        }
    }

    nonisolated static func activeRelaySocket(for connection: GitSSHConnection) -> URL? {
        let entries = activeRemoteRelaySockets.withLock { Array($0.values) }
        for entry in entries where entry.connection == connection {
            if FileManager.default.fileExists(atPath: entry.socket.path) {
                return entry.socket
            }
        }
        for entry in entries where entry.connection.destination == connection.destination
            && entry.connection.options == connection.options
            && entry.connection.executablePath == connection.executablePath {
            if FileManager.default.fileExists(atPath: entry.socket.path) {
                return entry.socket
            }
        }
        let inlineSessions = activeInlineRelaySessions.withLock { sessions -> [SessionRuntimeInlineSession] in
            sessions = sessions.filter { $0.value.isRunningInThisBoot }
            return Array(sessions.values)
        }
        for session in inlineSessions where session.descriptor.connection == connection {
            if FileManager.default.fileExists(atPath: session.socket.path) {
                return session.socket
            }
        }
        for session in inlineSessions {
            guard let candidate = session.descriptor.connection,
                  candidate.destination == connection.destination,
                  candidate.options == connection.options,
                  candidate.executablePath == connection.executablePath else { continue }
            if FileManager.default.fileExists(atPath: session.socket.path) {
                return session.socket
            }
        }
        return nil
    }

    nonisolated static var resources: URL {
        Bundle.main.resourceURL!.appendingPathComponent("session-runtime", isDirectory: true)
    }

    static func cachedHelperURL(
        forRevision revision: String,
        applicationSupportRoot: URL? = nil
    ) throws -> URL {
        guard !revision.isEmpty, revision.count <= 128,
              revision.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || "._-".contains($0)) }) else {
            throw CocoaError(.fileReadCorruptFile)
        }
        let root = (applicationSupportRoot ?? OMGApplicationEnvironment.applicationSupportURL())
            .appendingPathComponent("session-runtime/versions", isDirectory: true)
        let version = root.appendingPathComponent(revision, isDirectory: true)
        guard FileManager.default.fileExists(atPath: version.appendingPathComponent("revision").path),
              FileManager.default.fileExists(atPath: version.appendingPathComponent("snapshot-revision").path) else {
            throw NSError(domain: "OMGSessionRuntime", code: 1, userInfo: [NSLocalizedDescriptionKey:
                "The helper for this session runtime version is unavailable."])
        }
        let helper = version.appendingPathComponent("omgd")
        guard FileManager.default.isExecutableFile(atPath: helper.path) else {
            throw NSError(domain: "OMGSessionRuntime", code: 2, userInfo: [NSLocalizedDescriptionKey:
                "The helper for this session runtime version is unavailable."])
        }
        return helper
    }

    static func descriptor(connection: GitSSHConnection, policy: SessionRuntimePolicy) throws -> SessionRuntimeDescriptor {
        let revision = try String(contentsOf: resources.appendingPathComponent("revision"), encoding: .utf8)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !revision.isEmpty else { throw CocoaError(.fileReadCorruptFile) }
        return .init(
            connection: connection,
            revision: revision,
            policy: policy,
            remoteHostModel: SessionRuntimeDescriptor.unifiedRemoteHostModel
        )
    }

    static func localDescriptor(workingDirectory: String? = nil, policy: SessionRuntimePolicy) throws -> SessionRuntimeDescriptor {
        let directory = SessionRuntimeDescriptor.validWorkingDirectory(workingDirectory)
        guard workingDirectory == nil || directory != nil else { throw CocoaError(.validationMissingMandatoryProperty) }
        let revision = try String(contentsOf: resources.appendingPathComponent("revision"), encoding: .utf8)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !revision.isEmpty else { throw CocoaError(.fileReadCorruptFile) }
        return .init(
            connection: nil,
            revision: revision,
            policy: policy,
            localWorkingDirectory: directory,
            initialWorkingDirectory: directory
        )
    }

    static func hasAutomaticLocalRuntimeResources(
        at resources: URL?,
        isRunningTests: Bool
    ) -> Bool {
        guard !isRunningTests, let resources else { return false }
        let runtime = resources.appendingPathComponent("session-runtime", isDirectory: true)
        let helper = runtime.appendingPathComponent("omgd")
        guard FileManager.default.isExecutableFile(atPath: helper.path),
              let revision = try? String(contentsOf: runtime.appendingPathComponent("revision"), encoding: .utf8)
                .trimmingCharacters(in: .whitespacesAndNewlines),
              !revision.isEmpty,
              let snapshot = try? String(contentsOf: runtime.appendingPathComponent("snapshot-revision"), encoding: .utf8),
              !snapshot.isEmpty else { return false }
        return true
    }

    static var supportsAutomaticLocalRuntime: Bool {
        hasAutomaticLocalRuntimeResources(
            at: Bundle.main.resourceURL,
            isRunningTests: OMGApplicationEnvironment.isRunningTests
        )
    }

    @discardableResult
    static func automaticallyConfigureLocalRuntime(
        _ config: inout Ghostty.SurfaceConfiguration,
        policy: SessionRuntimePolicy,
        enabled: Bool,
        resources: URL? = Bundle.main.resourceURL,
        isRunningTests: Bool = OMGApplicationEnvironment.isRunningTests
    ) -> Bool {
        guard enabled,
              hasAutomaticLocalRuntimeResources(at: resources, isRunningTests: isRunningTests),
              config.environmentVariables[SessionRuntimeDescriptor.environmentKey] == nil,
              config.environmentVariables["OMG_RUNTIME_SOCKET"] == nil else { return false }
        guard let resources,
              let revision = try? String(
                contentsOf: resources.appendingPathComponent("session-runtime/revision"),
                encoding: .utf8
              ).trimmingCharacters(in: .whitespacesAndNewlines),
              !revision.isEmpty else { return false }
        return (try? configureLocalRuntime(&config, policy: policy, revision: revision)) != nil
    }

    static func configureAutomaticLocalRuntime(
        _ config: inout Ghostty.SurfaceConfiguration,
        policy: SessionRuntimePolicy
    ) throws -> SessionRuntimeDescriptor {
        let runtimeResources = resources
        let revision = try String(
            contentsOf: runtimeResources.appendingPathComponent("revision"),
            encoding: .utf8
        ).trimmingCharacters(in: .whitespacesAndNewlines)
        return try configureLocalRuntime(&config, policy: policy, revision: revision)
    }

    static func configureLocalRuntime(
        _ config: inout Ghostty.SurfaceConfiguration,
        policy: SessionRuntimePolicy,
        revision: String
    ) throws -> SessionRuntimeDescriptor {
        guard !revision.isEmpty else { throw CocoaError(.fileReadCorruptFile) }
        let workingDirectory = SessionRuntimeDescriptor.validWorkingDirectory(config.workingDirectory)
        let descriptor = SessionRuntimeDescriptor(
            connection: nil,
            revision: revision,
            policy: policy,
            localWorkingDirectory: workingDirectory,
            initialWorkingDirectory: workingDirectory
        )
        try descriptor.configure(&config)
        return descriptor
    }

    nonisolated static func normalizedSupportPath(_ url: URL) -> String {
        var path = url.standardizedFileURL.path
        while path.count > 1 && path.hasSuffix("/") {
            path.removeLast()
        }
        return path
    }

    nonisolated static func localChannelStateDirectory(
        applicationSupportRoot: URL? = nil,
        homeDirectory: URL? = nil
    ) -> URL {
        let support = applicationSupportRoot ?? OMGApplicationEnvironment.applicationSupportURL()
        let home = (homeDirectory ?? FileManager.default.homeDirectoryForCurrentUser).standardizedFileURL
        let supportPath = normalizedSupportPath(support)
        let input = "omg-local-v2\0" + supportPath
        let hash = SHA256.hash(data: Data(input.utf8)).map { String(format: "%02x", $0) }.joined().prefix(20)
        return home.appendingPathComponent(".omg/run/\(hash)")
    }

    nonisolated static func localStateDirectory(
        for descriptor: SessionRuntimeDescriptor,
        applicationSupportRoot: URL? = nil,
        homeDirectory: URL? = nil
    ) -> URL {
        _ = descriptor
        return localChannelStateDirectory(
            applicationSupportRoot: applicationSupportRoot,
            homeDirectory: homeDirectory
        )
    }

    struct ValidatedReplacementAppBundle: Equatable, Sendable {
        let bundleURL: URL
        let bundleIdentifier: String
        let omgdURL: URL
    }

    nonisolated static func validatedOnDiskReplacementAppBundle(
        candidateBundleURL: URL = OMGApplicationEnvironment.initialBundleURL,
        expectedBundleIdentifier: String? = OMGApplicationEnvironment.initialBundleIdentifier
    ) -> ValidatedReplacementAppBundle? {
        let standardized = candidateBundleURL.standardizedFileURL
        let path = standardized.path
        guard standardized.pathExtension == "app",
              !path.contains("/org.sparkle-project.Sparkle/"),
              !path.contains("/.Trash/") else {
            return nil
        }
        let infoPlistURL = standardized.appendingPathComponent("Contents/Info.plist", isDirectory: false)
        guard let plist = NSDictionary(contentsOf: infoPlistURL),
              let bundleID = (plist["CFBundleIdentifier"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
              SessionRuntimeHostLauncher.isValidOMGHostBundleIdentifier(bundleID) else {
            return nil
        }
        if let expected = expectedBundleIdentifier?.trimmingCharacters(in: .whitespacesAndNewlines),
           !expected.isEmpty,
           bundleID != expected {
            return nil
        }
        let rawExe = (plist["CFBundleExecutable"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let exeName = (rawExe?.isEmpty == false) ? rawExe! : "omg"
        guard !exeName.contains("/"), !exeName.contains("\0") else {
            return nil
        }
        let mainExeURL = standardized
            .appendingPathComponent("Contents/MacOS", isDirectory: true)
            .appendingPathComponent(exeName, isDirectory: false)
        let omgdURL = standardized
            .appendingPathComponent("Contents/Resources/session-runtime/omgd", isDirectory: false)
        guard FileManager.default.isExecutableFile(atPath: mainExeURL.path),
              FileManager.default.isExecutableFile(atPath: omgdURL.path) else {
            return nil
        }
        return ValidatedReplacementAppBundle(
            bundleURL: standardized,
            bundleIdentifier: bundleID,
            omgdURL: omgdURL
        )
    }

    /// Proactively rotates an active local runtime broker onto the newly installed
    /// on-disk `.app` bundle after Sparkle silently swaps the bundle pre-quit.
    nonisolated static func rotateLocalHostAfterInPlaceBundleUpdate(
        candidateBundleURL: URL = OMGApplicationEnvironment.initialBundleURL,
        expectedBundleIdentifier: String? = OMGApplicationEnvironment.initialBundleIdentifier,
        applicationSupportRoot: URL? = nil,
        homeDirectory: URL? = nil
    ) {
        guard !OMGApplicationEnvironment.isRunningTests else { return }
        let supportRoot = applicationSupportRoot ?? OMGApplicationEnvironment.applicationSupportURL()
        let stateDirectory = localChannelStateDirectory(
            applicationSupportRoot: supportRoot,
            homeDirectory: homeDirectory
        )
        let socketURL = stateDirectory.appendingPathComponent("host.sock", isDirectory: false)
        var st = stat()
        guard Darwin.lstat(socketURL.path, &st) == 0,
              (st.st_mode & S_IFMT) == S_IFSOCK else {
            return
        }
        guard let replacement = validatedOnDiskReplacementAppBundle(
            candidateBundleURL: candidateBundleURL,
            expectedBundleIdentifier: expectedBundleIdentifier
        ) else {
            return
        }
        Task.detached(priority: .utility) {
            let process = Process()
            process.executableURL = replacement.omgdURL
            process.arguments = ["ensure-host", "--local", stateDirectory.path]
            process.standardInput = FileHandle.nullDevice
            process.standardOutput = FileHandle.nullDevice
            process.standardError = FileHandle.nullDevice
            var environment = ProcessInfo.processInfo.environment
            environment[SessionRuntimeHostLauncher.hostBundlePathEnvironmentKey] = replacement.bundleURL.path
            environment[SessionRuntimeHostLauncher.hostBundleIDEnvironmentKey] = replacement.bundleIdentifier
            environment["OMG_APP_SUPPORT"] = supportRoot.path
            process.environment = environment
            try? process.run()
            process.waitUntilExit()
        }
    }

    nonisolated static func legacyLocalStateDirectory(
        supportRoot: URL,
        revision: String,
        homeDirectory: URL = FileManager.default.homeDirectoryForCurrentUser
    ) -> URL {
        let supportPath = normalizedSupportPath(supportRoot)
        let home = homeDirectory.standardizedFileURL
        let input = supportPath + "\0" + revision
        let hash = SHA256.hash(data: Data(input.utf8)).map { String(format: "%02x", $0) }.joined().prefix(20)
        return home.appendingPathComponent(".omg/run/\(hash)")
    }

    nonisolated static func supportsUnifiedRemoteHost(versionDirectory: URL) -> Bool {
        let targets = ["linux-x86_64", "linux-aarch64", "macos-aarch64", "macos-x86_64"]
        return targets.contains { target in
            FileManager.default.fileExists(
                atPath: versionDirectory
                    .appendingPathComponent(target, isDirectory: true)
                    .appendingPathComponent("snapshot-revision")
                    .path
            )
        }
    }

    nonisolated static func restoreNormalization(
        _ descriptor: SessionRuntimeDescriptor,
        applicationSupportRoot: URL? = nil,
        resources: URL? = Bundle.main.resourceURL
    ) -> SessionRuntimeRestoreNormalization {
        guard let resources,
              let currentRevision = try? String(
                contentsOf: resources.appendingPathComponent("session-runtime/revision"),
                encoding: .utf8
              ).trimmingCharacters(in: .whitespacesAndNewlines),
              !currentRevision.isEmpty else {
            return .init(descriptor: descriptor, handoffSourceDescriptor: nil)
        }
        var updated = descriptor
        if descriptor.isLocal {
            updated.revision = currentRevision
            return .init(descriptor: updated, handoffSourceDescriptor: nil)
        }
        if descriptor.revision == currentRevision {
            return .init(descriptor: descriptor, handoffSourceDescriptor: nil)
        }
        let rev = descriptor.revision
        let validRevision = !rev.isEmpty && rev.count <= 128 &&
            rev.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || "._-".contains($0)) }
        guard validRevision else {
            updated.revision = currentRevision
            updated.remoteHostModel = SessionRuntimeDescriptor.unifiedRemoteHostModel
            return .init(descriptor: updated, handoffSourceDescriptor: nil)
        }
        let supportRoot = applicationSupportRoot ?? OMGApplicationEnvironment.applicationSupportURL()
        let versionDir = supportRoot
            .appendingPathComponent("session-runtime/versions", isDirectory: true)
            .appendingPathComponent(rev, isDirectory: true)
        let revisionFile = versionDir.appendingPathComponent("revision")
        let cachedSnapshotFile = versionDir.appendingPathComponent("snapshot-revision")
        let currentSnapshotFile = resources.appendingPathComponent("session-runtime/snapshot-revision")
        guard FileManager.default.fileExists(atPath: revisionFile.path),
              let cachedSnapshot = try? String(contentsOf: cachedSnapshotFile, encoding: .utf8),
              let currentSnapshot = try? String(contentsOf: currentSnapshotFile, encoding: .utf8) else {
            updated.revision = currentRevision
            updated.remoteHostModel = SessionRuntimeDescriptor.unifiedRemoteHostModel
            return .init(descriptor: updated, handoffSourceDescriptor: descriptor)
        }
        let canonicalCached = canonicalSnapshotRevision(cachedSnapshot)
        let canonicalCurrent = canonicalSnapshotRevision(currentSnapshot)
        guard !canonicalCached.isEmpty, canonicalCached == canonicalCurrent else {
            updated.revision = currentRevision
            updated.remoteHostModel = SessionRuntimeDescriptor.unifiedRemoteHostModel
            return .init(descriptor: updated, handoffSourceDescriptor: descriptor)
        }
        if descriptor.usesUnifiedRemoteHost || supportsUnifiedRemoteHost(versionDirectory: versionDir) {
            updated.revision = currentRevision
            updated.remoteHostModel = SessionRuntimeDescriptor.unifiedRemoteHostModel
            return .init(descriptor: updated, handoffSourceDescriptor: nil)
        }
        // Legacy monolithic per-revision remote host (e.g. v0.22.1): keep pinned to its
        // original revision so fast_connect reattaches the live remote PTY directly.
        return .init(descriptor: descriptor, handoffSourceDescriptor: nil)
    }

    nonisolated static func normalizedForRestore(
        _ descriptor: SessionRuntimeDescriptor,
        applicationSupportRoot: URL? = nil,
        resources: URL? = Bundle.main.resourceURL
    ) -> SessionRuntimeDescriptor {
        restoreNormalization(
            descriptor,
            applicationSupportRoot: applicationSupportRoot,
            resources: resources
        ).descriptor
    }

    nonisolated static func shouldCreateUnrecordedLocalSessionOnRestore(
        for descriptor: SessionRuntimeDescriptor,
        pane: UUID?,
        applicationSupportRoot: URL? = nil,
        homeDirectory: URL? = nil,
        isRunningTests: Bool = OMGApplicationEnvironment.isRunningTests
    ) -> Bool {
        guard !isRunningTests, descriptor.isLocal, let pane else { return false }
        let stateDirectory = localStateDirectory(
            for: descriptor,
            applicationSupportRoot: applicationSupportRoot,
            homeDirectory: homeDirectory
        )
        let primarySessions = stateDirectory.appendingPathComponent("sessions", isDirectory: true)
        let runRoot = stateDirectory.deletingLastPathComponent()
        let siblingSessions: [URL] = (try? FileManager.default.contentsOfDirectory(
            at: runRoot,
            includingPropertiesForKeys: nil,
            options: [.skipsHiddenFiles]
        ))?.map { $0.appendingPathComponent("sessions", isDirectory: true) } ?? []
        let existingSessionsDirs = ([primarySessions] + siblingSessions).filter {
            FileManager.default.fileExists(atPath: $0.path)
        }
        guard !existingSessionsDirs.isEmpty else { return false }
        let id = pane.uuidString.lowercased()
        let markers = ["\(id).json", "\(id).created", "\(id).closed"]
        for directory in existingSessionsDirs {
            for marker in markers where FileManager.default.fileExists(atPath: directory.appendingPathComponent(marker).path) {
                return false
            }
        }
        return true
    }

    private func artifactDirectory(revision: String, applicationSupportRoot: URL? = nil) throws -> URL {
        guard !revision.isEmpty, revision.count <= 128,
              revision.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || "._-".contains($0)) }) else {
            throw CocoaError(.fileReadCorruptFile)
        }
        let current = try String(contentsOf: Self.resources.appendingPathComponent("revision"), encoding: .utf8)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let root = (applicationSupportRoot ?? OMGApplicationEnvironment.applicationSupportURL())
            .appendingPathComponent("session-runtime/versions")
        let cached = root.appendingPathComponent(revision)
        if revision == current && !FileManager.default.fileExists(atPath: cached.path) {
            try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            let staging = root.appendingPathComponent(".copy-" + UUID().uuidString)
            try FileManager.default.copyItem(at: Self.resources, to: staging)
            do { try FileManager.default.moveItem(at: staging, to: cached) } catch {
                try? FileManager.default.removeItem(at: staging)
                throw error
            }
        }
        guard FileManager.default.fileExists(atPath: cached.appendingPathComponent("revision").path) else {
            throw NSError(domain: "OMGSessionRuntime", code: 1, userInfo: [NSLocalizedDescriptionKey:
                "The runtime version for this session is unavailable. Its remote process has not been restarted."])
        }
        let currentSnapshot = Self.canonicalSnapshotRevision(
            try String(contentsOf: Self.resources.appendingPathComponent("snapshot-revision"), encoding: .utf8)
        )
        let cachedSnapshot = Self.canonicalSnapshotRevision(
            try String(contentsOf: cached.appendingPathComponent("snapshot-revision"), encoding: .utf8)
        )
        guard currentSnapshot == cachedSnapshot else {
            throw NSError(domain: "OMGSessionRuntime", code: 2, userInfo: [NSLocalizedDescriptionKey:
                "This session uses an incompatible terminal snapshot version. Its remote process is preserved; reopen it with the matching app version."])
        }
        return cached
    }

    nonisolated static func canonicalSnapshotRevision(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        switch trimmed {
        case "c9147626cf9b9ba9a27e",
             "30858d155b39136be649",
             "78942cc9c20bfea0a90b",
             "9c4d662347abb5857b04",
             "28eb8860dee53f323499",
             "fa3d1581b35d56a5313b",
             "34029d65b7accbcca31c",
             "bea238dc09e4f1e07d09":
            return "59c5cc7b4d1fe408faf5"
        default:
            return trimmed
        }
    }

    func cachedHelper(
        for descriptor: SessionRuntimeDescriptor,
        applicationSupportRoot: URL? = nil
    ) throws -> URL {
        _ = try artifactDirectory(revision: descriptor.revision, applicationSupportRoot: applicationSupportRoot)
        return try Self.cachedHelperURL(
            forRevision: descriptor.revision,
            applicationSupportRoot: applicationSupportRoot
        )
    }

    func connectionConfiguration(
        _ descriptor: SessionRuntimeDescriptor,
        interactive: Bool,
        ttyAuthentication: Bool = false
    ) throws -> Data {
        let artifacts = try artifactDirectory(revision: descriptor.revision)
        struct Configuration: Encodable {
            let transport: String
            let executable: String
            let arguments: [String]
            let cwd: String
            let localShell: String
            let bundle: String
            let policy: SessionRuntimePolicy
            let revision: String
            let hooks: String?
            let localStateDirectory: String?
            let ttyAuthentication: Bool

            enum CodingKeys: String, CodingKey {
                case transport, executable, arguments, cwd, bundle, policy, revision, hooks
                case localShell = "local_shell"
                case localStateDirectory = "local_state_directory"
                case ttyAuthentication = "tty_authentication"
            }
        }
        let connection = descriptor.connection
        let registered = connection.flatMap { SSHHostRegistry.shared.host(SSHHostRegistry.shared.targetID(for: $0)) }
        let installsHooks = registered?.autoInstallHooks ?? false
        let localStateDirectory = Self.localStateDirectory(for: descriptor).path
        let config = Configuration(transport: descriptor.isLocal ? "local" : "ssh",
            executable: connection?.executablePath ?? "/usr/bin/ssh",
            arguments: connection?.arguments.map {
                $0 == "BatchMode=yes" || $0 == "BatchMode=no" ? "BatchMode=\(interactive ? "no" : "yes")" : $0
            } ?? [],
            cwd: descriptor.launchWorkingDirectory,
            localShell: Self.localLoginShell,
            bundle: artifacts.path, policy: descriptor.policy, revision: descriptor.revision,
            hooks: connection == nil || !installsHooks ? nil : try AgentHookInstaller.remoteInstallerScript(agents: [.codex, .claude, .pi]),
            localStateDirectory: connection == nil ? localStateDirectory : nil, ttyAuthentication: ttyAuthentication)
        return try JSONEncoder().encode(config)
    }

    /// Control-only SSH connection JSON for querying or closing a single session
    /// on a previous incompatible revision. Does not require cached local artifacts.
    nonisolated static func handoffConnectionConfiguration(
        _ descriptor: SessionRuntimeDescriptor,
        interactive: Bool
    ) throws -> Data {
        guard let connection = descriptor.connection else {
            throw CocoaError(.validationMissingMandatoryProperty)
        }
        let rev = descriptor.revision
        guard !rev.isEmpty, rev.count <= 128,
              rev.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || "._-".contains($0)) }) else {
            throw CocoaError(.fileReadCorruptFile)
        }
        struct Configuration: Encodable {
            let autoInstall: Bool
            let transport: String
            let executable: String
            let arguments: [String]
            let cwd: String
            let bundle: String
            let policy: SessionRuntimePolicy
            let revision: String

            enum CodingKeys: String, CodingKey {
                case transport, executable, arguments, cwd, bundle, policy, revision
                case autoInstall = "auto_install"
            }
        }
        let config = Configuration(
            autoInstall: false,
            transport: "ssh",
            executable: connection.executablePath,
            arguments: connection.arguments.map {
                $0 == "BatchMode=yes" || $0 == "BatchMode=no" ? "BatchMode=\(interactive ? "no" : "yes")" : $0
            },
            cwd: descriptor.launchWorkingDirectory,
            bundle: "",
            policy: descriptor.policy,
            revision: rev
        )
        return try JSONEncoder().encode(config)
    }

    static func shouldUseRuntime(
        for connection: GitSSHConnection,
        registry: SSHHostRegistry = .shared
    ) -> Bool {
        if let host = registry.host(registry.targetID(for: connection)) {
            return host.autoInstallRuntime ?? true
        }
        return registry.automaticallyRegister
    }

    func writeConnectionConfiguration(_ descriptor: SessionRuntimeDescriptor, to url: URL,
                                      interactive: Bool, ttyAuthentication: Bool = false) throws {
        try SessionRuntimeBridgeStorage.writePrivateFile(at: url,
            data: connectionConfiguration(descriptor, interactive: interactive, ttyAuthentication: ttyAuthentication), permissions: 0o600)
        // Old inline viewers validate the connection JSON with deny_unknown_fields.
        // Keep local deployment preferences in a sibling file read by the new relay.
        let autoInstall: Bool
        if let connection = descriptor.connection {
            if OMGApplicationEnvironment.isRunningTests {
                let host = SSHHostRegistry.shared.host(SSHHostRegistry.shared.targetID(for: connection))
                autoInstall = host?.autoInstallRuntime ?? true
            } else {
                autoInstall = Self.shouldUseRuntime(for: connection)
            }
        } else {
            autoInstall = true
        }
        let options = ["auto_install": autoInstall]
        try SessionRuntimeBridgeStorage.writePrivateFile(at: url.appendingPathExtension("setup.json"),
            data: JSONEncoder().encode(options), permissions: 0o600)
    }

    func prepare(
        _ descriptor: SessionRuntimeDescriptor,
        interactive: Bool = true,
        runtimeRoot: URL? = nil
    ) throws -> URL {
        if let runtimeRoot { try SessionRuntimeBridgeStorage.ensurePrivateDirectory(runtimeRoot) }
        if let relay = relays[descriptor.identity], relay.process.isRunning {
            if relay.revision != descriptor.revision {
                _ = try artifactDirectory(revision: descriptor.revision)
            }
            if let remoteConnection = descriptor.connection {
                Self.registerActiveRemoteRelaySocket(
                    identity: descriptor.identity,
                    connection: remoteConnection,
                    socket: relay.socket,
                    process: relay.process
                )
            }
            return relay.socket
        }
        // Darwin sockaddr_un paths are capped near 104 bytes; the user's
        // /var/folders temporary path plus a host identity can exceed that.
        let root = runtimeRoot ?? URL(fileURLWithPath: "/tmp", isDirectory: true)
            .appendingPathComponent("omg-runtime-\(getuid())-\(ProcessInfo.processInfo.processIdentifier)")
        try SessionRuntimeBridgeStorage.ensurePrivateDirectory(root)
        let artifacts = try artifactDirectory(revision: descriptor.revision)
        let key = String(descriptor.identity.prefix(16))
        let socket = root.appendingPathComponent(key + ".sock")
        let configURL = root.appendingPathComponent(key + ".json")
        try writeConnectionConfiguration(descriptor, to: configURL, interactive: interactive)
        Self.clearActiveRemoteRelaySocket(identity: descriptor.identity)
        try? FileManager.default.removeItem(at: socket)
        let process = Process()
        // Use the current transport optimizations for compatible cached runtimes;
        // the connection JSON still pins deployment to the original revision.
        process.executableURL = Self.resources.appendingPathComponent("omgd")
        process.arguments = ["connect", socket.path, configURL.path]
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = FileHandle.nullDevice
        // Finder launches have no reliable inherited stderr. Keep helper
        // diagnostics in this connection's private directory instead.
        let logURL = root.appendingPathComponent(key + ".log")
        if !FileManager.default.fileExists(atPath: logURL.path) {
            FileManager.default.createFile(atPath: logURL.path, contents: nil, attributes: [.posixPermissions: 0o600])
        }
        let diagnostics = try FileHandle(forWritingTo: logURL)
        try diagnostics.seekToEnd()
        defer { try? diagnostics.close() }
        process.standardError = diagnostics
        var environment = SessionRuntimeHostLauncher.applyingHostBundleEnvironment(ProcessInfo.processInfo.environment)
        environment["OMG_APP_SUPPORT"] = OMGApplicationEnvironment.applicationSupportURL().path
        environment["SSH_ASKPASS"] = artifacts.appendingPathComponent("askpass").path
        environment["SSH_ASKPASS_REQUIRE"] = interactive ? "force" : "never"
        environment["DISPLAY"] = environment["DISPLAY"] ?? "omg:0"
        process.environment = environment
        let identity = descriptor.identity
        let remoteConnection = descriptor.connection
        process.terminationHandler = { [weak self] terminatedProcess in
            if remoteConnection != nil {
                Self.unregisterActiveRemoteRelaySocket(
                    identity: identity,
                    socket: socket,
                    process: terminatedProcess
                )
            }
            Task { @MainActor [weak self] in
                guard let self else { return }
                if self.relays[identity]?.process === terminatedProcess {
                    self.relays.removeValue(forKey: identity)
                }
            }
        }
        try process.run()
        for _ in 0..<50 {
            if FileManager.default.fileExists(atPath: socket.path) || !process.isRunning {
                break
            }
            usleep(10_000)
        }
        if process.isRunning {
            relays[identity] = .init(
                process: process,
                socket: socket,
                allowsInteractiveFirstAttempt: interactive,
                revision: descriptor.revision
            )
            if let remoteConnection {
                Self.registerActiveRemoteRelaySocket(
                    identity: identity,
                    connection: remoteConnection,
                    socket: socket,
                    process: process
                )
                if !process.isRunning {
                    Self.unregisterActiveRemoteRelaySocket(
                        identity: identity,
                        socket: socket,
                        process: process
                    )
                }
            }
        }
        SessionRuntimeCatalog.shared.remember(descriptor)
        return socket
    }

    func prepareBatch(_ descriptor: SessionRuntimeDescriptor) throws -> URL {
        try prepare(descriptor, interactive: false)
    }

    func prepareInteractiveSession(_ descriptor: SessionRuntimeDescriptor) throws -> URL {
        guard let relay = relays[descriptor.identity], relay.process.isRunning,
              relay.revision == descriptor.revision else {
            return try prepare(descriptor, interactive: true)
        }
        if let remoteConnection = descriptor.connection {
            Self.registerActiveRemoteRelaySocket(
                identity: descriptor.identity,
                connection: remoteConnection,
                socket: relay.socket,
                process: relay.process
            )
        }
        if !relay.allowsInteractiveFirstAttempt, descriptor.connection != nil {
            try launchRetryRequest(socket: relay.socket, interactive: true)
        }
        return relay.socket
    }

    func retryInline(
        socket: URL,
        interactive: Bool,
        onFailure: @escaping @MainActor @Sendable (String) -> Void
    ) throws {
        try launchRetryRequest(socket: socket, interactive: interactive, onFailure: onFailure)
    }

    func retry(_ descriptor: SessionRuntimeDescriptor, onFailure: @escaping @MainActor @Sendable (String) -> Void) throws {
        let socket = try prepare(descriptor, interactive: false)
        try launchRetryRequest(socket: socket, interactive: true, onFailure: onFailure)
    }

    func recreate(
        _ descriptor: SessionRuntimeDescriptor,
        socketOverride: URL?,
        request: SessionRuntimeRecreateRequest,
        onFailure: @escaping @MainActor @Sendable (String) -> Void
    ) throws {
        let payload = try JSONEncoder().encode(request)
        let socket: URL
        if let socketOverride {
            socket = socketOverride
        } else {
            socket = try prepare(descriptor, interactive: false)
        }
        Task.detached(priority: .userInitiated) {
            do {
                try Self.sendRecreateControlFrame(socket: socket, payload: payload)
            } catch {
                await MainActor.run {
                    onFailure("The runtime relay did not accept the session recreate request.")
                }
            }
        }
    }

    nonisolated static func sendRecreateControlFrame(socket: URL, payload: Data) throws {
        guard payload.count <= 65_536 else { throw POSIXError(.EMSGSIZE) }
        var fd: Int32 = -1
        for attempt in 0..<40 {
            if let connected = OMGControlSocket.connect(path: socket.path) {
                fd = connected
                break
            }
            if attempt < 39 {
                usleep(50_000)
            }
        }
        guard fd >= 0 else {
            throw POSIXError(.ENOTCONN)
        }
        defer { Darwin.close(fd) }
        guard OMGControlSocket.peerIsCurrentUser(fd) else {
            throw CocoaError(.fileWriteNoPermission)
        }
        var rcvTimeout = timeval(tv_sec: 5, tv_usec: 0)
        var sndTimeout = timeval(tv_sec: 2, tv_usec: 0)
        _ = setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &rcvTimeout, socklen_t(MemoryLayout<timeval>.size))
        _ = setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &sndTimeout, socklen_t(MemoryLayout<timeval>.size))

        var frameBytes = Data(capacity: 13 + payload.count)
        frameBytes.append(UInt8(ascii: "y"))
        var seqBE = UInt64(0).bigEndian
        withUnsafeBytes(of: &seqBE) { frameBytes.append(contentsOf: $0) }
        var lenBE = UInt32(payload.count).bigEndian
        withUnsafeBytes(of: &lenBE) { frameBytes.append(contentsOf: $0) }
        frameBytes.append(payload)

        try frameBytes.withUnsafeBytes { raw in
            var offset = 0
            while offset < raw.count {
                let written = Darwin.send(fd, raw.baseAddress!.advanced(by: offset), raw.count - offset, 0)
                guard written > 0 else { throw POSIXError(.init(rawValue: errno) ?? .EIO) }
                offset += written
            }
        }

        func readExact(_ count: Int) throws -> Data {
            if count == 0 { return Data() }
            guard count <= 1_048_576 else { throw CocoaError(.fileReadTooLarge) }
            var buffer = [UInt8](repeating: 0, count: count)
            var offset = 0
            while offset < count {
                let received = buffer.withUnsafeMutableBytes { ptr in
                    Darwin.recv(fd, ptr.baseAddress!.advanced(by: offset), count - offset, 0)
                }
                guard received > 0 else { throw POSIXError(.init(rawValue: errno) ?? .ECONNRESET) }
                offset += received
            }
            return Data(buffer)
        }

        while true {
            let header = try readExact(13)
            let kind = header[0]
            let bodyLen = header.subdata(in: 9..<13).withUnsafeBytes {
                Int(UInt32(bigEndian: $0.loadUnaligned(as: UInt32.self)))
            }
            let body = try readExact(bodyLen)
            if kind == UInt8(ascii: "T") { continue }
            guard kind == UInt8(ascii: "y"), body == Data("accepted".utf8) else {
                throw CocoaError(.coderInvalidValue)
            }
            return
        }
    }

    /// Dispatches a best-effort one-shot `ACKNOWLEDGE` (`'C'`) control frame to an
    /// inline SSH relay socket on a detached utility task without blocking the caller.
    nonisolated static func acknowledgeInlineActivity(socket: URL, pane: UUID) {
        Task.detached(priority: .utility) {
            _ = sendAcknowledgeControlFrame(socket: socket, pane: pane)
        }
    }

    /// Sends a bounded one-shot `ACKNOWLEDGE` (`'C'`) control frame for `pane` to an
    /// inline SSH relay socket. Returns `true` when the relay reports `"forwarded"`,
    /// and `false` for `"noop"`, legacy relays, or socket errors.
    @discardableResult
    nonisolated static func sendAcknowledgeControlFrame(socket: URL, pane: UUID) -> Bool {
        guard let fd = OMGControlSocket.connect(path: socket.path) else {
            return false
        }
        defer { Darwin.close(fd) }
        guard OMGControlSocket.peerIsCurrentUser(fd) else {
            return false
        }
        var timeout = timeval(tv_sec: 0, tv_usec: 500_000)
        _ = setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
        _ = setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))

        let payload = Data(pane.uuidString.lowercased().utf8)
        var frameBytes = Data(capacity: 13 + payload.count)
        frameBytes.append(UInt8(ascii: "C"))
        var seqBE = UInt64(0).bigEndian
        withUnsafeBytes(of: &seqBE) { frameBytes.append(contentsOf: $0) }
        var lenBE = UInt32(payload.count).bigEndian
        withUnsafeBytes(of: &lenBE) { frameBytes.append(contentsOf: $0) }
        frameBytes.append(payload)

        let sent = frameBytes.withUnsafeBytes { raw -> Bool in
            guard let base = raw.baseAddress else { return false }
            var offset = 0
            while offset < raw.count {
                let written = Darwin.send(fd, base.advanced(by: offset), raw.count - offset, 0)
                guard written > 0 else { return false }
                offset += written
            }
            return true
        }
        guard sent else { return false }

        func readExact(_ count: Int) -> Data? {
            if count == 0 { return Data() }
            guard count <= 65_536 else { return nil }
            var buffer = [UInt8](repeating: 0, count: count)
            var offset = 0
            while offset < count {
                let received = buffer.withUnsafeMutableBytes { ptr -> Int in
                    guard let base = ptr.baseAddress else { return -1 }
                    return Darwin.recv(fd, base.advanced(by: offset), count - offset, 0)
                }
                guard received > 0 else { return nil }
                offset += received
            }
            return Data(buffer)
        }

        // Allow up to 8 initial `'T'` status frames before the control reply.
        for _ in 0..<9 {
            guard let header = readExact(13) else { return false }
            let kind = header[0]
            let bodyLen = header.subdata(in: 9..<13).withUnsafeBytes {
                Int(UInt32(bigEndian: $0.loadUnaligned(as: UInt32.self)))
            }
            guard let body = readExact(bodyLen) else { return false }
            if kind == UInt8(ascii: "T") { continue }
            return kind == UInt8(ascii: "C") && body == Data("forwarded".utf8)
        }
        return false
    }

    private func launchRetryRequest(
        socket: URL,
        interactive: Bool,
        onFailure: (@MainActor @Sendable (String) -> Void)? = nil
    ) throws {
        let process = Process()
        process.executableURL = Self.resources.appendingPathComponent("omgd")
        process.arguments = SessionRuntimeRetryCommand.arguments(socket: socket, interactive: interactive)
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        process.terminationHandler = { process in
            guard process.terminationStatus != 0, let onFailure else { return }
            Task { @MainActor in onFailure("The runtime relay did not accept the retry request.") }
        }
        try process.run()
    }

    func shutdown() {
        recoveryTask?.cancel()
        pathMonitor?.cancel()
        pathMonitor = nil
        if let wakeObserver { NSWorkspace.shared.notificationCenter.removeObserver(wakeObserver) }
        wakeObserver = nil
        installationTasks.values.forEach { $0.cancel() }
        installationTasks.removeAll()
        SessionRuntimeCloseQueue.shared.stop()
        // A relay leads its own process group; its SSH tunnel child shares it.
        // Signalling only the relay leaves that ssh in the app coalition, so
        // LaunchServices reports the quit app as running in the background.
        let activeIdentities = Array(relays.keys)
        for relay in relays.values where relay.process.isRunning {
            let pid = relay.process.processIdentifier
            if getpgid(pid) == pid { kill(-pid, SIGTERM) } else { relay.process.terminate() }
        }
        relays.removeAll()
        for identity in activeIdentities {
            Self.clearActiveRemoteRelaySocket(identity: identity)
        }
        Self.activeInlineRelaySessions.withLock { $0.removeAll() }
        GitSSHControlSocket.closeAll()
        Self.terminateDirectSSHChildren()
    }

    /// Inspector/Agent-history probes run ssh directly from the GUI. They are
    /// transient and must not outlive the app. Detached session hosts are
    /// launchd children, not ours, and are unaffected.
    static func terminateDirectSSHChildren(parent: pid_t = getpid()) {
        var children = [pid_t](repeating: 0, count: 256)
        let bytes = proc_listchildpids(parent, &children, Int32(children.count * MemoryLayout<pid_t>.size))
        guard bytes > 0 else { return }
        var path = [CChar](repeating: 0, count: Int(MAXPATHLEN))
        for pid in children where pid > 0 {
            guard proc_pidpath(pid, &path, UInt32(path.count)) > 0,
                  String(cString: path) == "/usr/bin/ssh" else { continue }
            if getpgid(pid) == pid { kill(-pid, SIGTERM) } else { kill(pid, SIGTERM) }
        }
    }

    private static var localLoginShell: String {
        if let environmentShell = ProcessInfo.processInfo.environment["SHELL"],
           environmentShell.hasPrefix("/"),
           FileManager.default.isExecutableFile(atPath: environmentShell) {
            return environmentShell
        }
        if let account = getpwuid(getuid()), let shell = account.pointee.pw_shell,
           let path = String(validatingUTF8: shell),
           path.hasPrefix("/"),
           FileManager.default.isExecutableFile(atPath: path) {
            return path
        }
        return "/bin/sh"
    }

    func open(connection: GitSSHConnection, policy: SessionRuntimePolicy) throws {
        let descriptor = try Self.descriptor(connection: connection, policy: policy)
        try open(descriptor)
    }

    func installRuntime(connection: GitSSHConnection, policy: SessionRuntimePolicy) async throws {
        let descriptor = try Self.descriptor(connection: connection, policy: policy)
        if let existing = installationTasks[descriptor.identity] { return try await existing.value }
        let operation = Task { @MainActor in
            try await self.performRuntimeInstallation(descriptor)
        }
        installationTasks[descriptor.identity] = operation
        defer { installationTasks[descriptor.identity] = nil }
        try await operation.value
    }

    func cancelRuntimeInstallation(connection: GitSSHConnection) {
        guard let descriptor = try? Self.descriptor(connection: connection, policy: .init()) else { return }
        installationTasks[descriptor.identity]?.cancel()
    }

    private func performRuntimeInstallation(_ descriptor: SessionRuntimeDescriptor) async throws {
        guard let connection = descriptor.connection else { throw CocoaError(.validationMissingMandatoryProperty) }
        try Task.checkCancellation()
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("omg-runtime-setup-" + UUID().uuidString)
        try SessionRuntimeBridgeStorage.ensurePrivateDirectory(root)
        defer { try? FileManager.default.removeItem(at: root) }
        let configuration = root.appendingPathComponent("connection.json")
        try writeConnectionConfiguration(descriptor, to: configuration, interactive: true)
        var environment = ProcessInfo.processInfo.environment
        environment["SSH_ASKPASS"] = Self.resources.appendingPathComponent("askpass").path
        environment["SSH_ASKPASS_REQUIRE"] = "force"
        environment["DISPLAY"] = environment["DISPLAY"] ?? "omg:0"
        let result = try await GitProcessRunner().run(
            executablePath: Self.resources.appendingPathComponent("omgd").path,
            arguments: ["install-runtime", configuration.path], workingDirectory: connection.localWorkingDirectory,
            environment: environment, maxOutputBytes: 65_536, timeout: 180)
        guard result.isSuccess else {
            throw GitExecutionError.processFailed(exitCode: result.exitCode, stderr: result.stderrString)
        }
    }

    func openLocal(workingDirectory: String, policy: SessionRuntimePolicy) throws {
        try open(Self.localDescriptor(workingDirectory: workingDirectory, policy: policy))
    }

    private func open(_ descriptor: SessionRuntimeDescriptor) throws {
        var config = Ghostty.SurfaceConfiguration()
        try descriptor.configure(&config)
        config.workingDirectory = descriptor.launchWorkingDirectory
        guard let delegate = NSApp.delegate as? AppDelegate else { throw CocoaError(.featureUnsupported) }
        if let parent = TerminalController.preferredParent?.window {
            guard TerminalController.newTab(delegate.ghostty, from: parent, withBaseConfig: config) != nil else {
                throw CocoaError(.featureUnsupported)
            }
        } else {
            _ = TerminalController.newWindow(delegate.ghostty, withBaseConfig: config)
        }
    }
}
