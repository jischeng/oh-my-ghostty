import Foundation

/// Wire contract of OMG's local control plane, shared by the app's listener
/// and the standalone `omg` CLI: JSON-RPC 2.0 over a Unix stream socket, one
/// JSON object per line (NDJSON).
enum OMGControlProtocol {
    static let version = "2.0"
    static let protocolVersion = 1
    static let protocolVersionV2 = 2
    static let supportedV2ProtocolRange = 2...2
    /// A frame is one request, response, or notification line, excluding its newline.
    static let maximumFrameBytes = 1 << 20
    /// Maximum text payload returned by `pane.read` / `pane.wait` so the
    /// JSON-escaped envelope always fits inside `maximumFrameBytes`.
    static let maximumReadBytes = 768 * 1_024

    enum Method: String, Codable, CaseIterable, Sendable {
        case ping
        case doctor

        case clientHello = "client.hello"
        case clientReady = "client.ready"
        case clientBye = "client.bye"

        case apiList = "api.list"
        case apiDescribe = "api.describe"

        case eventsSubscribe = "events.subscribe"
        case eventsUnsubscribe = "events.unsubscribe"
        case eventsSnapshot = "events.snapshot"

        case workspaceList = "workspace.list"
        case workspaceSwitch = "workspace.switch"
        case workspaceNew = "workspace.new"

        case windowList = "window.list"
        case windowNew = "window.new"
        case windowFocus = "window.focus"
        case windowClose = "window.close"

        case tabList = "tab.list"
        case tabNew = "tab.new"
        case tabFocus = "tab.focus"
        case tabClose = "tab.close"

        case paneList = "pane.list"
        case paneSplit = "pane.split"
        case paneFocus = "pane.focus"
        case paneClose = "pane.close"
        case paneZoom = "pane.zoom"
        case paneSend = "pane.send"
        case paneRead = "pane.read"
        case paneWait = "pane.wait"
        case paneEvents = "pane.events"

        case run

        case quickTerminalToggle = "quick_terminal.toggle"
        case quickTerminalShow = "quick_terminal.show"
        case quickTerminalHide = "quick_terminal.hide"

        case editorOpen = "editor.open"
        case viewerOpen = "viewer.open"

        // Phase 1 Extensibility methods
        case actionRegister = "action.register"
        case actionUnregister = "action.unregister"
        case actionList = "action.list"
        case actionInvoke = "action.invoke"

        case uiPick = "ui.pick"
        case uiInput = "ui.input"
        case uiNotify = "ui.notify"

        case configReload = "config.reload"
        case configStatus = "config.status"
        case settingsGet = "settings.get"

        // Phase 2 Keymap & Modes methods
        case keymapApply = "keymap.apply"
        case keymapList = "keymap.list"
        case keymapCheck = "keymap.check"
        case modeEnter = "mode.enter"
        case modeExit = "mode.exit"

        // Phase 3 Extension Slots & QuickInput methods
        case slotInspectorRegister = "slot.inspector.register"
        case slotInspectorUnregister = "slot.inspector.unregister"
        case slotInspectorUpdate = "slot.inspector.update"
        case slotTabDecorate = "slot.tab.decorate"
        case slotTabClear = "slot.tab.clear"
        case slotTabMenu = "slot.tab.menu"
        case slotStatusSet = "slot.status.set"
        case slotStatusClear = "slot.status.clear"
        case quickInputInsert = "quick_input.insert"

        // Phase 4 Floating Layers & omgd Sessions methods
        case layerOpen = "layer.open"
        case layerClose = "layer.close"
        case layerUpdate = "layer.update"
        case layerRaise = "layer.raise"
        case layerLower = "layer.lower"
        case layerFocus = "layer.focus"
        case layerList = "layer.list"

        case sessionList = "session.list"
        case sessionAttach = "session.attach"
        case sessionTerminate = "session.terminate"

        // Phase 5 Unified Blocks & Remaining Section 5.3 Topology methods
        case blockList = "block.list"
        case blockDescribe = "block.describe"
        case blockCall = "block.call"
        case blockMove = "block.move"
        case blockFloat = "block.float"
        case blockDock = "block.dock"

