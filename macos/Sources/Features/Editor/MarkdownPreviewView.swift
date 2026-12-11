import AppKit
import SwiftUI
import UniformTypeIdentifiers
import WebKit

/// The bundled renderer shares one filesystem boundary with the native editor.
struct MarkdownPreviewView: NSViewRepresentable {
    @Binding var text: String
    let fileURL: URL?
    var isRemote: Bool = false
    var filesystem: (any WorkspaceFilesystem)?
    let terminalBackground: NSColor
    let foregroundColor: NSColor
    var isActive = true
    var isSurfaceFocused: () -> Bool = { true }
    var keymap: EditorKeymap = .idea
    var onFocus: () -> Void = {}
    var onSave: () -> Void = {}
    var onSaveAll: () -> Void = {}
    var onHide: () -> Void = {}
    var onCommand: ((EditorAction) -> Bool)?
    var onOpenLink: (String) -> Void = { _ in }

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeNSView(context: Context) -> MarkdownPreviewWebView {
        let configuration = WKWebViewConfiguration()
        configuration.processPool = OMGWebViewProcessPool.shared
        configuration.websiteDataStore = .nonPersistent()
        configuration.setURLSchemeHandler(context.coordinator.resources, forURLScheme: "omg-markdown")
        configuration.setURLSchemeHandler(context.coordinator.resources, forURLScheme: "omg-markdown-image")
        configuration.userContentController.add(context.coordinator, name: "markdownPreview")
        let view = MarkdownPreviewWebView(frame: .zero, configuration: configuration)
        view.applyThemeAndTransparency(terminalBackground: terminalBackground)
        view.navigationDelegate = context.coordinator
        context.coordinator.webView = view
        EditorCommandRouter.shared.register(owner: context.coordinator) { [weak coordinator = context.coordinator] event in
            coordinator?.handleKey(event) ?? false
        }
        context.coordinator.update(self)
        view.load(URLRequest(url: URL(string: "omg-markdown://bundle/template.html")!))
        return view
    }

    func updateNSView(_ view: MarkdownPreviewWebView, context: Context) {
        view.applyThemeAndTransparency(terminalBackground: terminalBackground)
        context.coordinator.update(self)
    }

