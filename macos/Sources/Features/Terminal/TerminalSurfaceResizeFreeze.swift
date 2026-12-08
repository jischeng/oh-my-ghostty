import AppKit

extension TerminalSurfaceResizeInteraction {
    static let postResizeCommitFreezeDuration: TimeInterval = 0.220

    /// Acquires a bounded post-resize render-freeze lease on every surface in
    /// `window` that requires committed dock/layout resizes, returning the
    /// `(surface, token)` pairs so callers can renew or release them explicitly.
    @MainActor
    static func acquirePostResizeRenderFreezeTokens(
        in window: NSWindow?,
        timeout: TimeInterval = postResizeCommitFreezeDuration,
        releaseOnPostResizeSettle: Bool = true
    ) -> [(surface: Ghostty.SurfaceView, token: UUID)] {
        guard let contentView = window?.contentView else { return [] }
        var acquired: [(surface: Ghostty.SurfaceView, token: UUID)] = []
        func visit(_ view: NSView) {
            if let surface = view as? Ghostty.SurfaceView {
                if surface.requiresCommittedDockResize {
                    let token = surface.acquireRenderFreeze(
                        timeout: timeout,
                        releaseOnPostResizeSettle: releaseOnPostResizeSettle
                    )
                    acquired.append((surface, token))
                }
                return
            }
            for subview in view.subviews {
                visit(subview)
            }
        }
        visit(contentView)
        return acquired
    }

    @MainActor
    static func renewPostResizeRenderFreezeTokens(
        _ tokens: [(surface: Ghostty.SurfaceView, token: UUID)],
        timeout: TimeInterval = 0.50,
        releaseOnPostResizeSettle: Bool = false
    ) -> [(surface: Ghostty.SurfaceView, token: UUID)] {
        tokens.map { entry in
            let token = entry.surface.renewOrAcquireRenderFreeze(
                entry.token,
                timeout: timeout,
                releaseOnPostResizeSettle: releaseOnPostResizeSettle
            )
            return (entry.surface, token)
        }
    }

    @MainActor
    static func releasePostResizeRenderFreezeTokens(
        _ tokens: [(surface: Ghostty.SurfaceView, token: UUID)]
    ) {
        for entry in tokens {
            entry.surface.releaseRenderFreeze(entry.token)
        }
    }

    /// Acquires a bounded post-resize render-freeze lease on every surface in
    /// `window` that requires committed dock/layout resizes so the old frame
    /// stays on screen until the child PTY redraws (or the fallback timer fires).
    @MainActor
    @discardableResult
    static func acquirePostResizeRenderFreeze(
        in window: NSWindow?,
        timeout: TimeInterval = postResizeCommitFreezeDuration
    ) -> Int {
        guard let contentView = window?.contentView else { return 0 }
        return acquirePostResizeRenderFreeze(in: contentView, timeout: timeout)
    }

    /// Acquires a bounded post-resize render-freeze lease on every
    /// `requiresCommittedDockResize` surface within `rootView`'s subtree.
    @MainActor
    @discardableResult
    static func acquirePostResizeRenderFreeze(
        in rootView: NSView?,
        timeout: TimeInterval = postResizeCommitFreezeDuration
    ) -> Int {
        guard let rootView else { return 0 }
        var count = 0
        func visit(_ view: NSView) {
            if let surface = view as? Ghostty.SurfaceView {
                if surface.requiresCommittedDockResize {
                    surface.acquireRenderFreeze(timeout: timeout)
                    count += 1
                }
                return
            }
            for subview in view.subviews {
                visit(subview)
            }
        }
        visit(rootView)
        return count
    }

    /// Acquires a bounded post-resize render-freeze lease on every
    /// `requiresCommittedDockResize` surface in `tree`.
    @MainActor
    @discardableResult
    static func acquirePostResizeRenderFreeze(
        in tree: SplitTree<Ghostty.SurfaceView>,
        timeout: TimeInterval = postResizeCommitFreezeDuration
    ) -> Int {
        var count = 0
        for surface in tree where surface.requiresCommittedDockResize {
            surface.acquireRenderFreeze(timeout: timeout)
            count += 1
        }
        return count
    }
}