        case tabMove = "tab.move"
        case paneMove = "pane.move"
        case paneSwap = "pane.swap"
        case paneResize = "pane.resize"
    }
}

/// Resolves the standalone `omg` CLI binary inside the app bundle
/// (`Contents/Resources/bin/omg`), falling back to `Bundle.main.executablePath`
/// when running outside a packaged bundle (e.g., unit tests).
enum OMGControlCLIExecutable {
    static func path(bundle: Bundle = .main, fileManager: FileManager = .default) -> String? {
        if let resourceURL = bundle.resourceURL {
            let bundledCLI = resourceURL
                .appendingPathComponent("bin", isDirectory: true)
                .appendingPathComponent("omg")
                .path
            if fileManager.isExecutableFile(atPath: bundledCLI) {
                return bundledCLI
            }
        }
        return bundle.executablePath
    }
}

/// Where a channel's control socket lives. Release and each Dev channel
/// listen separately, so a pane always reaches the app that owns it.
enum OMGControlSocketPath {
    /// Darwin's `sockaddr_un.sun_path` holds 104 bytes including the NUL.
    static let maximumPathBytes = 103

    static let knownChannels = ["release", "debug", "debug-workspace", "debug-pty"]

    static func normalizedChannel(_ channel: String?) -> String {
        guard let channel, knownChannels.contains(channel) else { return "release" }
        return channel
    }

    /// Mirrors `OMGApplicationEnvironment.applicationSupportURL`, keyed by the
    /// channel a pane reports in `OH_MY_GHOSTTY_CHANNEL`.
    static func supportDirectoryName(channel: String) -> String {
        switch normalizedChannel(channel) {
        case "debug": "OMG Dev"
        case "debug-workspace": "OMG Dev Workspace"
        case "debug-pty": "OMG Dev PTY"
        default: "OMG"
        }
    }

    /// `<Application Support>/<OMG channel>/control/v1.sock`. A home directory
    /// long enough to overflow `sun_path` uses a per-user directory directly
    /// under sticky `/tmp` instead; both ends derive the same answer from the
    /// same inputs.
    static func path(
        channel: String = OMGApplicationEnvironment.channel(),
        applicationSupportBase: URL? = nil,
        uid: uid_t = getuid()
    ) -> String {
        let channel = normalizedChannel(channel)
        let base = applicationSupportBase ?? FileManager.default.urls(
            for: .applicationSupportDirectory,
            in: .userDomainMask
        )[0]
        let primary = base
            .appendingPathComponent(supportDirectoryName(channel: channel), isDirectory: true)
            .appendingPathComponent("control", isDirectory: true)
            .appendingPathComponent("v1.sock")
            .path
        if primary.utf8.count <= maximumPathBytes { return primary }
        return "/tmp/omg-control-\(uid)-\(channel)/v1.sock"
    }
}

/// A JSON-RPC request ID: clients may send a number or a string.
enum OMGControlID: Codable, Equatable, Hashable, Sendable {
    case number(Int)
    case string(String)

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if let number = try? container.decode(Int.self) {
            self = .number(number)
        } else {
            self = .string(try container.decode(String.self))
        }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .number(let value): try container.encode(value)
        case .string(let value): try container.encode(value)
        }
    }
}

/// Arbitrary JSON value for JSON-RPC params, results, notifications, and error data.
enum OMGControlJSON: Codable, Equatable, Sendable {
    case null
    case bool(Bool)
    case int(Int)
    case double(Double)
    case string(String)
    case array([OMGControlJSON])
    case object([String: OMGControlJSON])

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let bool = try? container.decode(Bool.self) {
            self = .bool(bool)
        } else if let int = try? container.decode(Int.self) {
            self = .int(int)
        } else if let double = try? container.decode(Double.self) {
            self = .double(double)
        } else if let string = try? container.decode(String.self) {
            self = .string(string)
        } else if let array = try? container.decode([OMGControlJSON].self) {
            self = .array(array)
        } else if let object = try? container.decode([String: OMGControlJSON].self) {
            self = .object(object)
        } else {
            throw DecodingError.dataCorruptedError(in: container, debugDescription: "Unsupported JSON value")
        }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .null: try container.encodeNil()
        case .bool(let value): try container.encode(value)
        case .int(let value): try container.encode(value)
        case .double(let value): try container.encode(value)
        case .string(let value): try container.encode(value)
        case .array(let value): try container.encode(value)
        case .object(let value): try container.encode(value)
        }
    }

    static func from<T: Encodable>(_ value: T) throws -> OMGControlJSON {
        let data = try JSONEncoder().encode(value)
        return try JSONDecoder().decode(OMGControlJSON.self, from: data)
    }

    func decode<T: Decodable>(_ type: T.Type) throws -> T {
        let data = try JSONEncoder().encode(self)
        return try JSONDecoder().decode(type, from: data)
    }

    subscript(key: String) -> OMGControlJSON? {
        guard case .object(let dict) = self else { return nil }
        return dict[key]
    }
}

