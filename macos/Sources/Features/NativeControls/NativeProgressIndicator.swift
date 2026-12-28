import AppKit

/// Loading intent survives pane caching; animation only belongs to a visible
/// window. A timer avoids one blocking AppKit animation worker per loading row.
final class NativeProgressIndicator: NSProgressIndicator {
    private(set) var animationRequested = false
    private(set) var animationIsRunning = false
    private var observations: [NSObjectProtocol] = []
    private var workspaceObservation: NSObjectProtocol?

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        usesThreadedAnimation = false
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }
    deinit {
        observations.forEach(NotificationCenter.default.removeObserver)
        if let workspaceObservation {
            NSWorkspace.shared.notificationCenter.removeObserver(workspaceObservation)
        }
    }

    func setAnimating(_ requested: Bool) {
        if animationRequested != requested {
            animationRequested = requested
            updateWindowObservations()
        }
        reconcileAnimation()
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        guard animationRequested else { return }
        updateWindowObservations()
        reconcileAnimation()
    }

    private func updateWindowObservations() {
        observations.forEach(NotificationCenter.default.removeObserver)
        observations.removeAll()
        if let workspaceObservation {
            NSWorkspace.shared.notificationCenter.removeObserver(workspaceObservation)
            self.workspaceObservation = nil
        }
        if animationRequested, let window {
            observations.append(NotificationCenter.default.addObserver(
                forName: NSWindow.didChangeOcclusionStateNotification, object: window, queue: .main
            ) { [weak self] _ in
                MainActor.assumeIsolated { self?.reconcileAnimation() }
            })
            observations.append(NotificationCenter.default.addObserver(
                forName: NSWindow.willCloseNotification, object: window, queue: .main
            ) { [weak self] _ in
                MainActor.assumeIsolated { self?.setRunning(false) }
            })
            for name in [
                MissionControlPresentationMonitor.didChangeNotification,
                MissionControlPresentationMonitor.windowSpaceOrStateDidSettleNotification,
            ] {
                observations.append(NotificationCenter.default.addObserver(
                    forName: name, object: nil, queue: .main
                ) { [weak self] _ in
                    MainActor.assumeIsolated { self?.reconcileAnimation() }
                })
            }
            workspaceObservation = NSWorkspace.shared.notificationCenter.addObserver(
                forName: NSWorkspace.activeSpaceDidChangeNotification, object: nil, queue: .main
            ) { [weak self] _ in
                MainActor.assumeIsolated { self?.reconcileAnimation() }
            }
        }
    }

    override func viewDidMoveToSuperview() {
        super.viewDidMoveToSuperview()
        reconcileAnimation()
    }

    override func viewDidHide() {
        super.viewDidHide()
        setRunning(false)
    }

    override func viewDidUnhide() {
        super.viewDidUnhide()
        reconcileAnimation()
    }

    private func reconcileAnimation() {
        guard animationRequested, !isHiddenOrHasHiddenAncestor, let window,
              window.isVisible, !window.isMiniaturized, window.occlusionState.contains(.visible) else {
            setRunning(false)
            return
        }
        setRunning(!MissionControlPresentationMonitor.shared.shouldSuppressBehindWindowBlur(for: window))
    }

    private func setRunning(_ running: Bool) {
        guard animationIsRunning != running else { return }
        animationIsRunning = running
        if running { super.startAnimation(nil) } else { super.stopAnimation(nil) }
    }
}
