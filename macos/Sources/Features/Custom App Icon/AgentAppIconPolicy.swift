import Foundation

/// Visual status states for OMG's dynamic macOS app icon.
enum AgentAppIconState: Equatable, Hashable, Sendable {
    case normal
    case success
    case failed
    case asking

    /// Priority used when aggregating across multiple sessions:
    /// `asking > failed > success > normal`.
    var priority: Int {
        switch self {
        case .normal: 0
        case .success: 1
        case .failed: 2
        case .asking: 3
        }
    }

    /// Asset catalog image set name under `Assets.xcassets/AgentStatusIcons/`.
    var assetName: String {
        switch self {
        case .normal: "OMGAppIconNormal"
        case .success: "OMGAppIconSuccess"
        case .failed: "OMGAppIconError"
        case .asking: "OMGAppIconAsking"
        }
    }
}

/// Pure, testable policy for mapping and aggregating agent session states into
/// the dynamic app icon state.
struct AgentAppIconPolicy: Sendable {
    static func isStatusIconState(_ state: TabActivityState) -> Bool {
        switch state {
        case .needsAttention, .error, .done:
            return true
        case .idle, .working:
            return false
        }
    }

    static func state(for activityState: TabActivityState?) -> AgentAppIconState {
        switch activityState {
        case .needsAttention:
            return .asking
        case .error:
            return .failed
        case .done:
            return .success
        case .working, .idle, nil:
            return .normal
        }
    }

    static func isDynamicIconAllowed(
        enabled: Bool,
        macosIcon: Ghostty.MacOSIcon,
        isRunningTests: Bool
    ) -> Bool {
        enabled && macosIcon == .official && !isRunningTests
    }

    static func resolvedState(
        from states: some Sequence<TabActivityState?>,
        enabled: Bool,
        macosIcon: Ghostty.MacOSIcon,
        isRunningTests: Bool
    ) -> AgentAppIconState {
        guard isDynamicIconAllowed(
            enabled: enabled,
            macosIcon: macosIcon,
            isRunningTests: isRunningTests
        ) else {
            return .normal
        }

        var highest: AgentAppIconState = .normal
        for activityState in states {
            let candidate = state(for: activityState)
            if candidate.priority > highest.priority {
                highest = candidate
                if highest == .asking {
                    break
                }
            }
        }
        return highest
    }
}
