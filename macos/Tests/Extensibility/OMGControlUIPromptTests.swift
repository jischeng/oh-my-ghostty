import Foundation
import Testing
@testable import Ghostty

private final class PromptOwnerToken {}

@MainActor
struct OMGControlUIPromptTests {
    @Test func perWindowQueueLimitEightReturnsBusyOnNinth() {
        var presented: [UUID] = []
        let coordinator = OMGControlUIPromptCoordinator(
            maxQueueDepthPerWindow: 8,
            windowResolver: { $0 ?? "win-1" },
            onPresent: { prompt in presented.append(prompt.id) }
        )
        let owner = PromptOwnerToken()
        let ownerID = ObjectIdentifier(owner)

        var results: [Int: Result<OMGControlUIPromptResult, OMGControlError>] = [:]
        for idx in 1...8 {
            coordinator.enqueueInput(
                params: .init(title: "Prompt \(idx)", timeout: 300),
                requestID: .number(idx),
                ownerConnectionID: ownerID
            ) { res in
                results[idx] = res
            }
        }

        #expect(coordinator.pendingPromptCount(forWindow: "win-1") == 8)
        #expect(presented.count == 1)
        #expect(results.isEmpty)

        // 9th concurrent prompt on the same window immediately returns {status: "busy"}.
        var ninthResult: Result<OMGControlUIPromptResult, OMGControlError>?
        coordinator.enqueuePick(
            params: .init(title: "Ninth", items: [.init(id: "a", title: "A")]),
            requestID: .number(9),
            ownerConnectionID: ownerID
        ) { res in
            ninthResult = res
        }

        guard case .success(let payload) = ninthResult else {
            Issue.record("Expected busy result, got \(String(describing: ninthResult))")
            return
        }
        #expect(payload.status == .busy)
        #expect(coordinator.pendingPromptCount(forWindow: "win-1") == 8)

        // Completing prompt 1 advances prompt 2 to active.
        let firstID = presented[0]
        coordinator.completePrompt(id: firstID, outcome: .inputText("hello"))
        if case .success(let firstPayload) = results[1] {
            #expect(firstPayload.status == .ok)
            #expect(firstPayload.value == .string("hello"))
        } else {
            Issue.record("Expected ok result for prompt 1")
        }
        #expect(presented.count == 2)
        #expect(coordinator.pendingPromptCount(forWindow: "win-1") == 7)
    }

    @Test func timeoutWithdrawsActiveUIAndReturnsTimeoutStatus() async throws {
        var withdrawn: [UUID] = []
        let coordinator = OMGControlUIPromptCoordinator(
            windowResolver: { _ in "win-1" },
            onWithdraw: { id, _ in withdrawn.append(id) }
        )
        let owner = PromptOwnerToken()
        let ownerID = ObjectIdentifier(owner)

        var outcome: Result<OMGControlUIPromptResult, OMGControlError>?
        coordinator.enqueueInput(
            params: .init(title: "Short timeout", timeout: 0.05),
            requestID: .number(1),
            ownerConnectionID: ownerID
        ) { result in
            outcome = result
        }

        #expect(coordinator.activePrompt(forWindow: "win-1") != nil)
        try await Task.sleep(nanoseconds: 120_000_000)

        guard case .success(let payload) = outcome else {
            Issue.record("Expected timeout result, got \(String(describing: outcome))")
            return
        }
        #expect(payload.status == .timeout)
        #expect(withdrawn.count == 1)
        #expect(coordinator.activePrompt(forWindow: "win-1") == nil)
        #expect(coordinator.totalPendingPromptCount == 0)
    }

    @Test func cancelWithdrawsActiveUIAndRepliesMinus32012() {
        var withdrawn: [UUID] = []
        let coordinator = OMGControlUIPromptCoordinator(
            windowResolver: { _ in "win-1" },
            onWithdraw: { id, _ in withdrawn.append(id) }
        )
        let owner = PromptOwnerToken()
        let ownerID = ObjectIdentifier(owner)

        var outcome: Result<OMGControlUIPromptResult, OMGControlError>?
        coordinator.enqueuePick(
            params: .init(title: "Pick one", items: [.init(id: "x", title: "X")]),
            requestID: .string("req-cancel"),
            ownerConnectionID: ownerID
        ) { result in
            outcome = result
        }

        let cancelled = coordinator.cancelRequest(requestID: .string("req-cancel"), ownerConnectionID: ownerID)
        #expect(cancelled == true)
        #expect(withdrawn.count == 1)
        #expect(coordinator.activePrompt(forWindow: "win-1") == nil)

        guard case .failure(let error) = outcome else {
            Issue.record("Expected -32012 error on cancel, got \(String(describing: outcome))")
            return
        }
        #expect(error.code == -32_012)
    }