    static func dismantleNSView(_ view: MarkdownPreviewWebView, coordinator: Coordinator) {
        EditorCommandRouter.shared.unregister(owner: coordinator)
        coordinator.renderTask?.cancel()
        coordinator.resources.cancelAll()
        view.stopLoading()
        view.navigationDelegate = nil
        view.configuration.userContentController.removeScriptMessageHandler(forName: "markdownPreview")
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
        let resources = MarkdownPreviewResources()
        weak var webView: MarkdownPreviewWebView?
        var renderTask: Task<Void, Never>?
        private var ready = false
        private var hasRenderedOnce = false
        private var payload: String?
        private var renderedPayload: String?
        private var payloadText: String?
        private var binding: Binding<String>?
        private var isActive = false
        private var isSurfaceFocused: () -> Bool = { true }
        private var keymap: EditorKeymap = .idea
        private var onFocus: () -> Void = {}
        private var onSave: () -> Void = {}
        private var onSaveAll: () -> Void = {}
        private var onHide: () -> Void = {}
        private var onCommand: ((EditorAction) -> Bool)?
        private var onOpenLink: (String) -> Void = { _ in }

        func update(_ preview: MarkdownPreviewView) {
            let becameActive = preview.isActive && !isActive
            binding = preview.$text
            isActive = preview.isActive
            isSurfaceFocused = preview.isSurfaceFocused
            keymap = preview.keymap
            onFocus = preview.onFocus
            onSave = preview.onSave
            onSaveAll = preview.onSaveAll
            onHide = preview.onHide
            onCommand = preview.onCommand
            onOpenLink = preview.onOpenLink
            let directory = preview.fileURL?.deletingLastPathComponent()
                ?? URL(fileURLWithPath: NSTemporaryDirectory())
            resources.documentDirectory = directory.path
            // Never fall back to the local host for a disconnected SSH document.
            resources.filesystem = preview.filesystem ?? (preview.isRemote
                ? nil : LocalWorkspaceFilesystem(workingDirectory: directory.path))
            let background = preview.terminalBackground.usingColorSpace(.deviceRGB) ?? .black
            let luminance = 0.2126 * background.redComponent
                + 0.7152 * background.greenComponent + 0.0722 * background.blueComponent
            let value: [String: Any] = [
                "text": preview.text,
                "options": [
                    "baseURL": MarkdownPreviewResources.imageBaseURL(directory: directory).absoluteString,
                    "theme": luminance < 0.5 ? "dark" : "light",
                    // The host already paints the shared terminal backdrop.
                    "background": "transparent",
                    "foreground": Self.cssColor(preview.foregroundColor),
                    "editable": preview.isActive,
                    "language": SettingsStrings(language: OhMyGhosttySettings.shared.language).languageCode,
                ],
            ]
            guard let data = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]),
                  let nextPayload = String(data: data, encoding: .utf8) else { return }
            if nextPayload == payload {
                if becameActive, renderedPayload != nextPayload {
                    scheduleRender(immediate: true)
                }
                return
            }
            payload = nextPayload
            payloadText = preview.text
            scheduleRender(immediate: becameActive)
        }

        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.frameInfo.isMainFrame,
                  let body = message.body as? [String: String] else { return }
            switch body["type"] {
            case "ready":
                ready = true
                scheduleRender()
            case "focus":
                if isActive { onFocus() }
            case "copy":
                if let copied = body["text"], !copied.isEmpty {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(copied, forType: .string)
                }
            case "openLink":
                if isActive, let href = body["href"], !href.isEmpty {
                    onFocus()
                    onOpenLink(href)
                }
            case "edit":
                guard isActive, let binding, let base = body["baseText"], let updated = body["text"],
                      MarkdownPreviewEdit.canApply(current: binding.wrappedValue, base: base, updated: updated) else {
                    scheduleRender()
                    return
                }
                binding.wrappedValue = updated
            default:
                break
            }
        }

        func handleKey(_ event: NSEvent) -> Bool {
            guard isActive, let webView, webView.window != nil, event.window === webView.window,
                  !webView.isHiddenOrHasHiddenAncestor else { return false }
            let responder = webView.window?.firstResponder
            let isFocusedInWebView = responder === webView
                || (responder as? NSView)?.isDescendant(of: webView) == true
            let mods = event.modifierFlags.intersection([.command, .option, .control, .shift])

            if !isFocusedInWebView {
                guard isSurfaceFocused() else { return false }
                let externalTextInputFocused = (responder as? NSText) != nil
                    && (responder as? NSView)?.isDescendant(of: webView) != true
                guard !externalTextInputFocused else { return false }
                if event.keyCode == 53, mods == .shift {
                    onHide()
                    return true
                }
                guard let action = keymap.action(for: event) else { return false }
                switch action {
                case .close, .open, .nextDocument, .previousDocument:
                    return onCommand?(action) ?? false
                case .hide:
                    onHide()
                    return true
                default:
                    return false
                }
            }

            if event.keyCode == 53, mods == .shift {
                onHide()
                return true
            }
            let key = event.charactersIgnoringModifiers?.lowercased()
            if mods == .command, key == "c" {
                webView.evaluateJavaScript("""
                (() => { const e = document.activeElement;
                    return e && (e.tagName === 'TEXTAREA' || e.tagName === 'INPUT')
                        ? e.value.slice(e.selectionStart, e.selectionEnd)
                        : (window.getSelectedMarkdownText ? window.getSelectedMarkdownText() : window.getSelection().toString()); })()
                """) { value, _ in
                    guard let text = value as? String, !text.isEmpty else { return }
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(text, forType: .string)
                }
                return true
            }
            if mods == .command, key == "a" {
                webView.evaluateJavaScript("window.selectAllMarkdown ? window.selectAllMarkdown() : document.execCommand('selectAll')", completionHandler: nil)
                return true
            }
            if key == "s", mods == .command || mods == [.command, .option] || mods == [.command, .shift] {
                let saveAll = mods.contains(.option) || mods.contains(.shift)
                let base = binding?.wrappedValue
                webView.callAsyncJavaScript("return window.getMarkdown ? await window.getMarkdown() : null;",
                                            arguments: [:], in: nil, in: .page) { [weak self] result in
                    guard let self, self.isActive else { return }
                    if case .success(let text as String) = result, let binding = self.binding,
                       let base, MarkdownPreviewEdit.canApply(current: binding.wrappedValue, base: base, updated: text) {
                        binding.wrappedValue = text
                    }
                    if saveAll { self.onSaveAll() } else { self.onSave() }
                }
                return true
            }
            if let action = keymap.action(for: event) {
                switch action {
                case .close, .open, .nextDocument, .previousDocument:
                    return onCommand?(action) ?? false
                case .hide:
                    onHide()
                    return true
                default:
                    break
                }
            }
            return false
        }

        private func scheduleRender(immediate: Bool = false) {
            renderTask?.cancel()
            guard ready, let payload else { return }
            if !hasRenderedOnce || immediate {
                hasRenderedOnce = true
                renderedPayload = payload
                webView?.enforceTransparentBackground()
                webView?.evaluateJavaScript(
                    "(() => { const p = \(payload); window.renderMarkdown(p.text, p.options); })();",
                    completionHandler: nil
                )
                return
            }
            let text = payloadText
            renderTask = Task { [weak self] in
                // Coalesce autosave/editor updates while typing.
                try? await Task.sleep(nanoseconds: 80_000_000)
                guard !Task.isCancelled, let self else { return }
                guard self.binding?.wrappedValue == text else { return }
                self.renderedPayload = payload
                self.webView?.enforceTransparentBackground()
                _ = try? await self.webView?.evaluateJavaScript(
                    "(() => { const p = \(payload); window.renderMarkdown(p.text, p.options); })();"
                )
            }
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            (webView as? MarkdownPreviewWebView)?.enforceTransparentBackground()
        }

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                     decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            guard let url = action.request.url else { decisionHandler(.cancel); return }
            if url.scheme == "omg-markdown", url.host == "bundle", url.path == "/template.html" {
                decisionHandler(.allow)
                return
            }
            decisionHandler(.cancel)
            if action.navigationType == .linkActivated,
               ["https", "http", "mailto"].contains(url.scheme?.lowercased() ?? "") {
                NSWorkspace.shared.open(url)
            }
        }

        private static func cssColor(_ color: NSColor, alpha: Double? = nil) -> String {
            let rgb = color.usingColorSpace(.deviceRGB) ?? .white
            return "rgba(\(Int(rgb.redComponent * 255)),\(Int(rgb.greenComponent * 255)),"
                + "\(Int(rgb.blueComponent * 255)),\(alpha ?? Double(rgb.alphaComponent)))"
        }
    }
}

