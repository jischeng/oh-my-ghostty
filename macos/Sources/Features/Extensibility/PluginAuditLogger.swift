import Darwin
import Foundation

/// Structured audit record for third-party plugin write operations
/// (`docs/omg-extensibility-design.md` Section 13.2).
///
/// Intentionally omits any raw content/body/text fields so sensitive terminal
/// input or payloads can never be written to the audit log.
struct PluginAuditEntry: Codable, Equatable, Sendable {
    let timestamp: String
    let plugin: String
    let method: String
    let target: String
    let bytes: Int

    enum CodingKeys: String, CodingKey {
        case timestamp = "ts"
        case plugin
        case method
        case target
        case bytes
    }
}

/// Append-only, size-rotating audit log for third-party plugin write operations
/// at `<AppSupport>/<channel>/extensions/audit.log` (`0600` permissions, 2 MiB rotation).
final class PluginAuditLogger: @unchecked Sendable {
    static let shared = PluginAuditLogger()

    /// Default rotation threshold: 2 MiB.
    static let defaultMaxFileBytes: UInt64 = 2 * 1_024 * 1_024
    static let defaultMaxRotatedFiles = 3

    let logURL: URL
    let maxFileBytes: UInt64
    let maxRotatedFiles: Int

    private let lock = NSLock()
    private let fileManager: FileManager
    private let nowProvider: @Sendable () -> Date

    init(
        logURL: URL? = nil,
        channel: String = OMGApplicationEnvironment.channel(),
        applicationSupportBase: URL? = nil,
        maxFileBytes: UInt64 = defaultMaxFileBytes,
        maxRotatedFiles: Int = defaultMaxRotatedFiles,
        fileManager: FileManager = .default,
        nowProvider: @escaping @Sendable () -> Date = Date.init
    ) {
        self.logURL = logURL ?? Self.defaultLogURL(
            channel: channel,
            applicationSupportBase: applicationSupportBase
        )
        self.maxFileBytes = max(128, maxFileBytes)
        self.maxRotatedFiles = max(1, maxRotatedFiles)
        self.fileManager = fileManager
        self.nowProvider = nowProvider
    }

    static func defaultLogURL(
        channel: String = OMGApplicationEnvironment.channel(),
        applicationSupportBase: URL? = nil
    ) -> URL {
        LuaRuntimePaths.applicationSupportURL(
            channel: channel,
            applicationSupportBase: applicationSupportBase
        )
        .appendingPathComponent("extensions", isDirectory: true)
        .appendingPathComponent("audit.log", isDirectory: false)
    }

    /// Appends a single audit entry for a third-party plugin write operation.
    /// Records only timestamp, `plugin:<id>`, method, target identifier, and payload byte length.
    @discardableResult
    func log(
        pluginID: String,
        method: String,
        target: String?,
        payloadBytes: Int
    ) -> PluginAuditEntry {
        let entry = PluginAuditEntry(
            timestamp: Self.formatISO8601(nowProvider()),
            plugin: pluginID.hasPrefix("plugin:") ? pluginID : "plugin:\(pluginID)",
            method: Self.sanitizeToken(method, fallback: "unknown"),
            target: Self.sanitizeToken(target, fallback: "-"),
            bytes: max(0, payloadBytes)
        )

        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        guard var lineData = try? encoder.encode(entry) else {
            return entry
        }
        lineData.append(0x0A)

        lock.lock()
        defer { lock.unlock() }
        appendLocked(lineData)
        return entry
    }

    /// Returns the URL of rotated archive `index` (1-based, e.g. `audit.log.1`).
    func rotatedLogURL(index: Int) -> URL {
        logURL.deletingLastPathComponent()
            .appendingPathComponent("\(logURL.lastPathComponent).\(index)", isDirectory: false)
    }

    // MARK: - Internal

    private func appendLocked(_ data: Data) {
        let parent = logURL.deletingLastPathComponent()
        try? fileManager.createDirectory(
            at: parent,
            withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700]
        )

        if let existingSize = currentFileSizeLocked(),
           existingSize > 0,
           existingSize + UInt64(data.count) > maxFileBytes {
            rotateLocked()
        }

        let path = logURL.path
        let fd = Darwin.open(path, O_CREAT | O_WRONLY | O_APPEND | O_CLOEXEC, S_IRUSR | S_IWUSR)
        guard fd >= 0 else { return }
        defer { Darwin.close(fd) }

        // Enforce 0600 even if the file pre-existed with looser permissions.
        _ = Darwin.fchmod(fd, S_IRUSR | S_IWUSR)

        data.withUnsafeBytes { rawBuffer in
            guard let base = rawBuffer.baseAddress else { return }
            var remaining = rawBuffer.count
            var offset = 0
            while remaining > 0 {
                let written = Darwin.write(fd, base.advanced(by: offset), remaining)
                if written < 0 {
                    if errno == EINTR { continue }
                    break
                }
                offset += written
                remaining -= written
            }
        }
    }

    private func currentFileSizeLocked() -> UInt64? {
        var st = stat()
        guard Darwin.stat(logURL.path, &st) == 0 else { return nil }
        return UInt64(max(0, st.st_size))
    }

    private func rotateLocked() {
        let oldest = rotatedLogURL(index: maxRotatedFiles)
        if fileManager.fileExists(atPath: oldest.path) {
            try? fileManager.removeItem(at: oldest)
        }
        if maxRotatedFiles > 1 {
            for idx in stride(from: maxRotatedFiles - 1, through: 1, by: -1) {
                let src = rotatedLogURL(index: idx)
                let dst = rotatedLogURL(index: idx + 1)
                if fileManager.fileExists(atPath: src.path) {
                    try? fileManager.moveItem(at: src, to: dst)
                    _ = Darwin.chmod(dst.path, S_IRUSR | S_IWUSR)
                }
            }
        }
        if fileManager.fileExists(atPath: logURL.path) {
            let first = rotatedLogURL(index: 1)
            if fileManager.fileExists(atPath: first.path) {
                try? fileManager.removeItem(at: first)
            }
            try? fileManager.moveItem(at: logURL, to: first)
            _ = Darwin.chmod(first.path, S_IRUSR | S_IWUSR)
        }
    }

    private static func formatISO8601(_ date: Date) -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter.string(from: date)
    }

    private static func sanitizeToken(_ raw: String?, fallback: String) -> String {
        guard let raw else { return fallback }
        let cleaned = raw
            .replacingOccurrences(of: "\r", with: " ")
            .replacingOccurrences(of: "\n", with: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty else { return fallback }
        if cleaned.count > 128 {
            return String(cleaned.prefix(128))
        }
        return cleaned
    }
}
