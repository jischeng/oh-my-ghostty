import Combine
import Foundation
import UserNotifications

// MARK: - Wire DTOs

/// One selectable item in a `ui.pick` prompt (Section 8.3).
struct OMGControlUIPickItem: Codable, Equatable, Sendable {
    var id: String
    var title: String
    var subtitle: String?
    var description: String?
    var icon: String?
    var badge: String?
    var keywords: [String]?
}

/// Parameters for `ui.pick`.
struct OMGControlUIPickParams: Codable, Equatable, Sendable {
    var title: String?
    var placeholder: String?
    var value: String?
    var confirm: String?
    var timeout: Double?
    var timeoutMs: Int?
    var items: [OMGControlUIPickItem]
    var multiple: Bool?
    var allowOther: Bool?
    var windowID: String?

    enum CodingKeys: String, CodingKey {
        case title, placeholder, value, confirm, timeout, items, multiple
        case timeoutMs = "timeout_ms"
        case allowOther = "allow_other"
        case windowID = "window_id"
    }
}

/// Parameters for `ui.input`.
struct OMGControlUIInputParams: Codable, Equatable, Sendable {
    var title: String?
    var placeholder: String?
    var value: String?
    var confirm: String?
    var timeout: Double?
    var timeoutMs: Int?
    var windowID: String?

    enum CodingKeys: String, CodingKey {
        case title, placeholder, value, confirm, timeout
        case timeoutMs = "timeout_ms"
        case windowID = "window_id"
    }
}

/// Parameters for `ui.notify`.
struct OMGControlUINotifyParams: Codable, Equatable, Sendable {
    var title: String
    var body: String?
    var subtitle: String?
    var sound: Bool?
}

/// Unified result payload for `ui.pick` and `ui.input` (Section 5.4).
struct OMGControlUIPromptResult: Codable, Equatable, Sendable {
    enum Status: String, Codable, Equatable, Sendable {
        case ok
        case cancelled
        case timeout
        case busy
        case noWindow = "no_window"
        case unsupported
    }

    var status: Status
    var value: OMGControlJSON?

    static func ok(_ value: OMGControlJSON) -> Self { .init(status: .ok, value: value) }
    static let cancelled = Self(status: .cancelled, value: nil)
    static let timeout = Self(status: .timeout, value: nil)
    static let busy = Self(status: .busy, value: nil)
    static let noWindow = Self(status: .noWindow, value: nil)
    static let unsupported = Self(status: .unsupported, value: nil)
}

/// Result payload for `ui.notify`.
struct OMGControlUINotifyResult: Codable, Equatable, Sendable {
    var delivered: Bool
    var reason: String?
}

// MARK: - Active Prompt Presentation Model

/// Describes an active `ui.pick` or `ui.input` prompt presented by a window's command palette.
struct OMGControlActiveUIPrompt: Identifiable, Equatable, Sendable {
    enum Kind: Equatable, Sendable {
        case pick(items: [OMGControlUIPickItem], multiple: Bool, allowOther: Bool)
        case input
    }

    let id: UUID
    let windowID: String
    let title: String?
    let placeholder: String?
    let initialValue: String?
    let confirmLabel: String?
    let kind: Kind
}

/// Outcome reported by the UI layer when a user finishes or dismisses a prompt.
enum OMGControlUIPromptUserOutcome: Equatable, Sendable {
    case selectedID(String)
    case selectedIDs([String])
    case customText(String)
    case inputText(String)
    case cancelled
}

// MARK: - Coordinator

/// Coordinates hanging `ui.pick` / `ui.input` RPCs and rate-limited `ui.notify` calls.
///
/// Enforces Section 5.4 & 8.3 guarantees:
/// - Default timeout 300s, maximum 3600s.
/// - Per-window FIFO queue with max depth 8 (excess immediately returns `{status: "busy"}`).
/// - `$/cancel` withdraws active UI and replies with `-32012` (`OMGControlError.cancelled`).
/// - Connection disconnect withdraws active UI and cancels all queued prompts owned by that connection.
/// - `ui.notify` is non-blocking and never enters the prompt queue.
@MainActor
final class OMGControlUIPromptCoordinator: ObservableObject {
    typealias WindowResolver = @MainActor (_ requestedWindowID: String?) -> String?
    typealias NotificationDeliverer = @Sendable (_ title: String, _ body: String, _ subtitle: String?, _ sound: Bool) async -> Bool
    typealias PromptPresenter = @MainActor (_ prompt: OMGControlActiveUIPrompt) -> Void
    typealias PromptWithdrawer = @MainActor (_ promptID: UUID, _ windowID: String) -> Void