struct OMGControlError: Codable, Equatable, Sendable, Error {
    let code: Int
    let message: String
    let data: OMGControlJSON?

    init(code: Int, message: String, data: OMGControlJSON? = nil) {
        self.code = code
        self.message = message
        self.data = data
    }

    static func parseError(_ message: String = "Invalid JSON") -> Self { .init(code: -32_700, message: message) }
    static func invalidRequest(_ message: String) -> Self { .init(code: -32_600, message: message) }
    static func methodNotFound(_ method: String) -> Self {
        .init(code: -32_601, message: "Unknown method `\(method)`")
    }
    static func invalidParams(_ message: String) -> Self { .init(code: -32_602, message: message) }
    static func internalError(_ message: String = "Internal error") -> Self { .init(code: -32_603, message: message) }
    /// The request was valid but OMG could not carry it out.
    static func failed(_ message: String, data: OMGControlJSON? = nil) -> Self {
        .init(code: -32_000, message: message, data: data)
    }
    static func notFound(_ message: String) -> Self { .init(code: -32_001, message: message) }
    /// Rejected because secure input (`blocksProgrammaticInput`) or `readonly` is active.
    static func blocked(_ message: String) -> Self { .init(code: -32_002, message: message) }
    /// Wait timed out (CLI maps to exit code 124).
    static func timeout(_ message: String, data: OMGControlJSON? = nil) -> Self {
        .init(code: -32_003, message: message, data: data)
    }
    /// Target pane was manually closed before the waited event occurred.
    static func paneClosed(_ message: String = "Pane closed") -> Self { .init(code: -32_004, message: message) }
    /// No terminal window or host is available.
    static func unavailable(_ message: String) -> Self { .init(code: -32_005, message: message) }
    /// Required capability was not granted to this connection.
    static func capabilityDenied(_ message: String = "Capability not granted", data: OMGControlJSON? = nil) -> Self {
        .init(code: -32_010, message: message, data: data)
    }
    /// Protocol version mismatch or handshake not completed / authentication rejected.
    static func protocolMismatch(_ message: String = "Incompatible protocol version") -> Self {
        .init(code: -32_011, message: message)
    }
    /// Pending request was cancelled via `$/cancel`.
    static func cancelled(_ message: String = "Request cancelled") -> Self {
        .init(code: -32_012, message: message)
    }
    /// Resource is busy (e.g. UI prompt queue full).
    static func busy(_ message: String = "Resource busy") -> Self {
        .init(code: -32_013, message: message)
    }
    /// Generation is stale or conflicts with current state.
    static func generationConflict(_ message: String = "Generation stale or conflict") -> Self {
        .init(code: -32_014, message: message)
    }
    /// Rate or quota limit exceeded.
    static func rateLimitExceeded(_ message: String = "Rate or quota limit exceeded") -> Self {
        .init(code: -32_015, message: message)
    }
    /// Operation is unsupported in the current context.
    static func unsupported(_ message: String = "Unsupported in current context") -> Self {
        .init(code: -32_016, message: message)
    }
}

struct OMGControlRequest: Codable, Equatable, Sendable {
    var jsonrpc = OMGControlProtocol.version
    var id: OMGControlID
    var method: String
    var params: OMGControlJSON?

    var typedMethod: OMGControlProtocol.Method? {
        OMGControlProtocol.Method(rawValue: method)
    }