enum MarkdownPreviewEdit {
    static func canApply(current: String, base: String, updated: String) -> Bool {
        current == base && updated.utf8.count <= 10 * 1_024 * 1_024 && !updated.contains("\0")
    }
}

final class MarkdownPreviewWebView: WKWebView {
    override var mouseDownCanMoveWindow: Bool { false }
    override var isOpaque: Bool { false }

    override init(frame: CGRect, configuration: WKWebViewConfiguration) {
        super.init(frame: frame, configuration: configuration)
        enforceTransparentBackground()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        enforceTransparentBackground()
    }

    override func layout() {
        super.layout()
        enforceTransparentBackground()
    }

    override func updateLayer() {
        super.updateLayer()
        layer?.backgroundColor = nil
        layer?.isOpaque = false
    }

    func applyThemeAndTransparency(terminalBackground: NSColor) {
        let rgb = terminalBackground.usingColorSpace(.deviceRGB) ?? .black
        let luminance = 0.2126 * rgb.redComponent + 0.7152 * rgb.greenComponent + 0.0722 * rgb.blueComponent
        let targetName: NSAppearance.Name = luminance < 0.5 ? .darkAqua : .aqua
        if appearance?.name != targetName {
            appearance = NSAppearance(named: targetName)
        }
        enforceTransparentBackground()
    }