    static let shared = OMGControlUIPromptCoordinator()

    static let defaultTimeoutSeconds: TimeInterval = 300
    static let maximumTimeoutSeconds: TimeInterval = 3_600
    static let maximumPickItems = 2_000
    static let defaultMaxQueueDepthPerWindow = 8
    static let defaultNotifyMaxCount = 10
    static let defaultNotifyWindowSeconds: TimeInterval = 60

    /// Whitelisted SF Symbol names accepted for `ui.pick` item icons (Section 8.3).
    static let allowedSymbolIcons: Set<String> = [
        "terminal", "folder", "doc", "doc.text", "doc.on.doc", "gear", "gearshape",
        "magnifyingglass", "star", "bookmark", "tag", "bolt", "flame", "hammer",
        "wrench", "paintbrush", "sparkles", "globe", "network", "server.rack",
        "externaldrive", "tray", "archivebox", "paperplane", "bell", "clock",
        "calendar", "checkmark", "checkmark.circle", "xmark", "xmark.circle",
        "exclamationmark.triangle", "info.circle", "questionmark.circle",
        "plus", "minus", "arrow.clockwise", "arrow.right", "arrow.left",
        "arrow.up", "arrow.down", "rectangle.split.2x1", "rectangle.split.1x2",
        "sidebar.left", "sidebar.right", "macwindow", "command", "keyboard",
        "link", "lock", "key", "person", "cpu", "memorychip", "play", "stop",
        "pause", "trash", "pencil", "eye", "list.bullet", "square.grid.2x2",
        "chevron.right", "chevron.left", "chevron.up", "chevron.down",
    ]

    /// Currently active (front-of-queue) prompt per window, observed by `TerminalCommandPaletteView`.
    @Published private(set) var activePromptsByWindow: [String: OMGControlActiveUIPrompt] = [:]

    private struct PendingPrompt {
        let id: UUID
        let requestID: OMGControlID
        let ownerConnectionID: ObjectIdentifier
        let windowID: String
        let activePrompt: OMGControlActiveUIPrompt
        let completion: (Result<OMGControlUIPromptResult, OMGControlError>) -> Void
        var timeoutTask: Task<Void, Never>?
    }

    private let maxQueueDepthPerWindow: Int
    private let notifyMaxCount: Int
    private let notifyWindowSeconds: TimeInterval
    private let nowProvider: () -> Date
    private var windowResolver: WindowResolver
    private var notificationDeliverer: NotificationDeliverer
    private var onPresent: PromptPresenter?
    private var onWithdraw: PromptWithdrawer?

    /// Per-window FIFO queue; index 0 is the currently presented prompt.
    private var queuesByWindow: [String: [PendingPrompt]] = [:]
    /// Sliding-window timestamps per connection/owner for `ui.notify` rate limiting.
    private var notifyTimestampsByOwner: [String: [Date]] = [:]

    init(
        maxQueueDepthPerWindow: Int = defaultMaxQueueDepthPerWindow,
        notifyMaxCount: Int = defaultNotifyMaxCount,
        notifyWindowSeconds: TimeInterval = defaultNotifyWindowSeconds,
        nowProvider: @escaping () -> Date = Date.init,
        windowResolver: WindowResolver? = nil,
        notificationDeliverer: NotificationDeliverer? = nil,
        onPresent: PromptPresenter? = nil,
        onWithdraw: PromptWithdrawer? = nil
    ) {
        self.maxQueueDepthPerWindow = max(1, maxQueueDepthPerWindow)
        self.notifyMaxCount = max(1, notifyMaxCount)
        self.notifyWindowSeconds = max(0.01, notifyWindowSeconds)
        self.nowProvider = nowProvider
        self.windowResolver = windowResolver ?? Self.defaultWindowResolver
        self.notificationDeliverer = notificationDeliverer ?? Self.defaultNotificationDeliverer
        self.onPresent = onPresent
        self.onWithdraw = onWithdraw
    }

