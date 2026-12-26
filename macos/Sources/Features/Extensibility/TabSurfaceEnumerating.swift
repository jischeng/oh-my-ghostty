import Foundation

/// Fork-owned protocol exposing all terminal surfaces belonging to a Tab:
/// both the Base `SplitTree<Ghostty.SurfaceView>` and any floating Layer
/// terminal blocks managed by `TabLayerStack` (Section 11.5).
///
/// Control plane `pane.list`, Agent status aggregation, title resolution,
/// close confirmation, and Secure Input checks enumerate through this protocol
/// so Layer terminals are first-class citizens without modifying `SplitTree`.
@MainActor
protocol TabSurfaceEnumerating: AnyObject {
    var baseSurfaces: [Ghostty.SurfaceView] { get }
    var layerSurfaces: [Ghostty.SurfaceView] { get }
    var allTabSurfaces: [Ghostty.SurfaceView] { get }
    func containsTabSurface(_ surface: Ghostty.SurfaceView) -> Bool
    func tabSurface(id: UUID) -> Ghostty.SurfaceView?
}

extension TabSurfaceEnumerating {
    var allTabSurfaces: [Ghostty.SurfaceView] {
        let layers = layerSurfaces
        guard !layers.isEmpty else { return baseSurfaces }
        var seen: Set<UUID> = []
        var result: [Ghostty.SurfaceView] = []
        result.reserveCapacity(baseSurfaces.count + layers.count)
        for surface in baseSurfaces where seen.insert(surface.id).inserted {
            result.append(surface)
        }
        for surface in layers where seen.insert(surface.id).inserted {
            result.append(surface)
        }
        return result
    }

    func containsTabSurface(_ surface: Ghostty.SurfaceView) -> Bool {
        if baseSurfaces.contains(where: { $0 === surface }) {
            return true
        }
        return layerSurfaces.contains(where: { $0 === surface })
    }

    func tabSurface(id: UUID) -> Ghostty.SurfaceView? {
        if let base = baseSurfaces.first(where: { $0.id == id }) {
            return base
        }
        return layerSurfaces.first(where: { $0.id == id })
    }
}

extension TerminalController: TabSurfaceEnumerating {
    var baseSurfaces: [Ghostty.SurfaceView] {
        Array(surfaceTree)
    }

    var layerSurfaces: [Ghostty.SurfaceView] {
        tabLayerStack.allTerminalSurfaces
    }
}
