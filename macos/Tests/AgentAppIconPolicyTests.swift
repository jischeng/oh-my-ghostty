import AppKit
import Foundation
import Testing
@testable import Ghostty

@Suite(.serialized) @MainActor
struct AgentAppIconPolicyTests {
    @Test func stateMappingAndAssetNames() {
        #expect(AgentAppIconPolicy.state(for: .needsAttention) == .asking)
        #expect(AgentAppIconPolicy.state(for: .error) == .failed)
        #expect(AgentAppIconPolicy.state(for: .done) == .success)
        #expect(AgentAppIconPolicy.state(for: .working) == .normal)
        #expect(AgentAppIconPolicy.state(for: .idle) == .normal)
        #expect(AgentAppIconPolicy.state(for: nil) == .normal)

        #expect(AgentAppIconPolicy.isStatusIconState(.needsAttention))
        #expect(AgentAppIconPolicy.isStatusIconState(.error))
        #expect(AgentAppIconPolicy.isStatusIconState(.done))
        #expect(!AgentAppIconPolicy.isStatusIconState(.working))
        #expect(!AgentAppIconPolicy.isStatusIconState(.idle))

        #expect(AgentAppIconState.normal.assetName == "OMGAppIconNormal")
        #expect(AgentAppIconState.success.assetName == "OMGAppIconSuccess")
        #expect(AgentAppIconState.failed.assetName == "OMGAppIconError")
        #expect(AgentAppIconState.asking.assetName == "OMGAppIconAsking")
    }