    var totalPendingPromptCount: Int {
        queuesByWindow.values.reduce(0) { $0 + $1.count }
    }

    func pendingPromptCount(forWindow windowID: String) -> Int {
        queuesByWindow[windowID]?.count ?? 0
    }

    func activePrompt(forWindow windowID: String) -> OMGControlActiveUIPrompt? {
        activePromptsByWindow[windowID]
    }

    // MARK: - ui.pick & ui.input

    /// Enqueues a hanging `ui.pick` prompt.
    /// Calls `completion` once when the user selects, dismisses, times out, cancels (`-32012`), or disconnects.
    func enqueuePick(
        params: OMGControlUIPickParams,
        requestID: OMGControlID,
        ownerConnectionID: ObjectIdentifier,
        contextSupported: Bool = true,
        completion: @escaping (Result<OMGControlUIPromptResult, OMGControlError>) -> Void
    ) {
        guard contextSupported else {
            completion(.success(.unsupported))
            return
        }
        guard params.items.count <= Self.maximumPickItems else {
            completion(.failure(.invalidParams("`items` exceeds maximum of \(Self.maximumPickItems)")))
            return
        }
        let timeoutSeconds: TimeInterval
        do {
            timeoutSeconds = try Self.resolveTimeout(seconds: params.timeout, milliseconds: params.timeoutMs)
        } catch let error as OMGControlError {
            completion(.failure(error))
            return
        } catch {
            completion(.failure(.invalidParams(error.localizedDescription)))
            return
        }

        let sanitizedItems = params.items.map { item -> OMGControlUIPickItem in
            var copy = item
            if let icon = copy.icon, !Self.allowedSymbolIcons.contains(icon) {
                copy.icon = nil
            }
            return copy
        }

        enqueuePrompt(
            requestedWindowID: params.windowID,
            title: params.title,
            placeholder: params.placeholder,
            initialValue: params.value,
            confirmLabel: params.confirm,
            kind: .pick(
                items: sanitizedItems,
                multiple: params.multiple ?? false,
                allowOther: params.allowOther ?? false
            ),
            timeoutSeconds: timeoutSeconds,
            requestID: requestID,
            ownerConnectionID: ownerConnectionID,
            completion: completion
        )
    }

    /// Enqueues a hanging `ui.input` prompt.
    func enqueueInput(
        params: OMGControlUIInputParams,
        requestID: OMGControlID,
        ownerConnectionID: ObjectIdentifier,
        contextSupported: Bool = true,
        completion: @escaping (Result<OMGControlUIPromptResult, OMGControlError>) -> Void
    ) {
        guard contextSupported else {
            completion(.success(.unsupported))
            return
        }
        let timeoutSeconds: TimeInterval
        do {
            timeoutSeconds = try Self.resolveTimeout(seconds: params.timeout, milliseconds: params.timeoutMs)
        } catch let error as OMGControlError {
            completion(.failure(error))
            return
        } catch {
            completion(.failure(.invalidParams(error.localizedDescription)))
            return
        }

        enqueuePrompt(
            requestedWindowID: params.windowID,
            title: params.title,
            placeholder: params.placeholder,
            initialValue: params.value,
            confirmLabel: params.confirm,
            kind: .input,
            timeoutSeconds: timeoutSeconds,
            requestID: requestID,
            ownerConnectionID: ownerConnectionID,
            completion: completion
        )
    }

    /// Completes the currently presented prompt with a user outcome.
    func completePrompt(id: UUID, outcome: OMGControlUIPromptUserOutcome) {
        guard let located = removePrompt(where: { $0.id == id }) else { return }
        if located.wasActive {
            withdrawAndAdvance(prompt: located.prompt)
        }
        let result: OMGControlUIPromptResult
        switch outcome {
        case .selectedID(let itemID):
            result = .ok(.string(itemID))
        case .selectedIDs(let itemIDs):
            result = .ok(.array(itemIDs.map(OMGControlJSON.string)))
        case .customText(let text):
            result = .ok(.object(["text": .string(text)]))
        case .inputText(let text):
            result = .ok(.string(text))
        case .cancelled:
            result = .cancelled
        }
        located.prompt.completion(.success(result))
    }