    func decodeParams<T: Decodable>(_ type: T.Type) throws -> T {
        let payload = params ?? .object([:])
        do {
            return try payload.decode(type)
        } catch {
            throw OMGControlError.invalidParams("Invalid params for `\(method)`: \(error.localizedDescription)")
        }
    }

    func frame() throws -> Data {
        try OMGControlFrame.encode(self)
    }
}

struct OMGControlResponse: Codable, Equatable, Sendable, Error {
    var jsonrpc = OMGControlProtocol.version
    /// nil only when the request's own ID could not be read.
    var id: OMGControlID?
    var result: OMGControlJSON?
    var error: OMGControlError?

    static func success(_ id: OMGControlID, _ result: OMGControlJSON) -> Self {
        .init(id: id, result: result, error: nil)
    }

    static func success<T: Encodable>(_ id: OMGControlID, _ value: T) -> Self {
        do {
            return .init(id: id, result: try OMGControlJSON.from(value), error: nil)
        } catch {
            return .failure(id, .internalError("Failed to encode response: \(error.localizedDescription)"))
        }
    }

    static func failure(_ id: OMGControlID?, _ error: OMGControlError) -> Self {
        .init(id: id, result: nil, error: error)
    }

    func frame() -> Data {
        (try? OMGControlFrame.encode(self)) ?? Data(
            #"{"jsonrpc":"2.0","id":null,"error":{"code":-32603,"message":"Internal error"}}"#.utf8
        )
    }
}

/// Server-push JSON-RPC 2.0 notification (no `id` field), e.g. `pane.event`.
struct OMGControlNotification: Codable, Equatable, Sendable {
    var jsonrpc = OMGControlProtocol.version
    var method: String
    var params: OMGControlJSON

    static func paneEvent(_ payload: OMGControlPaneEventPayload) -> Self? {
        guard let params = try? OMGControlJSON.from(payload) else { return nil }
        return .init(method: "pane.event", params: params)
    }

    func frame() throws -> Data {
        try OMGControlFrame.encode(self)
    }
}

/// Any valid incoming JSON-RPC 2.0 frame on a bidirectional control connection.
enum OMGControlIncomingFrame: Equatable, Sendable {
    case request(OMGControlRequest)
    case notification(OMGControlNotification)
    case response(OMGControlResponse)
}

enum OMGControlFrame {
    struct TooLarge: Error {}

    /// One compact JSON line. JSONEncoder escapes control characters, so the
    /// encoding never contains a raw newline.
    static func encode<Value: Encodable>(_ value: Value) throws -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        let data = try encoder.encode(value)
        guard data.count <= OMGControlProtocol.maximumFrameBytes else { throw TooLarge() }
        return data
    }

    /// Decodes a bidirectional JSON-RPC 2.0 frame into a request (`method` + `id`),
    /// notification (`method` without `id`), or response (`result`/`error` + `id`).
    static func decode(_ frame: Data) -> Result<OMGControlIncomingFrame, OMGControlResponse> {
        struct Envelope: Decodable {
            let jsonrpc: String?
            let id: OMGControlID?
            let method: String?
            let params: OMGControlJSON?
            let result: OMGControlJSON?
            let error: OMGControlError?
        }
        guard let envelope = try? JSONDecoder().decode(Envelope.self, from: frame) else {
            return .failure(.failure(nil, .parseError()))
        }
        guard envelope.jsonrpc == OMGControlProtocol.version else {
            return .failure(.failure(envelope.id, .invalidRequest("Expected JSON-RPC 2.0")))
        }

        if let method = envelope.method {
            if let params = envelope.params {
                switch params {
                case .object, .null:
                    break
                default:
                    return .failure(.failure(envelope.id, .invalidParams("`params` must be a JSON object")))
                }
            }
            if let id = envelope.id {
                return .success(.request(OMGControlRequest(
                    id: id,
                    method: method,
                    params: envelope.params == .null ? nil : envelope.params
                )))
            }
            let normalizedParams: OMGControlJSON = switch envelope.params {
            case .object(let dict): .object(dict)
            default: .object([:])
            }
            return .success(.notification(OMGControlNotification(
                method: method,
                params: normalizedParams
            )))
        }

        if envelope.result != nil || envelope.error != nil {
            guard let id = envelope.id else {
                return .failure(.failure(nil, .invalidRequest("A response needs an id")))
            }
            if envelope.result != nil && envelope.error != nil {
                return .failure(.failure(id, .invalidRequest("A response cannot contain both result and error")))
            }
            return .success(.response(OMGControlResponse(
                id: id,
                result: envelope.result,
                error: envelope.error
            )))
        }

        return .failure(.failure(envelope.id, .invalidRequest("Frame must contain method, result, or error")))
    }

    /// Decodes a request frame envelope and validates the method name.
    static func decodeRequest(_ frame: Data) -> Result<OMGControlRequest, OMGControlResponse> {
        switch decode(frame) {
        case .failure(let response):
            return .failure(response)
        case .success(.request(let request)):
            guard request.typedMethod != nil else {
                return .failure(.failure(request.id, .methodNotFound(request.method)))
            }
            return .success(request)
        case .success(.notification):
            return .failure(.failure(nil, .invalidRequest("A request needs an id")))
        case .success(.response(let response)):
            return .failure(.failure(response.id, .invalidRequest("A request needs a method")))
        }
    }
}