    @Test func priorityOrderingAcrossMultipleSessions() {
        #expect(AgentAppIconPolicy.resolvedState(
            from: [],
            enabled: true,
            macosIcon: .official,
            isRunningTests: false
        ) == .normal)

        #expect(AgentAppIconPolicy.resolvedState(
            from: [.idle, .working, nil],
            enabled: true,
            macosIcon: .official,
            isRunningTests: false
        ) == .normal)

        #expect(AgentAppIconPolicy.resolvedState(
            from: [.working, .done, .idle],
            enabled: true,
            macosIcon: .official,
            isRunningTests: false
        ) == .success)

        #expect(AgentAppIconPolicy.resolvedState(
            from: [.done, .error, .working],
            enabled: true,
            macosIcon: .official,
            isRunningTests: false
        ) == .failed)

        #expect(AgentAppIconPolicy.resolvedState(
            from: [.done, .error, .needsAttention, .working],
            enabled: true,
            macosIcon: .official,
            isRunningTests: false
        ) == .asking)
    }

    @Test func guardsSuppressDynamicIconWhenDisabledNonOfficialOrInTests() {
        #expect(AgentAppIconPolicy.resolvedState(
            from: [.needsAttention, .error, .done],
            enabled: false,
            macosIcon: .official,
            isRunningTests: false
        ) == .normal)

        for nonOfficial: Ghostty.MacOSIcon in [.blueprint, .chalkboard, .retro, .custom, .customStyle] {
            #expect(AgentAppIconPolicy.resolvedState(
                from: [.needsAttention],
                enabled: true,
                macosIcon: nonOfficial,
                isRunningTests: false
            ) == .normal)
        }

        #expect(AgentAppIconPolicy.resolvedState(
            from: [.needsAttention],
            enabled: true,
            macosIcon: .official,
            isRunningTests: true
        ) == .normal)
    }

    @Test func perPaneAcknowledgmentPreservesOtherUnreadPanesAndControllerDeduplicates() throws {
        TerminalFocusRouter.resetDockAcknowledgmentsForTesting()
        defer { TerminalFocusRouter.resetDockAcknowledgmentsForTesting() }

        let app = try #require(NSApp.delegate as? AppDelegate).ghostty
        var config = Ghostty.SurfaceConfiguration()
        config.command = "/bin/sleep 60"
        config.workingDirectory = "/tmp"

        let controller = TerminalController(app, withBaseConfig: config)
        defer {
            controller.window?.delegate = nil
            controller.window?.close()
        }

        let paneA = try #require(controller.surfaceTree.first)
        let paneB = try #require(controller.newSplit(
            at: paneA,
            direction: .right,
            baseConfig: config
        ))
        let tabActivities = TabActivityStore()

        // Pane A -> asking (.waiting), Pane B -> success (.completed)
        #expect(tabActivities.set(
            PluginSetSessionStatus(
                sessionID: paneA.id,
                revision: 1,
                status: PluginSessionStatus(
                    agent: "claude",
                    title: "Claude",
                    state: .waiting,
                    message: "Needs permission"
                ),
                ttlMilliseconds: nil
            ),
            pluginID: "test.plugin",
            sessionExists: { $0 == paneA.id || $0 == paneB.id }
        ) == nil)
        #expect(tabActivities.set(
            PluginSetSessionStatus(
                sessionID: paneB.id,
                revision: 1,
                status: PluginSessionStatus(
                    agent: "codex",
                    title: "Codex",
                    state: .completed,
                    message: "Task done"
                ),
                ttlMilliseconds: nil
            ),
            pluginID: "test.plugin",
            sessionExists: { $0 == paneA.id || $0 == paneB.id }
        ) == nil)

        var enabled = true
        var macosIcon: Ghostty.MacOSIcon = .official
        var loadCounts: [String: Int] = [:]
        var appliedStates: [(AgentAppIconState, Bool)] = []

        let iconController = AgentAppIconController(
            macosIconProvider: { macosIcon },
            tabActivitiesProvider: { tabActivities },
            controllersProvider: { [controller] },
            enabledProvider: { enabled },
            isRunningTests: { false },
            imageLoader: { name in
                loadCounts[name, default: 0] += 1
                return NSImage(size: NSSize(width: 16, height: 16))
            },
            applyIcon: { state, image in
                appliedStates.append((state, image != nil))
            }
        )

        iconController.sync()
        #expect(iconController.currentState == .asking)
        #expect(appliedStates.count == 1)
        #expect(appliedStates.last?.0 == .asking)
        #expect(appliedStates.last?.1 == true)

        // Calling sync again with no state change is a no-op.
        iconController.sync()
        #expect(appliedStates.count == 1)

        // Acknowledge pane A: pane B's .done must remain unacknowledged -> .success.
        TerminalFocusRouter.acknowledgeDockAttention(
            for: paneA,
            in: controller,
            tabActivities: tabActivities
        )
        iconController.sync()
        #expect(iconController.currentState == .success)
        #expect(appliedStates.last?.0 == .success)
        #expect(appliedStates.last?.1 == true)

        // Acknowledge pane B: all panes acknowledged -> .normal (nil image).
        TerminalFocusRouter.acknowledgeDockAttention(
            for: paneB,
            in: controller,
            tabActivities: tabActivities
        )
        iconController.sync()
        #expect(iconController.currentState == .normal)
        #expect(appliedStates.last?.0 == .normal)
        #expect(appliedStates.last?.1 == false)

        // New error on pane B re-arms the icon -> .failed.
        #expect(tabActivities.set(
            PluginSetSessionStatus(
                sessionID: paneB.id,
                revision: 2,
                status: PluginSessionStatus(
                    agent: "codex",
                    title: "Codex",
                    state: .failed,
                    message: "Build failed"
                ),
                ttlMilliseconds: nil
            ),
            pluginID: "test.plugin",
            sessionExists: { $0 == paneA.id || $0 == paneB.id }
        ) == nil)
        iconController.sync()
        #expect(iconController.currentState == .failed)
        #expect(appliedStates.last?.0 == .failed)
        #expect(appliedStates.last?.1 == true)

        // Disabling the toggle resets to .normal (nil image).
        enabled = false
        iconController.sync()
        #expect(iconController.currentState == .normal)
        #expect(appliedStates.last?.0 == .normal)
        #expect(appliedStates.last?.1 == false)

        // Re-enabling restores .failed using the cached image without reloading.
        enabled = true
        iconController.sync()
        #expect(iconController.currentState == .failed)
        #expect(loadCounts["OMGAppIconError"] == 1)

        // Switching to a non-official macos-icon resets the override.
        macosIcon = .blueprint
        iconController.sync()
        #expect(iconController.currentState == .normal)
        #expect(appliedStates.last?.0 == .normal)
        #expect(appliedStates.last?.1 == false)

        // Back to official + resetToDefault() (termination path).
        macosIcon = .official
        iconController.sync()
        #expect(iconController.currentState == .failed)
        iconController.resetToDefault()
        #expect(iconController.currentState == .normal)
        #expect(appliedStates.last?.0 == .normal)
        #expect(appliedStates.last?.1 == false)
    }
}