    /// Handles `$/cancel` for a specific `(ownerConnectionID, requestID)`.
    /// Withdraws active UI if needed and replies with `-32012` (`OMGControlError.cancelled`).
    @discardableResult
    func cancelRequest(requestID: OMGControlID, ownerConnectionID: ObjectIdentifier) -> Bool {
        guard let located = removePrompt(where: {
            $0.ownerConnectionID == ownerConnectionID && $0.requestID == requestID
        }) else {
            return false
        }
        if located.wasActive {
            withdrawAndAdvance(prompt: located.prompt)
        }
        located.prompt.completion(.failure(.cancelled("UI prompt cancelled")))
        return true
    }

    /// Withdraws active UI and cancels all queued prompts owned by a disconnected connection.
    func cancelAll(for ownerConnectionID: ObjectIdentifier) {
        let windowIDs = Array(queuesByWindow.keys)
        var removedPrompts: [PendingPrompt] = []

        for windowID in windowIDs {
            guard var queue = queuesByWindow[windowID], !queue.isEmpty else { continue }
            let previousActive = queue.first
            let owned = queue.filter { $0.ownerConnectionID == ownerConnectionID }
            guard !owned.isEmpty else { continue }

            for item in owned {
                item.timeoutTask?.cancel()
                removedPrompts.append(item)
            }
            queue.removeAll { $0.ownerConnectionID == ownerConnectionID }
            if queue.isEmpty {
                queuesByWindow.removeValue(forKey: windowID)
            } else {
                queuesByWindow[windowID] = queue
            }

            if let previousActive, previousActive.ownerConnectionID == ownerConnectionID {
                activePromptsByWindow.removeValue(forKey: windowID)
                onWithdraw?(previousActive.id, windowID)
                if let next = queue.first {
                    presentPrompt(next)
                }
            }
        }

        for prompt in removedPrompts {
            prompt.completion(.failure(.unavailable("Client disconnected")))
        }
    }

    // MARK: - ui.notify (Non-blocking, Rate-limited)

    /// Delivers a non-blocking system notification subject to per-owner rate limiting.
    func notify(
        params: OMGControlUINotifyParams,
        ownerKey: String
    ) async throws -> OMGControlUINotifyResult {
        let title = params.title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !title.isEmpty else {
            throw OMGControlError.invalidParams("`title` must not be empty")
        }

        let now = nowProvider()
        let cutoff = now.addingTimeInterval(-notifyWindowSeconds)
        var timestamps = (notifyTimestampsByOwner[ownerKey] ?? []).filter { $0 > cutoff }
        guard timestamps.count < notifyMaxCount else {
            notifyTimestampsByOwner[ownerKey] = timestamps
            throw OMGControlError.rateLimitExceeded(
                "Notification rate limit exceeded (max \(notifyMaxCount) per \(Int(notifyWindowSeconds))s)"
            )
        }
        timestamps.append(now)
        notifyTimestampsByOwner[ownerKey] = timestamps

        let body = params.body ?? ""
        let delivered = await notificationDeliverer(title, body, params.subtitle, params.sound ?? false)
        return OMGControlUINotifyResult(
            delivered: delivered,
            reason: delivered ? nil : "denied"
        )
    }

    /// Resets all queues and rate-limit windows (useful in tests).
    func reset() {
        for queue in queuesByWindow.values {
            for prompt in queue {
                prompt.timeoutTask?.cancel()
            }
        }
        queuesByWindow.removeAll()
        activePromptsByWindow.removeAll()
        notifyTimestampsByOwner.removeAll()
    }

    // MARK: - Internal Queue Management