/// Splits a byte stream into newline-terminated frames and refuses a frame
/// larger than the protocol limit instead of buffering it.
struct OMGControlLineFramer {
    private var buffer = Data()

    mutating func append(_ chunk: Data) throws -> [Data] {
        buffer.append(chunk)
        var frames: [Data] = []
        while let newline = buffer.firstIndex(of: 0x0A) {
            let line = buffer[buffer.startIndex..<newline]
            guard line.count <= OMGControlProtocol.maximumFrameBytes else { throw OMGControlFrame.TooLarge() }
            if !line.isEmpty { frames.append(Data(line)) }
            buffer = Data(buffer[buffer.index(after: newline)...])
        }
        guard buffer.count <= OMGControlProtocol.maximumFrameBytes else { throw OMGControlFrame.TooLarge() }
        return frames
    }
}

/// POSIX plumbing shared by the listener and test clients.
enum OMGControlSocket {
    static func address(path: String) -> sockaddr_un? {
        var address = sockaddr_un()
        let bytes = Array(path.utf8)
        guard !bytes.isEmpty, bytes.count <= OMGControlSocketPath.maximumPathBytes,
              !bytes.contains(0) else { return nil }
        address.sun_family = sa_family_t(AF_UNIX)
        address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
        withUnsafeMutableBytes(of: &address.sun_path) { buffer in
            buffer.copyBytes(from: bytes)
        }
        return address
    }

    /// A connected stream socket, or nil when nothing is listening at `path`.
    static func connect(path: String) -> Int32? {
        guard var address = address(path: path) else { return nil }
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { return nil }
        _ = fcntl(fd, F_SETFD, FD_CLOEXEC)
        var enabled: Int32 = 1
        _ = setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &enabled, socklen_t(MemoryLayout<Int32>.size))
        let status = withUnsafePointer(to: &address) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        guard status == 0 else {
            close(fd)
            return nil
        }
        return fd
    }

    /// Only this user's processes may talk to the control plane.
    static func peerIsCurrentUser(_ fd: Int32) -> Bool {
        var uid: uid_t = 0
        var gid: gid_t = 0
        return getpeereid(fd, &uid, &gid) == 0 && uid == getuid()
    }

    /// Reads the connected Unix-socket peer's PID via `LOCAL_PEERPID`.
    static func peerPID(_ fd: Int32) -> pid_t? {
        var pid: pid_t = 0
        var size = socklen_t(MemoryLayout<pid_t>.size)
        guard getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, &pid, &size) == 0, pid > 0 else {
            return nil
        }
        return pid
    }

    static func writeAll(_ fd: Int32, _ data: Data) -> Bool {
        data.withUnsafeBytes { bytes in
            var offset = 0
            while offset < bytes.count {
                let count = Darwin.write(fd, bytes.baseAddress!.advanced(by: offset), bytes.count - offset)
                if count < 0, errno == EINTR { continue }
                guard count > 0 else { return false }
                offset += count
            }
            return true
        }
    }
}

// MARK: - Shared DTOs