    /// Ensures WKWebView and any internal AppKit scroll/clip views never paint
    /// an opaque background over EditorBackdrop's shared translucent surface.
    func enforceTransparentBackground() {
        setValue(false, forKey: "drawsBackground")
        underPageBackgroundColor = .clear
        if let layer {
            layer.backgroundColor = nil
            layer.isOpaque = false
        }
        Self.clearSubviewBackgrounds(in: self)
    }

    private static func clearSubviewBackgrounds(in root: NSView) {
        for subview in root.subviews {
            if let scroll = subview as? NSScrollView {
                scroll.drawsBackground = false
                scroll.backgroundColor = .clear
                scroll.layer?.backgroundColor = nil
            } else if let clip = subview as? NSClipView {
                clip.drawsBackground = false
                clip.backgroundColor = .clear
                clip.layer?.backgroundColor = nil
            }
            clearSubviewBackgrounds(in: subview)
        }
    }

    static func ownsResponder(_ responder: NSResponder?) -> Bool {
        var view = responder as? NSView
        while let current = view {
            if current is MarkdownPreviewWebView { return true }
            view = current.superview
        }
        return false
    }
}

/// Web content can request bundled assets and images, never arbitrary document scripts.
@MainActor
final class MarkdownPreviewResources: NSObject, WKURLSchemeHandler {
    var filesystem: (any WorkspaceFilesystem)?
    var documentDirectory: String?
    private var tasks: [ObjectIdentifier: Task<Void, Never>] = [:]

    static func imageBaseURL(directory: URL) -> URL {
        var components = URLComponents()
        components.scheme = "omg-markdown-image"
        components.host = "document"
        components.path = directory.path.hasSuffix("/") ? directory.path : directory.path + "/"
        return components.url!
    }

    static func imageMIMEType(for url: URL) -> String? {
        guard url.scheme == "omg-markdown-image", url.host == "document",
              let type = UTType(filenameExtension: url.pathExtension), type.conforms(to: .image) else { return nil }
        return type.preferredMIMEType
    }

    nonisolated static func normalizePOSIXPath(_ rawPath: String) -> String? {
        guard !rawPath.isEmpty,
              rawPath.hasPrefix("/"),
              !rawPath.contains("\0"),
              !rawPath.contains("\n"),
              !rawPath.contains("\r") else {
            return nil
        }
        var stack: [String] = []
        for component in rawPath.split(separator: "/", omittingEmptySubsequences: true) {
            if component == "." {
                continue
            }
            if component == ".." {
                guard !stack.isEmpty else { return nil }
                stack.removeLast()
                continue
            }
            stack.append(String(component))
        }
        return stack.isEmpty ? "/" : "/" + stack.joined(separator: "/")
    }

    nonisolated static func canonicalLocalPath(_ rawPath: String) -> String? {
        guard !rawPath.isEmpty,
              rawPath.hasPrefix("/"),
              !rawPath.contains("\0"),
              !rawPath.contains("\n"),
              !rawPath.contains("\r") else {
            return nil
        }
        if let resolvedPtr = Darwin.realpath(rawPath, nil) {
            defer { Darwin.free(resolvedPtr) }
            return String(cString: resolvedPtr)
        }
        guard let normalized = normalizePOSIXPath(rawPath) else { return nil }
        if let resolvedPtr = Darwin.realpath(normalized, nil) {
            defer { Darwin.free(resolvedPtr) }
            return String(cString: resolvedPtr)
        }
        var current = normalized
        var trailing: [String] = []
        while current != "/" && !current.isEmpty {
            let leaf = (current as NSString).lastPathComponent
            guard !leaf.isEmpty, leaf != ".", leaf != ".." else { return nil }
            trailing.append(leaf)
            let parent = (current as NSString).deletingLastPathComponent
            current = parent.isEmpty ? "/" : parent
            if let resolvedPtr = Darwin.realpath(current, nil) {
                defer { Darwin.free(resolvedPtr) }
                let base = String(cString: resolvedPtr)
                let suffix = trailing.reversed().joined(separator: "/")
                return base == "/" ? "/" + suffix : base + "/" + suffix
            }
        }
        return normalized
    }

