import Foundation

/// Runs vendor CLIs on demand for subscription quota reads.
///
/// Every read goes through the vendor's own command-line entry point (`codex
/// app-server` or `agy`), never reading stored OAuth tokens and never calling
/// vendor HTTP endpoints directly.
enum AgentQuotaCLI {
    struct Failure: LocalizedError {
        let message: String
        var errorDescription: String? { message }
    }

    private static let environmentLock = NSLock()
    private static var cachedEnvironment: [String: String]?

    static func environment() -> [String: String] {
        environmentLock.lock()
        defer { environmentLock.unlock() }
        if let cachedEnvironment { return cachedEnvironment }
        let resolved = resolveLoginEnvironment()
        cachedEnvironment = resolved
        return resolved
    }

    static func invalidateEnvironmentCache() {
        environmentLock.lock()
        cachedEnvironment = nil
        environmentLock.unlock()
    }

    private static func resolveLoginEnvironment() -> [String: String] {
        var environment = ProcessInfo.processInfo.environment
        let shell = environment["SHELL"] ?? "/bin/zsh"
        let start = "__OMG_QUOTA_PATH_START__"
        let end = "__OMG_QUOTA_PATH_END__"
        if FileManager.default.isExecutableFile(atPath: shell),
           let output = try? run(
               executable: shell,
               arguments: ["-lic", "printf '\(start)%s\(end)' \"$PATH\""],
               environment: environment,
               timeout: 3
           ),
           let text = String(data: output, encoding: .utf8),
           let startRange = text.range(of: start),
           let endRange = text.range(of: end, range: startRange.upperBound..<text.endIndex) {
            let path = String(text[startRange.upperBound..<endRange.lowerBound])
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if !path.isEmpty {
                environment["PATH"] = path
                return environment
            }
        }
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        let extra = [
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "\(home)/.local/bin",
            "\(home)/.bun/bin",
            "\(home)/.cargo/bin",
        ]
        let existing = environment["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin"
        environment["PATH"] = (extra + [existing]).joined(separator: ":")
        return environment
    }

    static func findExecutable(named binary: String, inPATH path: String) -> String? {
        if binary.hasPrefix("/") {
            return FileManager.default.isExecutableFile(atPath: binary) ? binary : nil
        }
        let manager = FileManager.default
        for rawDirectory in path.split(separator: ":") where !rawDirectory.isEmpty {
            let candidate = URL(fileURLWithPath: String(rawDirectory))
                .appendingPathComponent(binary).path
            var isDirectory: ObjCBool = false
            if manager.fileExists(atPath: candidate, isDirectory: &isDirectory),
               !isDirectory.boolValue,
               manager.isExecutableFile(atPath: candidate) {
                return candidate
            }
        }
        return nil
    }

    static func executable(named binary: String) -> String? {
        findExecutable(named: binary, inPATH: environment()["PATH"] ?? "/usr/bin:/bin")
    }

    /// Runs a command to completion and returns stdout. A timeout terminates the
    /// child so a wedged vendor CLI cannot pin a read forever.
    @discardableResult
    static func run(
        executable: String,
        arguments: [String],
        environment: [String: String],
        timeout: TimeInterval,
        standardInput: FileHandle? = nil
    ) throws -> Data {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: executable)
        process.arguments = arguments
        process.environment = environment
        let stdout = Pipe()
        process.standardOutput = stdout
        process.standardError = Pipe()
        process.standardInput = standardInput ?? FileHandle.nullDevice

        let exited = DispatchSemaphore(value: 0)
        process.terminationHandler = { _ in exited.signal() }
        try process.run()

        // Drain stdout concurrently so large output never deadlocks on a full pipe buffer.
        let outputBox = OutputBox()
        let drained = DispatchSemaphore(value: 0)
        DispatchQueue.global(qos: .utility).async {
            outputBox.data = stdout.fileHandleForReading.readDataToEndOfFile()
            drained.signal()
        }

        if exited.wait(timeout: .now() + timeout) == .timedOut {
            terminate(process)
            _ = drained.wait(timeout: .now() + 1)
            throw Failure(message: "\(URL(fileURLWithPath: executable).lastPathComponent) timed out")
        }
        _ = drained.wait(timeout: .now() + 2)
        if process.terminationStatus != 0 {
            throw Failure(message: "\(URL(fileURLWithPath: executable).lastPathComponent) exited with \(process.terminationStatus)")
        }
        return outputBox.data
    }