struct OMGControlWorkspaceInfo: Codable, Equatable, Sendable {
    var id: String
    var name: String
    var isActive: Bool
    var windowCount: Int
    var tabCount: Int

    enum CodingKeys: String, CodingKey {
        case id, name
        case isActive = "is_active"
        case windowCount = "window_count"
        case tabCount = "tab_count"
    }
}

struct OMGControlWindowInfo: Codable, Equatable, Sendable {
    var id: String
    var title: String
    var workspaceID: String?
    var workspaceName: String?
    var isFocused: Bool
    var isFullscreen: Bool
    var isParked: Bool
    var tabCount: Int
    var activeTabID: String?

    enum CodingKeys: String, CodingKey {
        case id, title
        case workspaceID = "workspace_id"
        case workspaceName = "workspace_name"
        case isFocused = "is_focused"
        case isFullscreen = "is_fullscreen"
        case isParked = "is_parked"
        case tabCount = "tab_count"
        case activeTabID = "active_tab_id"
    }
}

struct OMGControlTabInfo: Codable, Equatable, Sendable {
    var id: String
    var windowID: String?
    var workspaceID: String?
    var workspaceName: String?
    var title: String
    var index: Int
    var isSelected: Bool
    var isFocused: Bool
    var isParked: Bool
    var paneCount: Int
    var activePaneID: String?

    enum CodingKeys: String, CodingKey {
        case id, title, index
        case windowID = "window_id"
        case workspaceID = "workspace_id"
        case workspaceName = "workspace_name"
        case isSelected = "is_selected"
        case isFocused = "is_focused"
        case isParked = "is_parked"
        case paneCount = "pane_count"
        case activePaneID = "active_pane_id"
    }
}

struct OMGControlPaneInfo: Codable, Equatable, Sendable {
    var id: String
    var tabID: String
    var windowID: String?
    var workspaceID: String?
    var workspaceName: String?
    var title: String
    var cwd: String?
    var isFocused: Bool
    var isZoomed: Bool
    var isReadonly: Bool
    var isParked: Bool
    var processExited: Bool
    var blocksProgrammaticInput: Bool
    var cols: Int?
    var rows: Int?

    enum CodingKeys: String, CodingKey {
        case id, title, cwd, cols, rows
        case tabID = "tab_id"
        case windowID = "window_id"
        case workspaceID = "workspace_id"
        case workspaceName = "workspace_name"
        case isFocused = "is_focused"
        case isZoomed = "is_zoomed"
        case isReadonly = "is_readonly"
        case isParked = "is_parked"
        case processExited = "process_exited"
        case blocksProgrammaticInput = "blocks_programmatic_input"
    }
}

struct OMGControlPaneEventPayload: Codable, Equatable, Sendable {
    var event: String
    var paneID: String
    var tabID: String?
    var timestampMs: Int64
    var exitCode: Int?
    var signal: Int?
    var title: String?
    var cwd: String?

    enum CodingKeys: String, CodingKey {
        case event, signal, title, cwd
        case paneID = "pane_id"
        case tabID = "tab_id"
        case timestampMs = "timestamp_ms"
        case exitCode = "exit_code"
    }
}

// MARK: - Per-Method Params

struct OMGControlWorkspaceSwitchParams: Codable, Equatable, Sendable {
    var workspace: String
}

struct OMGControlWorkspaceNewParams: Codable, Equatable, Sendable {
    var name: String?
    var `switch`: Bool?
}

struct OMGControlWindowListParams: Codable, Equatable, Sendable {
    var workspace: String?
    var allWorkspaces: Bool?

    enum CodingKeys: String, CodingKey {
        case workspace
        case allWorkspaces = "all_workspaces"
    }
}

struct OMGControlWindowNewParams: Codable, Equatable, Sendable {
    var cwd: String?
    var title: String?
    var workspace: String?
    var command: [String]?
    var env: [String: String]?
    var focus: Bool?
}

struct OMGControlWindowTargetParams: Codable, Equatable, Sendable {
    var window: String?
    var callerPane: String?
    var callerTab: String?
    var force: Bool?

    enum CodingKeys: String, CodingKey {
        case window, force
        case callerPane = "caller_pane"
        case callerTab = "caller_tab"
    }
}

