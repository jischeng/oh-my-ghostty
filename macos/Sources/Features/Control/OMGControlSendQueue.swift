import Foundation

/// Configurable per-connection send queue limits (Section 5.6).
struct OMGControlSendQueueLimits: Equatable, Sendable {
    static let `default` = OMGControlSendQueueLimits(
        maxEventFrames: 4_096,
        maxEventBytes: 8 * 1_024 * 1_024,
        maxPriorityBytes: 32 * 1_024 * 1_024
    )

    var maxEventFrames: Int
    var maxEventBytes: Int
    var maxPriorityBytes: Int

    init(
        maxEventFrames: Int = 4_096,
        maxEventBytes: Int = 8 * 1_024 * 1_024,
        maxPriorityBytes: Int = 32 * 1_024 * 1_024
    ) {
        self.maxEventFrames = max(1, maxEventFrames)
        self.maxEventBytes = max(1, maxEventBytes)
        self.maxPriorityBytes = max(1, maxPriorityBytes)
    }
}

/// Bounded per-connection outbound queue with:
/// - a priority channel for responses & server requests (hard-capped at 32 MiB),
/// - a bounded event channel (default 4096 frames or 8 MiB),
/// - in-place coalescing by `(subscription, topic, object_id)` for coalesceable topics,
/// - per-subscription overflow tracking that emits `events.overflow {subscription, dropped, last_seq}`
///   in chronological order once the queue recovers.
struct OMGControlSendQueue: Sendable {
    struct CoalesceKey: Hashable, Equatable, Sendable {
        let subscription: String
        let topic: String
        let objectID: String
    }

    enum EventEnqueueResult: Equatable, Sendable {
        case enqueued
        case coalesced
        case overflowDropped
    }

    private struct EventEntry: Sendable {
        let token: UInt64
        var wireLine: Data
        let coalesceKey: CoalesceKey?
        let subscription: String?
        var seq: UInt64
    }

    private struct OverflowRecord: Equatable, Sendable {
        var dropped: Int
        var lastSeq: UInt64
    }

    var limits: OMGControlSendQueueLimits

    private var priorityQueue: [Data] = []
    private var priorityHead = 0
    private(set) var priorityBytes = 0

    private var eventQueue: [EventEntry] = []
    private var eventHead = 0
    private(set) var eventBytes = 0

    /// Maps a coalesce key to the index in `eventQueue` (only valid while >= `eventHead`).
    private var coalesceIndex: [CoalesceKey: Int] = [:]
    private var nextToken: UInt64 = 1

    /// Pending overflow summaries keyed by subscription ID, emitted in order on recovery.
    private var pendingOverflow: [String: OverflowRecord] = [:]
    private var overflowOrder: [String] = []

    init(limits: OMGControlSendQueueLimits = .default) {
        self.limits = limits
    }

    var priorityCount: Int { priorityQueue.count - priorityHead }
    var eventCount: Int { eventQueue.count - eventHead }
    var isEmpty: Bool { priorityCount == 0 && eventCount == 0 && pendingOverflow.isEmpty }
    var hasPendingOverflow: Bool { !pendingOverflow.isEmpty }

    /// Enqueues a newline-terminated priority frame (response or server request).
    /// Returns `false` if the 32 MiB hard limit would be exceeded (caller should drop connection).
    @discardableResult
    mutating func enqueuePriority(_ wireLine: Data) -> Bool {
        guard priorityBytes + wireLine.count <= limits.maxPriorityBytes else {
            return false
        }
        priorityQueue.append(wireLine)
        priorityBytes += wireLine.count
        return true
    }

    /// Enqueues a newline-terminated event notification frame.
    @discardableResult
    mutating func enqueueEvent(
        _ wireLine: Data,
        subscription: String?,
        seq: UInt64,
        coalesceKey: CoalesceKey?
    ) -> EventEnqueueResult {
        // 1. Coalesce in place when an unsent entry for the same (subscription, topic, objectID) exists.
        if let key = coalesceKey,
           let idx = coalesceIndex[key],
           idx >= eventHead,
           idx < eventQueue.count,
           eventQueue[idx].coalesceKey == key {
            let oldSize = eventQueue[idx].wireLine.count
            let newTotal = eventBytes - oldSize + wireLine.count
            if newTotal <= limits.maxEventBytes || eventCount == 1 {
                eventQueue[idx].wireLine = wireLine
                eventQueue[idx].seq = seq
                eventBytes = newTotal
                return .coalesced
            }
        }

        // 2. If this subscription already has a pending overflow, try to flush its overflow
        //    marker into the queue before appending a newer event so sequence order is preserved.
        if let sub = subscription, let overflow = pendingOverflow[sub] {
            let overflowLine = Self.encodeOverflowLine(
                subscription: sub,
                dropped: overflow.dropped,
                lastSeq: overflow.lastSeq
            )
            if eventCount + 1 <= limits.maxEventFrames,
               eventBytes + overflowLine.count <= limits.maxEventBytes {
                pendingOverflow.removeValue(forKey: sub)
                overflowOrder.removeAll { $0 == sub }
                appendEventEntry(
                    wireLine: overflowLine,
                    subscription: sub,
                    seq: overflow.lastSeq,
                    coalesceKey: nil
                )
            } else {
                recordOverflow(subscription: sub, seq: seq)
                return .overflowDropped
            }
        }

        // 3. Enforce bounded frame count and byte budget.
        guard eventCount + 1 <= limits.maxEventFrames,
              eventBytes + wireLine.count <= limits.maxEventBytes else {
            if let sub = subscription {
                recordOverflow(subscription: sub, seq: seq)
            }
            return .overflowDropped
        }

        appendEventEntry(
            wireLine: wireLine,
            subscription: subscription,
            seq: seq,
            coalesceKey: coalesceKey
        )
        return .enqueued
    }