    static func terminate(_ process: Process) {
        guard process.isRunning else { return }
        process.terminate()
        let deadline = Date().addingTimeInterval(0.5)
        while process.isRunning && Date() < deadline {
            Thread.sleep(forTimeInterval: 0.05)
        }
        if process.isRunning {
            kill(process.processIdentifier, SIGKILL)
        }
    }

    private final class OutputBox: @unchecked Sendable {
        var data = Data()
    }
}

/// One-shot JSON-RPC client for `codex app-server`.
///
/// Unlike a persistent background daemon, this starts `codex app-server` only
/// for the active query and shuts it down immediately afterwards so no idle
/// child process stays running.
final class AgentQuotaCodexSession: @unchecked Sendable {
    private let executablePath: String
    private let environment: [String: String]
    private var process: Process?
    private var input: FileHandle?
    private var output: FileHandle?
    private var buffer = Data()
    private var nextID = 1

    init(executablePath: String, environment: [String: String]) {
        self.executablePath = executablePath
        self.environment = environment
    }

    deinit {
        shutdown()
    }

    func start(timeout: TimeInterval = 12) throws {
        shutdown()

        let process = Process()
        process.executableURL = URL(fileURLWithPath: executablePath)
        process.arguments = ["app-server"]
        process.environment = environment
        let stdin = Pipe()
        let stdout = Pipe()
        process.standardInput = stdin
        process.standardOutput = stdout
        process.standardError = Pipe()
        try process.run()

        self.process = process
        input = stdin.fileHandleForWriting
        output = stdout.fileHandleForReading
        buffer = Data()
        nextID = 1

        _ = try call(method: "initialize", params: [
            "clientInfo": ["name": "omg", "title": "Oh My Ghostty", "version": "1"],
        ], timeout: timeout)
    }

    func call(
        method: String,
        params: [String: Any] = [:],
        timeout: TimeInterval = 12
    ) throws -> Any {
        guard let input else {
            throw AgentQuotaCLI.Failure(message: "codex app-server is not running")
        }
        let id = nextID
        nextID += 1
        let request: [String: Any] = ["jsonrpc": "2.0", "id": id, "method": method, "params": params]
        input.write(try JSONSerialization.data(withJSONObject: request))
        input.write(Data([0x0A]))

        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            guard let object = try readMessage(deadline: deadline) else { break }
            guard let responseID = object["id"] as? Int, responseID == id else { continue }
            if let error = object["error"] as? [String: Any] {
                let message = error["message"] as? String ?? "codex app-server returned an error"
                throw AgentQuotaCLI.Failure(message: message)
            }
            return object["result"] ?? [:]
        }
        throw AgentQuotaCLI.Failure(message: "codex app-server did not answer \(method)")
    }

    func shutdown() {
        if let process, process.isRunning {
            try? input?.close()
            AgentQuotaCLI.terminate(process)
        }
        try? input?.close()
        try? output?.close()
        process = nil
        input = nil
        output = nil
        buffer = Data()
    }

    private func readMessage(deadline: Date) throws -> [String: Any]? {
        while Date() < deadline {
            if let newline = buffer.firstIndex(of: 0x0A) {
                let line = buffer[buffer.startIndex..<newline]
                buffer = Data(buffer[buffer.index(after: newline)...])
                let trimmed = Data(line.drop { $0 == 0x20 || $0 == 0x09 || $0 == 0x0D })
                guard !trimmed.isEmpty else { continue }
                return try? JSONSerialization.jsonObject(with: trimmed) as? [String: Any]
            }
            guard let output else { return nil }
            guard let chunk = Self.readChunk(from: output, deadline: deadline) else { return nil }
            if chunk.isEmpty { return nil }
            buffer.append(chunk)
        }
        return nil
    }

    private static func readChunk(from handle: FileHandle, deadline: Date) -> Data? {
        let semaphore = DispatchSemaphore(value: 0)
        let box = ChunkBox()
        let thread = Thread {
            box.data = handle.availableData
            semaphore.signal()
        }
        thread.stackSize = 256 * 1024
        thread.start()
        let wait = deadline.timeIntervalSinceNow
        guard wait > 0, semaphore.wait(timeout: .now() + wait) == .success else {
            return nil
        }
        return box.data
    }

    private final class ChunkBox: @unchecked Sendable {
        var data = Data()
    }
}