struct OMGControlTabListParams: Codable, Equatable, Sendable {
    var window: String?
    var workspace: String?
    var allWorkspaces: Bool?

    enum CodingKeys: String, CodingKey {
        case window, workspace
        case allWorkspaces = "all_workspaces"
    }
}

struct OMGControlTabNewParams: Codable, Equatable, Sendable {
    var window: String?
    var workspace: String?
    var cwd: String?
    var title: String?
    var command: [String]?
    var env: [String: String]?
    var focus: Bool?
    var callerPane: String?
    var callerTab: String?

    enum CodingKeys: String, CodingKey {
        case window, workspace, cwd, title, command, env, focus
        case callerPane = "caller_pane"
        case callerTab = "caller_tab"
    }
}

struct OMGControlTabTargetParams: Codable, Equatable, Sendable {
    var tab: String?
    var callerPane: String?
    var callerTab: String?
    var force: Bool?

    enum CodingKeys: String, CodingKey {
        case tab, force
        case callerPane = "caller_pane"
        case callerTab = "caller_tab"
    }
}

struct OMGControlPaneListParams: Codable, Equatable, Sendable {
    var tab: String?
    var window: String?
    var workspace: String?
    var allWorkspaces: Bool?

    enum CodingKeys: String, CodingKey {
        case tab, window, workspace
        case allWorkspaces = "all_workspaces"
    }
}

struct OMGControlPaneSplitParams: Codable, Equatable, Sendable {
    var pane: String?
    var callerPane: String?
    var callerTab: String?
    var direction: String?
    var ratio: Double?
    var focus: Bool?
    var cwd: String?
    var command: [String]?
    var env: [String: String]?
    var persist: Bool?

    enum CodingKeys: String, CodingKey {
        case pane, direction, ratio, focus, cwd, command, env, persist
        case callerPane = "caller_pane"
        case callerTab = "caller_tab"
    }
}

struct OMGControlPaneTargetParams: Codable, Equatable, Sendable {
    var pane: String?
    var callerPane: String?
    var callerTab: String?
    var force: Bool?

    enum CodingKeys: String, CodingKey {
        case pane, force
        case callerPane = "caller_pane"
        case callerTab = "caller_tab"
    }
}

struct OMGControlPaneZoomParams: Codable, Equatable, Sendable {
    var pane: String?
    var callerPane: String?
    var callerTab: String?
    var state: String?

    enum CodingKeys: String, CodingKey {
        case pane, state
        case callerPane = "caller_pane"
        case callerTab = "caller_tab"
    }
}

struct OMGControlPaneSendParams: Codable, Equatable, Sendable {
    var pane: String?
    var callerPane: String?
    var callerTab: String?
    var text: String?
    var keys: [String]?
    var enter: Bool?
    var bracketedPaste: Bool?

    enum CodingKeys: String, CodingKey {
        case pane, text, keys, enter
        case callerPane = "caller_pane"
        case callerTab = "caller_tab"
        case bracketedPaste = "bracketed_paste"
    }
}

struct OMGControlPaneReadParams: Codable, Equatable, Sendable {
    var pane: String?
    var callerPane: String?
    var callerTab: String?
    var scope: String?
    var lines: Int?
    var maxBytes: Int?

    enum CodingKeys: String, CodingKey {
        case pane, scope, lines
        case callerPane = "caller_pane"
        case callerTab = "caller_tab"
        case maxBytes = "max_bytes"
    }
}

struct OMGControlPaneWaitParams: Codable, Equatable, Sendable {
    var pane: String?
    var callerPane: String?
    var callerTab: String?
    var timeoutMs: Int?
    var until: String?
    var output: Bool?
    var lines: Int?
    var maxBytes: Int?

    enum CodingKeys: String, CodingKey {
        case pane, until, output, lines
        case callerPane = "caller_pane"
        case callerTab = "caller_tab"
        case timeoutMs = "timeout_ms"
        case maxBytes = "max_bytes"
    }
}

struct OMGControlPaneEventsParams: Codable, Equatable, Sendable {
    var pane: String?
    var events: [String]?
}