    nonisolated private static func isWithinOrEqual(_ path: String, root: String) -> Bool {
        guard root != "/" else { return false }
        return path == root || path.hasPrefix(root + "/")
    }

    nonisolated private static func isStrictlyWithin(_ path: String, root: String) -> Bool {
        guard root != "/" else { return false }
        return path.hasPrefix(root + "/")
    }

    nonisolated static func effectiveAllowedRoot(
        kind: WorkspaceDescriptor.Kind,
        workspaceRoot: String,
        documentDirectory: String?
    ) -> String? {
        switch kind {
        case .local:
            let canonicalWorkspace = (workspaceRoot.isEmpty || workspaceRoot == "/")
                ? nil
                : canonicalLocalPath(workspaceRoot)
            let canonicalDoc = documentDirectory.flatMap { raw in
                (raw.isEmpty || raw == "/") ? nil : canonicalLocalPath(raw)
            }
            let validWorkspace = canonicalWorkspace.flatMap { $0 == "/" ? nil : $0 }
            let validDoc = canonicalDoc.flatMap { $0 == "/" ? nil : $0 }
            if let validWorkspace, let validDoc {
                return isWithinOrEqual(validDoc, under: validWorkspace) ? validWorkspace : validDoc
            }
            return validDoc ?? validWorkspace
        case .ssh:
            let normalizedWorkspace = (workspaceRoot.isEmpty || workspaceRoot == "/")
                ? nil
                : normalizePOSIXPath(workspaceRoot)
            let normalizedDoc = documentDirectory.flatMap { raw in
                (raw.isEmpty || raw == "/") ? nil : normalizePOSIXPath(raw)
            }
            let validWorkspace = normalizedWorkspace.flatMap { $0 == "/" ? nil : $0 }
            let validDoc = normalizedDoc.flatMap { $0 == "/" ? nil : $0 }
            if let validWorkspace, let validDoc {
                return isWithinOrEqual(validDoc, under: validWorkspace) ? validWorkspace : validDoc
            }
            return validDoc ?? validWorkspace
        }
    }

    nonisolated private static func isWithinOrEqual(_ path: String, under root: String) -> Bool {
        isWithinOrEqual(path, root: root)
    }

    nonisolated static func resolveAllowedImagePath(
        for url: URL,
        rawRequestString: String? = nil,
        filesystem: any WorkspaceFilesystem,
        documentDirectory: String?
    ) async -> String? {
        guard url.scheme == "omg-markdown-image",
              url.host == "document",
              url.user == nil,
              url.password == nil,
              url.port == nil else {
            return nil
        }
        let raw = (rawRequestString ?? url.absoluteString).lowercased()
        if raw.contains("%00") || raw.contains("\0") || raw.contains("%0a") || raw.contains("%0d") {
            return nil
        }
        guard let allowedRoot = effectiveAllowedRoot(
            kind: filesystem.descriptor.kind,
            workspaceRoot: filesystem.descriptor.workingDirectory,
            documentDirectory: documentDirectory
        ) else {
            return nil
        }

        switch filesystem.descriptor.kind {
        case .local:
            guard let resolved = canonicalLocalPath(url.path),
                  isStrictlyWithin(resolved, root: allowedRoot) else {
                return nil
            }
            return resolved
        case .ssh:
            guard let normalized = normalizePOSIXPath(url.path),
                  isStrictlyWithin(normalized, root: allowedRoot) else {
                return nil
            }
            if let sshFilesystem = filesystem as? SSHWorkspaceFilesystem {
                guard let remoteResolved = await sshFilesystem.resolveCanonicalPath(at: normalized),
                      let canonicalNormalized = normalizePOSIXPath(remoteResolved) else {
                    return nil
                }
                if isStrictlyWithin(canonicalNormalized, root: allowedRoot) {
                    return canonicalNormalized
                }
                if let remoteRoot = await sshFilesystem.resolveCanonicalPath(at: allowedRoot),
                   let canonicalRoot = normalizePOSIXPath(remoteRoot),
                   isStrictlyWithin(canonicalNormalized, root: canonicalRoot) {
                    return canonicalNormalized
                }
                return nil
            }
            return normalized
        }
    }