    /// Returns the next newline-terminated wire frame to write, prioritizing
    /// responses/server requests over events and emitting pending `events.overflow`
    /// notifications once buffered events drain.
    mutating func dequeueNext() -> Data? {
        if priorityHead < priorityQueue.count {
            let line = priorityQueue[priorityHead]
            priorityHead += 1
            priorityBytes -= line.count
            compactPriorityIfNeeded()
            return line
        }

        if eventHead < eventQueue.count {
            let entry = eventQueue[eventHead]
            if let key = entry.coalesceKey, coalesceIndex[key] == eventHead {
                coalesceIndex.removeValue(forKey: key)
            }
            eventHead += 1
            eventBytes -= entry.wireLine.count
            compactEventsIfNeeded()
            return entry.wireLine
        }

        if !overflowOrder.isEmpty {
            let sub = overflowOrder.removeFirst()
            if let record = pendingOverflow.removeValue(forKey: sub) {
                return Self.encodeOverflowLine(
                    subscription: sub,
                    dropped: record.dropped,
                    lastSeq: record.lastSeq
                )
            }
        }

        return nil
    }

    mutating func removeAll() {
        priorityQueue.removeAll(keepingCapacity: false)
        priorityHead = 0
        priorityBytes = 0
        eventQueue.removeAll(keepingCapacity: false)
        eventHead = 0
        eventBytes = 0
        coalesceIndex.removeAll(keepingCapacity: false)
        pendingOverflow.removeAll(keepingCapacity: false)
        overflowOrder.removeAll(keepingCapacity: false)
    }

    private mutating func appendEventEntry(
        wireLine: Data,
        subscription: String?,
        seq: UInt64,
        coalesceKey: CoalesceKey?
    ) {
        let token = nextToken
        nextToken &+= 1
        let idx = eventQueue.count
        eventQueue.append(EventEntry(
            token: token,
            wireLine: wireLine,
            coalesceKey: coalesceKey,
            subscription: subscription,
            seq: seq
        ))
        eventBytes += wireLine.count
        if let coalesceKey {
            coalesceIndex[coalesceKey] = idx
        }
    }

    private mutating func recordOverflow(subscription: String, seq: UInt64) {
        if var existing = pendingOverflow[subscription] {
            existing.dropped += 1
            existing.lastSeq = max(existing.lastSeq, seq)
            pendingOverflow[subscription] = existing
        } else {
            pendingOverflow[subscription] = OverflowRecord(dropped: 1, lastSeq: seq)
            overflowOrder.append(subscription)
        }
    }

    private mutating func compactPriorityIfNeeded() {
        if priorityHead == priorityQueue.count {
            priorityQueue.removeAll(keepingCapacity: priorityQueue.capacity <= 64)
            priorityHead = 0
        } else if priorityHead >= 64 && priorityHead * 2 >= priorityQueue.count {
            priorityQueue.removeFirst(priorityHead)
            priorityHead = 0
        }
    }

    private mutating func compactEventsIfNeeded() {
        if eventHead == eventQueue.count {
            eventQueue.removeAll(keepingCapacity: eventQueue.capacity <= 256)
            eventHead = 0
            coalesceIndex.removeAll(keepingCapacity: false)
        } else if eventHead >= 128 && eventHead * 2 >= eventQueue.count {
            let shift = eventHead
            eventQueue.removeFirst(shift)
            eventHead = 0
            var reindexed: [CoalesceKey: Int] = [:]
            reindexed.reserveCapacity(coalesceIndex.count)
            for (key, oldIdx) in coalesceIndex where oldIdx >= shift {
                reindexed[key] = oldIdx - shift
            }
            coalesceIndex = reindexed
        }
    }

    static func encodeOverflowLine(subscription: String, dropped: Int, lastSeq: UInt64) -> Data {
        let params = OMGControlEventsOverflowParams(
            subscription: subscription,
            dropped: dropped,
            lastSeq: lastSeq
        )
        let jsonParams = (try? OMGControlJSON.from(params)) ?? .object([
            "subscription": .string(subscription),
            "dropped": .int(dropped),
            "last_seq": .int(Int(clamping: lastSeq)),
        ])
        let notification = OMGControlNotification(method: "events.overflow", params: jsonParams)
        if let frame = try? notification.frame() {
            return frame + Data([0x0A])
        }
        return Data(
            "{\"jsonrpc\":\"2.0\",\"method\":\"events.overflow\",\"params\":{\"dropped\":\(dropped),\"last_seq\":\(lastSeq),\"subscription\":\"\(subscription)\"}}\n".utf8
        )
    }
}