    // swiftlint:disable:next function_parameter_count
    private func enqueuePrompt(
        requestedWindowID: String?,
        title: String?,
        placeholder: String?,
        initialValue: String?,
        confirmLabel: String?,
        kind: OMGControlActiveUIPrompt.Kind,
        timeoutSeconds: TimeInterval,
        requestID: OMGControlID,
        ownerConnectionID: ObjectIdentifier,
        completion: @escaping (Result<OMGControlUIPromptResult, OMGControlError>) -> Void
    ) {
        guard let windowID = windowResolver(requestedWindowID) else {
            completion(.success(.noWindow))
            return
        }

        let currentQueue = queuesByWindow[windowID] ?? []
        guard currentQueue.count < maxQueueDepthPerWindow else {
            completion(.success(.busy))
            return
        }

        let promptID = UUID()
        let activePrompt = OMGControlActiveUIPrompt(
            id: promptID,
            windowID: windowID,
            title: title,
            placeholder: placeholder,
            initialValue: initialValue,
            confirmLabel: confirmLabel,
            kind: kind
        )

        var pending = PendingPrompt(
            id: promptID,
            requestID: requestID,
            ownerConnectionID: ownerConnectionID,
            windowID: windowID,
            activePrompt: activePrompt,
            completion: completion,
            timeoutTask: nil
        )

        let timeoutNanos = UInt64(max(1, Int64((timeoutSeconds * 1_000_000_000).rounded())))
        pending.timeoutTask = Task { @MainActor [weak self] in
            do {
                try await Task.sleep(nanoseconds: timeoutNanos)
            } catch {
                return
            }
            self?.handleTimeout(promptID: promptID)
        }

        var updatedQueue = currentQueue
        let shouldPresentNow = updatedQueue.isEmpty
        updatedQueue.append(pending)
        queuesByWindow[windowID] = updatedQueue

        if shouldPresentNow {
            presentPrompt(pending)
        }
    }

    private func handleTimeout(promptID: UUID) {
        guard let located = removePrompt(where: { $0.id == promptID }) else { return }
        if located.wasActive {
            withdrawAndAdvance(prompt: located.prompt)
        }
        located.prompt.completion(.success(.timeout))
    }

    private func presentPrompt(_ pending: PendingPrompt) {
        activePromptsByWindow[pending.windowID] = pending.activePrompt
        onPresent?(pending.activePrompt)
    }

    private func withdrawAndAdvance(prompt: PendingPrompt) {
        activePromptsByWindow.removeValue(forKey: prompt.windowID)
        onWithdraw?(prompt.id, prompt.windowID)
        if let next = queuesByWindow[prompt.windowID]?.first {
            presentPrompt(next)
        }
    }

    private func removePrompt(
        where predicate: (PendingPrompt) -> Bool
    ) -> (prompt: PendingPrompt, wasActive: Bool)? {
        for (windowID, var queue) in queuesByWindow {
            guard let index = queue.firstIndex(where: predicate) else { continue }
            let removed = queue.remove(at: index)
            removed.timeoutTask?.cancel()
            if queue.isEmpty {
                queuesByWindow.removeValue(forKey: windowID)
            } else {
                queuesByWindow[windowID] = queue
            }
            return (removed, index == 0)
        }
        return nil
    }

    // MARK: - Helpers

    static func resolveTimeout(seconds: Double?, milliseconds: Int?) throws -> TimeInterval {
        let resolved: TimeInterval
        if let seconds {
            resolved = seconds
        } else if let milliseconds {
            resolved = TimeInterval(milliseconds) / 1_000.0
        } else {
            resolved = defaultTimeoutSeconds
        }
        guard resolved.isFinite, resolved > 0 else {
            throw OMGControlError.invalidParams("`timeout` must be a positive number")
        }
        return min(resolved, maximumTimeoutSeconds)
    }

    private static let defaultWindowResolver: WindowResolver = { requestedWindowID in
        let windows = OMGControlLiveHostBackend.shared.listWindows(workspace: nil, allWorkspaces: true)
        if let requestedWindowID, !requestedWindowID.isEmpty {
            return windows.first(where: { $0.id == requestedWindowID })?.id
        }
        return windows.first(where: \.isFocused)?.id ?? windows.first?.id
    }

    private static let defaultNotificationDeliverer: NotificationDeliverer = { title, body, subtitle, sound in
        guard !OMGApplicationEnvironment.isRunningTests else { return false }
        guard await OMGSystemNotifications.ensureAuthorized() else { return false }
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        if let subtitle, !subtitle.isEmpty {
            content.subtitle = subtitle
        }
        content.sound = sound ? .default : nil
        content.categoryIdentifier = Ghostty.userNotificationCategory
        content.userInfo = [OMGSystemNotifications.appLevelKey: true]
        let request = UNNotificationRequest(
            identifier: "omg-lua-notify-\(UUID().uuidString)",
            content: content,
            trigger: nil
        )
        do {
            try await UNUserNotificationCenter.current().add(request)
            return true
        } catch {
            return false
        }
    }
}