    private static func respondForbidden(_ urlSchemeTask: any WKURLSchemeTask, url: URL) {
        if let response = HTTPURLResponse(
            url: url,
            statusCode: 403,
            httpVersion: "HTTP/1.1",
            headerFields: [
                "Content-Type": "text/plain; charset=utf-8",
                "Cache-Control": "no-store",
            ]
        ) {
            urlSchemeTask.didReceive(response)
            urlSchemeTask.didFinish()
        } else {
            urlSchemeTask.didFailWithError(URLError(.noPermissionsToReadFile))
        }
    }

    func webView(_ webView: WKWebView, start urlSchemeTask: any WKURLSchemeTask) {
        let id = ObjectIdentifier(urlSchemeTask)
        let filesystem = filesystem
        let documentDirectory = documentDirectory
        let rawRequestString = urlSchemeTask.request.url?.absoluteString
        tasks[id] = Task { [weak self] in
            do {
                guard let url = urlSchemeTask.request.url else { throw URLError(.badURL) }
                let data: Data
                let mimeType: String
                if url.scheme == "omg-markdown", url.host == "bundle" {
                    guard let rawRoot = Bundle.main.url(forResource: "MarkdownPreview", withExtension: nil) else {
                        throw URLError(.fileDoesNotExist)
                    }
                    let root = rawRoot.resolvingSymlinksInPath().standardizedFileURL
                    let file = root.appendingPathComponent(url.path).resolvingSymlinksInPath().standardizedFileURL
                    guard file.path.hasPrefix(root.path + "/") else {
                        guard !Task.isCancelled else { return }
                        Self.respondForbidden(urlSchemeTask, url: url)
                        self?.tasks.removeValue(forKey: id)
                        return
                    }
                    data = try await Task.detached(priority: .utility) { try Data(contentsOf: file) }.value
                    mimeType = UTType(filenameExtension: file.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
                } else {
                    guard let imageType = Self.imageMIMEType(for: url), let filesystem else {
                        throw URLError(.unsupportedURL)
                    }
                    guard let allowedPath = await Self.resolveAllowedImagePath(
                        for: url,
                        rawRequestString: rawRequestString,
                        filesystem: filesystem,
                        documentDirectory: documentDirectory
                    ) else {
                        guard !Task.isCancelled else { return }
                        Self.respondForbidden(urlSchemeTask, url: url)
                        self?.tasks.removeValue(forKey: id)
                        return
                    }
                    mimeType = imageType
                    data = try await filesystem.readFile(at: allowedPath)
                }
                guard !Task.isCancelled else { return }
                if let response = HTTPURLResponse(
                    url: url,
                    statusCode: 200,
                    httpVersion: "HTTP/1.1",
                    headerFields: [
                        "Content-Type": mimeType,
                        "Content-Length": "\(data.count)",
                    ]
                ) {
                    urlSchemeTask.didReceive(response)
                } else {
                    urlSchemeTask.didReceive(URLResponse(url: url, mimeType: mimeType,
                        expectedContentLength: data.count, textEncodingName: nil))
                }
                urlSchemeTask.didReceive(data)
                urlSchemeTask.didFinish()
            } catch {
                if !Task.isCancelled { urlSchemeTask.didFailWithError(error) }
            }
            self?.tasks.removeValue(forKey: id)
        }
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: any WKURLSchemeTask) {
        tasks.removeValue(forKey: ObjectIdentifier(urlSchemeTask))?.cancel()
    }

    func cancelAll() {
        tasks.values.forEach { $0.cancel() }
        tasks.removeAll()
    }
}