    @Test func disconnectWithdrawsOwnedPromptsAndAdvancesOtherConnection() {
        var presentedTitles: [String?] = []
        var withdrawnCount = 0
        let coordinator = OMGControlUIPromptCoordinator(
            windowResolver: { _ in "win-1" },
            onPresent: { presentedTitles.append($0.title) },
            onWithdraw: { _, _ in withdrawnCount += 1 }
        )
        let ownerA = PromptOwnerToken()
        let ownerB = PromptOwnerToken()
        let connA = ObjectIdentifier(ownerA)
        let connB = ObjectIdentifier(ownerB)

        var resA1: Result<OMGControlUIPromptResult, OMGControlError>?
        var resA2: Result<OMGControlUIPromptResult, OMGControlError>?
        var resB1: Result<OMGControlUIPromptResult, OMGControlError>?

        coordinator.enqueueInput(params: .init(title: "A1"), requestID: .number(1), ownerConnectionID: connA) { resA1 = $0 }
        coordinator.enqueueInput(params: .init(title: "B1"), requestID: .number(2), ownerConnectionID: connB) { resB1 = $0 }
        coordinator.enqueueInput(params: .init(title: "A2"), requestID: .number(3), ownerConnectionID: connA) { resA2 = $0 }

        #expect(presentedTitles == ["A1"])
        coordinator.cancelAll(for: connA)

        #expect(withdrawnCount == 1)
        #expect(presentedTitles == ["A1", "B1"])
        #expect(coordinator.pendingPromptCount(forWindow: "win-1") == 1)
        #expect(resB1 == nil)
        if case .failure(let err1) = resA1, case .failure(let err2) = resA2 {
            #expect(err1.code == -32_005)
            #expect(err2.code == -32_005)
        } else {
            Issue.record("Expected disconnected prompts to fail")
        }
    }

    @Test func notifyRateLimitEnforcedWithoutTouchingPromptQueue() async throws {
        var deliveredTitles: [String] = []
        let coordinator = OMGControlUIPromptCoordinator(
            notifyMaxCount: 3,
            notifyWindowSeconds: 60,
            windowResolver: { _ in nil },
            notificationDeliverer: { title, _, _, _ in
                await MainActor.run { deliveredTitles.append(title) }
                return true
            }
        )

        for idx in 1...3 {
            let result = try await coordinator.notify(
                params: .init(title: "Notice \(idx)", body: "Body"),
                ownerKey: "user:1"
            )
            #expect(result.delivered == true)
        }
        #expect(deliveredTitles.count == 3)
        #expect(coordinator.totalPendingPromptCount == 0)

        do {
            _ = try await coordinator.notify(
                params: .init(title: "Notice 4", body: "Over limit"),
                ownerKey: "user:1"
            )
            Issue.record("Expected rate limit error on 4th notification")
        } catch let error as OMGControlError {
            #expect(error.code == -32_015)
        }
    }

    @Test func noWindowAndUnsupportedAndIconAllowlist() {
        let noWindowCoordinator = OMGControlUIPromptCoordinator(windowResolver: { _ in nil })
        let owner = PromptOwnerToken()
        let connID = ObjectIdentifier(owner)

        var noWinRes: Result<OMGControlUIPromptResult, OMGControlError>?
        noWindowCoordinator.enqueueInput(params: .init(title: "Hi"), requestID: .number(1), ownerConnectionID: connID) {
            noWinRes = $0
        }
        if case .success(let payload) = noWinRes {
            #expect(payload.status == .noWindow)
        } else {
            Issue.record("Expected no_window status")
        }

        var unsupportedRes: Result<OMGControlUIPromptResult, OMGControlError>?
        noWindowCoordinator.enqueueInput(
            params: .init(title: "Hi"),
            requestID: .number(2),
            ownerConnectionID: connID,
            contextSupported: false
        ) { unsupportedRes = $0 }
        if case .success(let payload) = unsupportedRes {
            #expect(payload.status == .unsupported)
        } else {
            Issue.record("Expected unsupported status")
        }

        let pickCoordinator = OMGControlUIPromptCoordinator(windowResolver: { _ in "win-1" })
        pickCoordinator.enqueuePick(
            params: .init(
                title: "Icons",
                items: [
                    .init(id: "ok", title: "Allowed", icon: "folder"),
                    .init(id: "bad", title: "Disallowed", icon: "not.a.whitelisted.symbol"),
                ]
            ),
            requestID: .number(3),
            ownerConnectionID: connID
        ) { _ in }
        if case .pick(let items, _, _) = pickCoordinator.activePrompt(forWindow: "win-1")?.kind {
            #expect(items[0].icon == "folder")
            #expect(items[1].icon == nil)
        } else {
            Issue.record("Expected active pick prompt")
        }
    }
}
