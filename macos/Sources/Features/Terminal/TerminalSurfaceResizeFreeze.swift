import AppKit

extension TerminalSurfaceResizeInteraction {
    static let postResizeCommitFreezeDuration: TimeInterval = 0.300

    /// Acquires a bounded post-resize render-freeze lease on every surface in
    /// `window` that requires committed dock/layout resizes, returning the
    /// `(surface, token)` pairs so callers can renew or release them explicitly.
    @MainActor
    static func acquirePostResizeRenderFreezeTokens(
        in window: NSWindow?,
        timeout: TimeInterval = postResizeCommitFreezeDuration,
        releaseOnPostResizeSettle: Bool = true
    ) -> [(surface: Ghostty.SurfaceView, token: UUID)] {
        acquirePostResizeRenderFreezeTokens(
            in: window?.contentView,
            timeout: timeout,
            releaseOnPostResizeSettle: releaseOnPostResizeSettle
        )
    }

    @MainActor
    static func acquirePostResizeRenderFreezeTokens(
        in rootView: NSView?,
        timeout: TimeInterval = postResizeCommitFreezeDuration,
        releaseOnPostResizeSettle: Bool = true
    ) -> [(surface: Ghostty.SurfaceView, token: UUID)] {
        guard let rootView else { return [] }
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
        visit(rootView)
        return acquired
    }

    @MainActor
    static func renewPostResizeRenderFreezeTokens(
        _ tokens: [(surface: Ghostty.SurfaceView, token: UUID)],
        in window: NSWindow? = nil,
        timeout: TimeInterval = 0.50,
        releaseOnPostResizeSettle: Bool = false
    ) -> [(surface: Ghostty.SurfaceView, token: UUID)] {
        var renewed: [(surface: Ghostty.SurfaceView, token: UUID)] = []
        var coveredSurfaces = Set<ObjectIdentifier>()
        for entry in tokens {
            let token = entry.surface.renewOrAcquireRenderFreeze(
                entry.token,
                timeout: timeout,
                releaseOnPostResizeSettle: releaseOnPostResizeSettle
            )
            renewed.append((entry.surface, token))
            coveredSurfaces.insert(ObjectIdentifier(entry.surface))
        }
        if let contentView = window?.contentView {
            func visit(_ view: NSView) {
                if let surface = view as? Ghostty.SurfaceView {
                    let id = ObjectIdentifier(surface)
                    if surface.requiresCommittedDockResize, !coveredSurfaces.contains(id) {
                        let token = surface.acquireRenderFreeze(
                            timeout: timeout,
                            releaseOnPostResizeSettle: releaseOnPostResizeSettle
                        )
                        renewed.append((surface, token))
                        coveredSurfaces.insert(id)
                    }
                    return
                }
                for subview in view.subviews {
                    visit(subview)
                }
            }
            visit(contentView)
        }
        return renewed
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