struct OMGControlRunParams: Codable, Equatable, Sendable {
    var command: [String]
    var placement: String?
    var pane: String?
    var callerPane: String?
    var callerTab: String?
    var window: String?
    var workspace: String?
    var cwd: String?
    var env: [String: String]?
    var ratio: Double?
    var focus: Bool?
    var wait: Bool?
    var output: Bool?
    var timeoutMs: Int?
    var keepOpen: Bool?
    var closeOnExit: Bool?
    var persist: Bool?

    enum CodingKeys: String, CodingKey {
        case command, placement, pane, window, workspace, cwd, env, ratio, focus, wait, output, persist
        case callerPane = "caller_pane"
        case callerTab = "caller_tab"
        case timeoutMs = "timeout_ms"
        case keepOpen = "keep_open"
        case closeOnExit = "close_on_exit"
    }
}

/// Parameters of `editor.open` and `viewer.open`.
struct OMGControlOpenParams: Codable, Equatable, Sendable {
    /// A file path, optionally with a `:line[:column]` suffix; relative paths
    /// resolve against `cwd`. `viewer.open` also accepts an http(s) URL.
    var path: String
    /// The caller's absolute working directory.
    var cwd: String
    /// `OMG_PANE_ID` of the calling pane, when the caller runs inside one.
    var pane: String?
    /// `OH_MY_GHOSTTY_SESSION` of the calling tab; the fallback for `pane`.
    var tab: String?
    /// Alternative anchor fields matching the v1 control-plane schema.
    var callerPane: String?
    var callerTab: String?
    /// `current`, `tab`, `right`, `down`, `left`, or `up`. nil follows the
    /// user's editor open-destination setting.
    var destination: String?
    /// Reply only once the opened document is closed.
    var wait: Bool?

    enum CodingKeys: String, CodingKey {
        case path, cwd, pane, tab, destination, wait
        case callerPane = "caller_pane"
        case callerTab = "caller_tab"
    }
}

// MARK: - Per-Method Results

struct OMGControlPingResult: Codable, Equatable, Sendable {
    var ok: Bool
    var protocolVersion: Int
    var channel: String
    var pid: Int32

    enum CodingKeys: String, CodingKey {
        case ok, channel, pid
        case protocolVersion = "protocol_version"
    }
}

struct OMGControlDoctorResult: Codable, Equatable, Sendable {
    var ok: Bool
    var protocolVersion: Int
    var channel: String
    var appVersion: String
    var ghosttyVersion: String
    var buildMode: String
    var pid: Int32
    var socketPath: String
    var workspaceCount: Int
    var windowCount: Int
    var tabCount: Int
    var paneCount: Int
    var activeConnections: Int

    enum CodingKeys: String, CodingKey {
        case ok, channel, pid
        case protocolVersion = "protocol_version"
        case appVersion = "app_version"
        case ghosttyVersion = "ghostty_version"
        case buildMode = "build_mode"
        case socketPath = "socket_path"
        case workspaceCount = "workspace_count"
        case windowCount = "window_count"
        case tabCount = "tab_count"
        case paneCount = "pane_count"
        case activeConnections = "active_connections"
    }
}

struct OMGControlPaneReadResult: Codable, Equatable, Sendable {
    var paneID: String
    var scope: String
    var text: String
    var truncated: Bool
    var cols: Int
    var rows: Int

    enum CodingKeys: String, CodingKey {
        case scope, text, truncated, cols, rows
        case paneID = "pane_id"
    }
}

struct OMGControlPaneWaitResult: Codable, Equatable, Sendable {
    var paneID: String
    var reason: String
    var exitCode: Int?
    var signal: Int?
    var output: String?
    var truncated: Bool?

    enum CodingKeys: String, CodingKey {
        case reason, signal, output, truncated
        case paneID = "pane_id"
        case exitCode = "exit_code"
    }
}

struct OMGControlRunWaitResult: Codable, Equatable, Sendable {
    var paneID: String
    var tabID: String
    var windowID: String?
    var reason: String
    var exitCode: Int?
    var signal: Int?
    var output: String?
    var truncated: Bool?

    enum CodingKeys: String, CodingKey {
        case reason, signal, output, truncated
        case paneID = "pane_id"
        case tabID = "tab_id"
        case windowID = "window_id"
        case exitCode = "exit_code"
    }
}
