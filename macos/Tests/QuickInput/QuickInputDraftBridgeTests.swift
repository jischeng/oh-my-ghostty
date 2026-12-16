import AppKit
import Darwin
import Foundation
import Testing
@testable import Ghostty

@Suite(.serialized) @MainActor
struct QuickInputDraftBridgeTests {
    @Test func codexCompletionWaitsForDraftImportThenSendsQueuedTextOnce() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let script = root.appendingPathComponent("codex")
        let ready = root.appendingPathComponent("ready")
        let received = root.appendingPathComponent("received")
        try """
        import os, pathlib, tty
        tty.setraw(0)
        pathlib.Path(\(String(reflecting: ready.path))).write_text("ready")
        data = b""
        while True:
            value = os.read(0, 1)
            if not value: break
            data += value
            if value == b"\\r":
                destination = pathlib.Path(\(String(reflecting: received.path)))
                temporary = destination.with_suffix(".tmp")
                temporary.write_bytes(data)
                os.replace(temporary, destination)
        """.write(to: script, atomically: true, encoding: .utf8)
        let settings = OhMyGhosttySettings.shared
        let enabled = settings.agentStatusHooksEnabled
        settings.agentStatusHooksEnabled = true
        defer { settings.agentStatusHooksEnabled = enabled }
        let native = try #require(NSApp.delegate as? AppDelegate).ghostty
        let python = try #require(LocalPythonInterpreter.cached())
        var config = Ghostty.SurfaceConfiguration()
        config.command = Ghostty.Shell.quote(python.executablePath) + " " + Ghostty.Shell.quote(script.path)
        let controller = TerminalController(native, withBaseConfig: config)
        _ = controller.window
        defer {
            controller.quickInputDraftImportTask?.cancel()
            controller.window?.delegate = nil
            controller.window?.close()
        }
        let surface = try #require(controller.surfaceTree.first)
        try await waitForAppKit { FileManager.default.fileExists(atPath: ready.path) }
        let group = try #require(surface.surfaceModel?.foregroundPID)
        let contextID = "omg-agent-codex-\(group)"
        let metadata = "type=app;omg_agent=codex;omg_scope=local;omg_liveness=pgid;omg_state="
        surface.contextSignal = .init(action: .start, id: contextID, metadata: metadata + "working")
        controller.quickInputModel.present(for: surface.id, requestFocus: false)
        controller.quickInputModel.draft = "queued completion"
        controller.quickInputDraftImportTask = Task { try? await Task.sleep(for: .seconds(10)) }
        controller.queueQuickInputDraft()
        surface.contextSignal = .init(action: .start, id: contextID, metadata: metadata + "done")
        try await Task.sleep(for: .milliseconds(500))
        #expect(controller.quickInputModel.state(for: surface.id)?.queue.count == 1)
        #expect(!FileManager.default.fileExists(atPath: received.path))
        controller.quickInputDraftImportTask?.cancel()
        controller.quickInputDraftImportTask = nil
        try await waitForAppKit { FileManager.default.fileExists(atPath: received.path) }
        #expect(try String(contentsOf: received, encoding: .utf8) == "queued completion\r")
        #expect(controller.quickInputModel.state(for: surface.id)?.queue.isEmpty == true)
    }

    @Test func unresponsiveAgentCannotDelayComposerPresentation() throws {
        let app = try #require(NSApp.delegate as? AppDelegate)
        let settings = OhMyGhosttySettings.shared
        let previous = settings.quickInputImportShortcut
        settings.quickInputImportShortcut = "auto"
        defer { settings.quickInputImportShortcut = previous }
        var configuration = Ghostty.SurfaceConfiguration()
        configuration.command = "/bin/sleep 30"
        configuration.workingDirectory = "/tmp"
        let controller = TerminalController(app.ghostty, withBaseConfig: configuration, tabLayout: .vertical)
        defer {
            controller.dismissQuickInput()
            controller.window?.delegate = nil
            controller.window?.close()
        }
        let surface = try #require(controller.focusedSurface)
        controller.adoptAgentResumeDescriptor(
            AgentResumeDescriptor(agent: .pi, scope: .local, workingDirectory: "/tmp"), for: surface
        )
        controller.quickInputModel.dismiss()
        controller.toggleQuickInput()
        #expect(controller.quickInputModel.isPresented)
        #expect(controller.quickInputModel.targetSurfaceID == surface.id)
        controller.toggleQuickInput()
        #expect(!controller.quickInputModel.isPresented)
    }

    @Test func terminalEditorShortcutActuallyImportsDraft() async throws {
        let app = try #require(NSApp.delegate as? AppDelegate)
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let script = root.appendingPathComponent("agent.py")
        let ready = root.appendingPathComponent("ready")
        try #"""
        import os, tty, subprocess
        from pathlib import Path
        tty.setraw(0)
        # Pi requests Kitty's disambiguated keyboard encoding.
        os.write(1, b"\x1b[>1u")
        root = Path(__file__).parent
        (root / "ready").touch()
        while True:
            data = os.read(0, 64)
            (root / "keys").write_bytes(data)
            if b"\x1b[103;5u" in data:
                draft = root / "draft"
                draft.write_text("中文 agent draft\nsecond line")
                subprocess.run([os.environ["EDITOR"], str(draft)], check=True)
        """#.write(to: script, atomically: true, encoding: .utf8)
        var configuration = Ghostty.SurfaceConfiguration()
        let python = try #require(LocalPythonInterpreter.cached())
        configuration.command = Ghostty.Shell.quote(python.executablePath) + " " + Ghostty.Shell.quote(script.path)
        let controller = TerminalController(app.ghostty, withBaseConfig: configuration, tabLayout: .vertical)
        controller.showWindow(nil)
        defer {
            controller.dismissQuickInput()
            controller.window?.delegate = nil
            controller.window?.close()
        }
        let surface = try #require(controller.focusedSurface)
        controller.adoptAgentResumeDescriptor(
            AgentResumeDescriptor(agent: .pi, scope: .local, workingDirectory: "/tmp"), for: surface
        )
        for _ in 0..<40 {
            if FileManager.default.fileExists(atPath: ready.path) { break }
            try await Task.sleep(for: .milliseconds(50))
        }
        #expect(FileManager.default.fileExists(atPath: ready.path))
        controller.quickInputModel.dismiss()
        controller.toggleQuickInput()
        #expect(controller.quickInputModel.isPresented)
        for _ in 0..<50 {
            if !controller.quickInputModel.draft.isEmpty { break }
            try await Task.sleep(for: .milliseconds(100))
        }
        #expect(controller.quickInputModel.draft == "中文 agent draft\nsecond line")
        #expect(surface.layer?.opacity == 1)
        #expect(try String(contentsOf: root.appendingPathComponent("keys"), encoding: .utf8).contains("\u{1b}[103;5u"))

        // Reopening with an existing non-empty draft must not clobber it or re-trigger Ctrl+G.
        try? FileManager.default.removeItem(at: root.appendingPathComponent("keys"))
        controller.quickInputModel.draft = "existing user draft"
        controller.dismissQuickInput()
        controller.toggleQuickInput()
        try await Task.sleep(for: .milliseconds(200))
        #expect(!FileManager.default.fileExists(atPath: root.appendingPathComponent("keys").path))
        #expect(controller.quickInputModel.draft == "existing user draft")
    }

    @Test func autoImportOnOpenSilentlySkipsPlainShellWithoutErrorStatus() async throws {
        let app = try #require(NSApp.delegate as? AppDelegate)
        let settings = OhMyGhosttySettings.shared
        let previous = settings.quickInputImportShortcut
        settings.quickInputImportShortcut = "auto"
        defer { settings.quickInputImportShortcut = previous }
        var configuration = Ghostty.SurfaceConfiguration()
        configuration.command = "/bin/sleep 30"
        configuration.workingDirectory = "/tmp"
        let controller = TerminalController(app.ghostty, withBaseConfig: configuration, tabLayout: .vertical)
        defer {
            controller.dismissQuickInput()
            controller.window?.delegate = nil
            controller.window?.close()
        }
        controller.quickInputModel.dismiss()
        controller.toggleQuickInput()
        #expect(controller.quickInputModel.isPresented)
        try await waitForAppKit(timeout: .seconds(2)) {
            controller.quickInputDraftImportTask == nil
        }
        #expect(controller.quickInputModel.statusMessage == nil)
    }

    @Test func submittingCancelsInFlightAutomaticDraftImport() async throws {
        let app = try #require(NSApp.delegate as? AppDelegate)
        let settings = OhMyGhosttySettings.shared
        let previous = settings.quickInputImportShortcut
        settings.quickInputImportShortcut = "auto"
        defer { settings.quickInputImportShortcut = previous }
        var configuration = Ghostty.SurfaceConfiguration()
        configuration.command = "/bin/sleep 30"
        configuration.workingDirectory = "/tmp"
        let controller = TerminalController(app.ghostty, withBaseConfig: configuration, tabLayout: .vertical)
        defer {
            controller.dismissQuickInput()
            controller.window?.delegate = nil
            controller.window?.close()
        }
        let surface = try #require(controller.focusedSurface)
        controller.adoptAgentResumeDescriptor(
            AgentResumeDescriptor(agent: .pi, scope: .local, workingDirectory: "/tmp"), for: surface
        )
        controller.quickInputModel.dismiss()
        controller.toggleQuickInput()
        #expect(controller.quickInputModel.isPresented)
        #expect(controller.quickInputDraftImportTask != nil)
        #expect(controller.quickInputModel.isAutomaticDraftImport)

        controller.quickInputModel.draft = "immediate send"
        let submitted = controller.submitQuickInputText(
            "immediate send",
            to: surface.id,
            restoreFocus: false
        )
        #expect(submitted)
        #expect(controller.quickInputDraftImportTask == nil)
        #expect(!controller.quickInputModel.isAutomaticDraftImport)
    }

    @Test(arguments: [false, true])
    func sshComposerDoesNotLaunchRemoteEditor(ready: Bool) async throws {
        let app = try #require(NSApp.delegate as? AppDelegate)
        let settings = OhMyGhosttySettings.shared
        let previous = settings.quickInputImportShortcut
        // Even an explicitly configured shortcut must not use a local bridge remotely.
        settings.quickInputImportShortcut = "control+g"
        defer { settings.quickInputImportShortcut = previous }
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let script = root.appendingPathComponent("remote.py")
        try #"""
        import os, tty
        from pathlib import Path
        tty.setraw(0)
        root = Path(__file__).parent
        (root / "ready").touch()
        while True:
            data = os.read(0, 64)
            (root / "keys").write_bytes(data)
        """#.write(to: script, atomically: true, encoding: .utf8)
        var configuration = Ghostty.SurfaceConfiguration()
        let python = try #require(LocalPythonInterpreter.cached())
        configuration.command = Ghostty.Shell.quote(python.executablePath) + " " + Ghostty.Shell.quote(script.path)
        let controller = TerminalController(app.ghostty, withBaseConfig: configuration, tabLayout: .vertical)
        controller.showWindow(nil)
        defer {
            controller.dismissQuickInput()
            controller.window?.delegate = nil
            controller.window?.close()
        }
        let surface = try #require(controller.focusedSurface)
        for _ in 0..<40 {
            if FileManager.default.fileExists(atPath: root.appendingPathComponent("ready").path) { break }
            try await Task.sleep(for: .milliseconds(50))
        }
        #expect(FileManager.default.fileExists(atPath: root.appendingPathComponent("ready").path))
        var context = PaneSessionContext(workingDirectory: "/tmp", terminalTitle: "ssh")
        context.observeForegroundSSH(
            alias: "example", transferTarget: "user@example", processGroupID: 123,
            currentWorkingDirectory: "/tmp", currentTerminalTitle: "ssh",
            remoteWorkingDirectory: ready ? "/home/user" : nil
        )
        controller.restorePaneSessionState(.init(
            context: context, activity: nil, resumeDescriptor: nil, resumeContextID: nil,
            reducer: nil, typedHookContextID: nil, observedForegroundProcessID: nil,
            detectedAgent: nil, screenSignature: nil, screenStableTicks: nil, quickInputState: nil
        ), for: surface.id)
        controller.quickInputModel.dismiss()
        controller.toggleQuickInput()
        controller.importQuickInputDraftFromTerminal(for: surface.id)
        #expect(controller.quickInputModel.isPresented)
        #expect(controller.quickInputModel.targetSurfaceID == surface.id)
        try await Task.sleep(for: .milliseconds(500))
        #expect(!FileManager.default.fileExists(atPath: root.appendingPathComponent("keys").path))
        #expect(controller.quickInputModel.statusMessage != nil)
    }

    @Test func agentSnapshotDoesNotAppendExistingPrefix() {
        let model = AgentQuickInputModel()
        model.present(for: UUID())
        model.draft = "你好\ncontinued"
        let focus = model.focusRequestID
        for snapshot in ["", "你好", "你好\ncontinued"] {
            model.importAgentDraft(snapshot)
            #expect(model.draft == "你好\ncontinued")
            #expect(model.focusRequestID == focus)
        }
        model.importAgentDraft("different")
        #expect(model.draft == "你好\ncontinued\ndifferent")
        model.draft = ""
        model.importAgentDraft("first\nsecond")
        #expect(model.draft == "first\nsecond")
    }

    @Test func agentSnapshotDoesNotAppendExistingSuffix() {
        let model = AgentQuickInputModel()
        model.present(for: UUID())
        model.draft = "123456\n1234567"
        let focus = model.focusRequestID
        model.importAgentDraft("1234567")
        #expect(model.draft == "123456\n1234567")
        #expect(model.focusRequestID == focus)
        model.draft = "prefix 1234567 middle"
        model.importAgentDraft("1234567")
        #expect(model.draft == "prefix 1234567 middle\n1234567")
    }

    @Test func importedDraftTracksEditorShortcutWithoutOwningASubmissionPrefix() {
        let model = AgentQuickInputModel()
        let pane = UUID()
        model.present(for: pane)
        model.importAgentDraft("你好\noriginal")
        #expect(model.state(for: pane)?.agentDraftShortcut == "control+g")
        model.draft = "changed prefix"
        model.completeSubmittedDraft("你好\noriginal", for: pane)
        #expect(model.draft == "changed prefix")
        model.completeSubmittedDraft("changed prefix", for: pane)
        #expect(model.draft.isEmpty)
        #expect(model.state(for: pane)?.agentDraftShortcut == "control+g")
        model.importAgentDraft("old", shortcut: "control+x,e")
        model.importAgentDraft("")
        #expect(model.state(for: pane)?.agentDraftShortcut == nil)
        model.importAgentDraft("old", processID: 12345)
        #expect(model.agentDraftShortcut(for: pane, foregroundPID: 12345) == "control+g")
        #expect(model.agentDraftShortcut(for: pane, foregroundPID: 54321) == nil,
                "An exited Agent must not send its editor shortcut to the shell.")
        model.didSubmitAgentDraft(for: pane)
        #expect(model.agentDraftShortcut(for: pane, foregroundPID: 12345) == nil)
    }

    @Test func emptyImportedDraftSendsQueuedMessagesDirectlyToPTY() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let script = root.appendingPathComponent("agent.py")
        try #"""
        import os, pathlib, tty
        tty.setraw(0)
        root = pathlib.Path(__file__).parent
        (root / "ready").touch()
        data = b""
        while True:
            data += os.read(0, 1)
            if data.endswith(b"\r"):
                destination = root / ("received-" + str(len(list(root.glob("received-*")))))
                temporary = root / "received.tmp"
                temporary.write_bytes(data)
                os.replace(temporary, destination)
                data = b""
        """#.write(to: script, atomically: true, encoding: .utf8)
        let native = try #require(NSApp.delegate as? AppDelegate).ghostty
        let python = try #require(LocalPythonInterpreter.cached())
        var config = Ghostty.SurfaceConfiguration()
        config.command = Ghostty.Shell.quote(python.executablePath) + " " + Ghostty.Shell.quote(script.path)
        let controller = TerminalController(native, withBaseConfig: config)
        defer { controller.window?.delegate = nil; controller.window?.close() }
        let surface = try #require(controller.surfaceTree.first)
        try await waitForAppKit { FileManager.default.fileExists(atPath: root.appendingPathComponent("ready").path) }
        controller.quickInputModel.present(for: surface.id)
        controller.quickInputModel.importAgentDraft("", processID: surface.surfaceModel?.foregroundPID)
        for index in 0..<2 {
            let message = "完整排队消息 \(index)"
            controller.quickInputModel.draft = message
            let item = try #require(controller.quickInputModel.enqueueDraft())
            controller.sendQueuedQuickInput(item.id, from: surface.id)
            let result = root.appendingPathComponent("received-\(index)")
            try await waitForAppKit { FileManager.default.fileExists(atPath: result.path) }
            #expect(try String(contentsOf: result, encoding: .utf8) == message + "\r")
            #expect(controller.quickInputModel.state(for: surface.id)?.queue.isEmpty == true)
        }
    }

    @Test func queuedAndEditedMessagesReplaceStaleCLIInputWithoutLosingAnyPrefix() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let script = root.appendingPathComponent("pi")
        let original = "提一个issue，quickinput发送消息时，有时会丢消息（消息整个丢失，或是丢部分），但不确定"
        let full = original + "问题所在，像是偶发；\n第二行 🐱\n"
        let draftFile = root.appendingPathComponent("draft")
        let received = root.appendingPathComponent("received")
        try original.write(to: draftFile, atomically: true, encoding: .utf8)
        try #"""
        import os, pathlib, subprocess, tty
        tty.setraw(0)
        root = pathlib.Path(__file__).parent
        os.write(1, b"\x1b[>1u")
        (root / "ready").touch()
        data = b""
        while True:
            data += os.read(0, 1)
            if data.endswith(b"\x1b[103;5u"):
                subprocess.run([os.environ["EDITOR"], str(root / "draft")], check=True)
                data = b""
            elif data.endswith(b"\r"):
                destination = root / "received"
                temporary = root / "received.tmp"
                temporary.write_bytes((root / "draft").read_bytes())
                os.replace(temporary, destination)
                data = b""
        """#.write(to: script, atomically: true, encoding: .utf8)
        let native = try #require(NSApp.delegate as? AppDelegate).ghostty
        let python = try #require(LocalPythonInterpreter.cached())
        var config = Ghostty.SurfaceConfiguration()
        config.command = Ghostty.Shell.quote(python.executablePath) + " " + Ghostty.Shell.quote(script.path)
        let controller = TerminalController(native, withBaseConfig: config)
        controller.showWindow(nil)
        defer {
            controller.dismissQuickInput()
            controller.window?.delegate = nil
            controller.window?.close()
        }
        let surface = try #require(controller.focusedSurface)
        try await waitForAppKit { FileManager.default.fileExists(atPath: root.appendingPathComponent("ready").path) }
        controller.adoptAgentResumeDescriptor(.init(agent: .pi, scope: .local, workingDirectory: "/tmp"), for: surface)
        controller.quickInputModel.dismiss()
        controller.toggleQuickInput()
        controller.importQuickInputDraftFromTerminal(for: surface.id)
        try await waitForAppKit { controller.quickInputDraftImportTask == nil && controller.quickInputModel.draft == original }
        controller.quickInputModel.draft = full
        controller.queueQuickInputDraft()
        let queued = try #require(controller.quickInputModel.state(for: surface.id)?.queue.first)
        // The CLI no longer has the imported prefix. A prefix-difference send
        // would silently deliver only the tail, matching issue #51.
        try "".write(to: draftFile, atomically: true, encoding: .utf8)
        controller.sendQueuedQuickInput(queued.id, from: surface.id)
        controller.sendQueuedQuickInput(queued.id, from: surface.id)
        controller.editQueuedQuickInput(queued.id, from: surface.id)
        controller.removeQueuedQuickInput(queued.id, from: surface.id)
        #expect(!controller.quickInputModel.isEditingQueuedItem)
        #expect(controller.quickInputModel.state(for: surface.id)?.queue == [queued])
        try await waitForAppKit { FileManager.default.fileExists(atPath: received.path) }
        #expect(try String(contentsOf: received, encoding: .utf8) == full)
        #expect(controller.quickInputModel.state(for: surface.id)?.queue.isEmpty == true)
        let entries = controller.quickInputModel.historyStore.entries.filter { $0.paneID == surface.id }
        #expect(entries.count == 1)
        #expect(entries.first?.deliveryState == .sent)
        try FileManager.default.removeItem(at: received)
        controller.quickInputModel.present(for: surface.id)
        controller.quickInputModel.importAgentDraft("another imported prefix", processID: surface.surfaceModel?.foregroundPID)
        controller.quickInputModel.draft = "修改导入的开头\n完整新消息 🐱"
        controller.sendQuickInputDraft()
        controller.quickInputModel.draft = "发送期间写的新草稿"
        try await waitForAppKit { FileManager.default.fileExists(atPath: received.path) }
        #expect(try String(contentsOf: received, encoding: .utf8) == "修改导入的开头\n完整新消息 🐱")
        #expect(controller.quickInputModel.draft == "发送期间写的新草稿")
    }

    @Test func completingASendDoesNotRestoreTheSentDraftAfterEditingAQueuedItem() throws {
        let model = AgentQuickInputModel()
        let pane = UUID()
        model.present(for: pane)
        model.draft = "queued"
        let item = try #require(model.enqueueDraft())
        model.draft = "submitted draft"
        model.editQueuedItem(item.id, for: pane)
        model.draft = "editing queued text"
        model.completeSubmittedDraft("submitted draft", for: pane)
        #expect(model.draft == "editing queued text")
        model.cancelQueuedItemEdit()
        #expect(model.draft.isEmpty)
        #expect(model.targetQueue == [item])
    }

    @Test func unacknowledgedReplacementRetainsDraftAndQueue() async throws {
        let native = try #require(NSApp.delegate as? AppDelegate).ghostty
        var config = Ghostty.SurfaceConfiguration()
        config.command = "/bin/sleep 30"
        let controller = TerminalController(native, withBaseConfig: config)
        defer { controller.window?.delegate = nil; controller.window?.close() }
        let surface = try #require(controller.surfaceTree.first)
        controller.quickInputModel.present(for: surface.id)
        controller.quickInputModel.importAgentDraft("old input")
        controller.quickInputModel.draft = "complete queued input"
        let item = try #require(controller.quickInputModel.enqueueDraft())
        controller.sendQueuedQuickInput(item.id, from: surface.id)
        try await Task.sleep(for: .milliseconds(4_600))
        #expect(controller.quickInputModel.state(for: surface.id)?.queue == [item])
        #expect(controller.quickInputModel.historyStore.entries.first(where: { $0.id == item.id })?.deliveryState == .queued)
        #expect(controller.quickInputModel.statusMessage != nil)
    }

    @Test func automaticallySelectsKnownAndGenericShortcuts() {
        for agent in [SupportedAgent.pi, .codex, .claude] {
            #expect(QuickInputDraftBridge.shortcut(setting: "auto", agent: agent) == "control+g")
        }
        #expect(QuickInputDraftBridge.shortcut(setting: "auto", agent: nil) == "control+g")
        let opencode = QuickInputDraftBridge.shortcut(setting: "auto", agent: .opencode)
        #expect(opencode == "control+x,e")
        #expect(QuickInputDraftBridge.keys(opencode)?.last?.text == "e")
        #expect(QuickInputDraftBridge.keys(opencode)?.last?.mods.isEmpty == true)
        #expect(QuickInputDraftBridge.shortcut(setting: "", agent: .pi).isEmpty)
        #expect(QuickInputDraftBridge.shortcut(setting: "control+x,control+e", agent: .pi) == "control+x,control+e")
    }

    @Test func sharedImportPolicyCoversEveryAgentAndCustomBindings() {
        for agent in SupportedAgent.allCases {
            let keys = QuickInputDraftBridge.importKeys(setting: "auto", agent: agent, hasAgentActivity: false)
            #expect(keys != nil)
            #expect(keys?.map(\.key) == (agent == .opencode ? [.x, .e] : [.g]))
            #expect(QuickInputDraftBridge.importKeys(setting: "", agent: agent, hasAgentActivity: true) == nil)
        }
        #expect(QuickInputDraftBridge.importKeys(setting: "auto", agent: nil, hasAgentActivity: false) == nil)
        #expect(QuickInputDraftBridge.importKeys(setting: "auto", agent: nil, hasAgentActivity: true)?.first?.key == .g)
        #expect(QuickInputDraftBridge.importKeys(
            setting: "control+x,control+e", agent: nil, hasAgentActivity: false
        )?.map(\.key) == [.x, .e])
    }

    @Test func antigravityExplicitImportUsesDefaultEditorChordInAutoMode() {
        #expect(QuickInputDraftBridge.importKeys(
            setting: "auto", agent: .antigravity, hasAgentActivity: true
        )?.map(\.key) == [.g])
        #expect(QuickInputDraftBridge.importKeys(
            setting: "auto", agent: .antigravity, hasAgentActivity: false
        )?.map(\.key) == [.g])
        #expect(QuickInputDraftBridge.importKeys(
            setting: "control+g", agent: .antigravity, hasAgentActivity: true
        )?.map(\.key) == [.g])
    }

    @Test func preflightImportRejectionsReportStatusMessages() async throws {
        let app = try #require(NSApp.delegate as? AppDelegate)
        let settings = OhMyGhosttySettings.shared
        let previous = settings.quickInputImportShortcut
        defer { settings.quickInputImportShortcut = previous }

        var configuration = Ghostty.SurfaceConfiguration()
        configuration.command = "/bin/sleep 30"
        configuration.workingDirectory = "/tmp"
        let controller = TerminalController(app.ghostty, withBaseConfig: configuration, tabLayout: .vertical)
        defer {
            controller.dismissQuickInput()
            controller.window?.delegate = nil
            controller.window?.close()
        }
        let surface = try #require(controller.focusedSurface)

        // 1. Plain shell / no active agent in auto mode
        settings.quickInputImportShortcut = "auto"
        controller.importQuickInputDraftFromTerminal(for: surface.id)
        try await waitForAppKit(timeout: .seconds(2)) {
            controller.quickInputDraftImportTask == nil
        }
        #expect(controller.quickInputModel.statusMessage != nil)

        // 2. Disabled setting
        controller.quickInputModel.setStatusMessage(nil)
        settings.quickInputImportShortcut = ""
        controller.importQuickInputDraftFromTerminal(for: surface.id)
        #expect(controller.quickInputModel.statusMessage != nil)
        #expect(controller.quickInputDraftImportTask == nil)

        // 3. Invalid custom shortcut
        controller.quickInputModel.setStatusMessage(nil)
        settings.quickInputImportShortcut = "not-a-shortcut"
        controller.importQuickInputDraftFromTerminal(for: surface.id)
        #expect(controller.quickInputModel.statusMessage != nil)
        #expect(controller.quickInputDraftImportTask == nil)

        // 4. Terminal opened while draft import was disabled (no bridge configured)
        settings.quickInputImportShortcut = ""
        let unconfiguredController = TerminalController(
            app.ghostty, withBaseConfig: configuration, tabLayout: .vertical
        )
        defer {
            unconfiguredController.dismissQuickInput()
            unconfiguredController.window?.delegate = nil
            unconfiguredController.window?.close()
        }
        let unconfiguredSurface = try #require(unconfiguredController.focusedSurface)
        settings.quickInputImportShortcut = "control+g"
        unconfiguredController.importQuickInputDraftFromTerminal(for: unconfiguredSurface.id)
        try await waitForAppKit(timeout: .seconds(2)) {
            unconfiguredController.quickInputDraftImportTask == nil
        }
        #expect(unconfiguredController.quickInputModel.statusMessage != nil)
    }

    @Test func remoteDraftResponsePreservesTextAndRejectsInvalidPayloads() throws {
        let text = "中文 draft\nsecond line\n"
        let valid = GitExecutionResult(exitCode: 0,
                                       stdout: Data(("login banner\nOMG_REMOTE_DRAFT_V1\n" + text).utf8),
                                       stderr: Data())
        #expect(try QuickInputRemoteDraftBridge.decode(valid) == text)
        for payload in [Data("missing marker".utf8),
                        Data("OMG_REMOTE_DRAFT_V1\n\0".utf8),
                        Data("OMG_REMOTE_DRAFT_V1\n".utf8) + Data([0xff]),
                        Data("OMG_REMOTE_DRAFT_V1\n".utf8) + Data(repeating: 120, count: 1_048_577)] {
            #expect(throws: (any Error).self) {
                try QuickInputRemoteDraftBridge.decode(.init(exitCode: 0, stdout: payload, stderr: Data()))
            }
        }
        #expect(throws: (any Error).self) {
            try QuickInputRemoteDraftBridge.decode(.init(exitCode: 1, stdout: valid.stdout, stderr: Data()))
        }
    }

    @Test func parsesGenericEditorShortcuts() throws {
        let keys = try #require(QuickInputDraftBridge.keys("control+x, control+e"))
        #expect(keys.map(\.key) == [.x, .e])
        #expect(keys.allSatisfy { $0.mods == .ctrl })
        #expect(QuickInputDraftBridge.keys("control+1")?.first?.key == .digit1)
        for invalid in ["", "g", "command+g", "control+g,", "control+;", "control+g,control+g,control+g,control+g,control+g"] {
            #expect(QuickInputDraftBridge.keys(invalid) == nil)
        }
    }

    @Test func helperCopiesCompleteDraftWithoutChangingAgentFile() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let python = try #require(LocalPythonInterpreter.cached())
        let pythonAlias = root.appendingPathComponent("python with ' spaces")
        try FileManager.default.createSymbolicLink(atPath: pythonAlias.path,
                                                  withDestinationPath: python.executablePath)
        let helper = try QuickInputDraftBridge.installHelper(
            in: root.appendingPathComponent("bridge with ' spaces"),
            pythonExecutable: pythonAlias.path
        )
        let surface = UUID().uuidString
        let identifier = UUID().uuidString
        let request = root.appendingPathComponent("\(surface).request")
        let draft = root.appendingPathComponent("agent draft.txt")
        let text = "中文 🐱\nsecond line\n\n"
        try text.write(to: draft, atomically: true, encoding: .utf8)
        try JSONSerialization.data(withJSONObject: [
            "id": identifier, "expires": Date().timeIntervalSince1970 + 30,
        ]).write(to: request)
        let process = Process()
        process.executableURL = helper
        process.arguments = [draft.path]
        process.environment = [
            "OMG_QUICK_INPUT_BRIDGE": root.path,
            "OMG_QUICK_INPUT_SURFACE": surface,
            "SDKROOT": "/nonexistent/omg-test-sdk",
            "DEVELOPER_DIR": "/nonexistent/omg-test-developer",
        ]
        try process.run()
        process.waitUntilExit()
        #expect(process.terminationStatus == 0)
        #expect(try String(contentsOf: draft, encoding: .utf8) == text)
        #expect(try String(contentsOf: root.appendingPathComponent("\(identifier).response"), encoding: .utf8) == text)
        // A helper inherited by a different pane must use its own request.
        let otherPane = Process()
        otherPane.executableURL = process.executableURL
        otherPane.arguments = process.arguments
        otherPane.environment = process.environment
        otherPane.environment?["OMG_QUICK_INPUT_SURFACE"] = UUID().uuidString
        otherPane.environment?["OMG_QUICK_INPUT_ORIGINAL_EDITOR"] = "/usr/bin/true"
        try FileManager.default.removeItem(at: root.appendingPathComponent("\(identifier).response"))
        try otherPane.run()
        otherPane.waitUntilExit()
        #expect(otherPane.terminationStatus == 0)
        #expect(!FileManager.default.fileExists(atPath: root.appendingPathComponent("\(identifier).response").path))
    }

    @Test func helperDelegatesOrdinaryEditingToOriginalEditor() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let python = try #require(LocalPythonInterpreter.cached())
        let helper = try QuickInputDraftBridge.installHelper(
            in: root, pythonExecutable: python.executablePath
        )
        let draft = root.appendingPathComponent("file with spaces.txt")
        let process = Process()
        process.executableURL = helper
        process.arguments = [draft.path]
        process.environment = [
            "OMG_QUICK_INPUT_BRIDGE": root.path,
            "OMG_QUICK_INPUT_SURFACE": UUID().uuidString,
            "OMG_QUICK_INPUT_ORIGINAL_EDITOR": "/usr/bin/touch",
        ]
        try process.run()
        process.waitUntilExit()
        #expect(process.terminationStatus == 0)
        #expect(FileManager.default.fileExists(atPath: draft.path))
    }

    @Test func localReplacementAcknowledgesExactBytesAndCleanupKeepsANewerRequest() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let bridge = QuickInputDraftBridge(temporaryDirectory: root)
        let pane = UUID()
        var config = Ghostty.SurfaceConfiguration()
        bridge.configure(&config, surfaceID: pane)
        let original = root.appendingPathComponent("original draft")
        try "stale prefix".write(to: original, atomically: true, encoding: .utf8)
        let text = "完整发送 🐱\n修改开头\n\n"
        let request = try bridge.begin(surfaceID: pane, replacement: text)
        let process = Process()
        process.executableURL = URL(fileURLWithPath: try #require(config.environmentVariables["EDITOR"]))
        process.arguments = [original.path]
        process.environment = config.environmentVariables
        try process.run()
        process.waitUntilExit()
        #expect(process.terminationStatus == 0)
        #expect(try bridge.receive(request) == text)
        #expect(try String(contentsOf: original, encoding: .utf8) == text)
        let next = try bridge.begin(surfaceID: pane)
        bridge.finish(request)
        #expect(FileManager.default.fileExists(atPath: next.input.path))
        #expect(!FileManager.default.fileExists(atPath: request.replacement.path))
        bridge.finish(next)
        #expect(throws: CocoaError.self) { try bridge.begin(surfaceID: pane, replacement: "\0") }
        #expect(throws: CocoaError.self) {
            try bridge.begin(surfaceID: pane, replacement: String(repeating: "x", count: 1_048_577))
        }
    }

    @Test func missingPythonKeepsOriginalEditorAndDisablesDraftRequests() {
        let settings = OhMyGhosttySettings.shared
        let previous = settings.quickInputImportShortcut
        settings.quickInputImportShortcut = "auto"
        defer { settings.quickInputImportShortcut = previous }
        let bridge = QuickInputDraftBridge(pythonExecutable: { nil })
        let surfaceID = UUID()
        var configuration = Ghostty.SurfaceConfiguration()
        configuration.environmentVariables = ["EDITOR": "/usr/bin/vi", "VISUAL": "/usr/bin/vi"]
        let expected = configuration.environmentVariables
        bridge.configure(&configuration, surfaceID: surfaceID)
        #expect(configuration.environmentVariables == expected)
        #expect(throws: CocoaError.self) { try bridge.begin(surfaceID: surfaceID) }
    }

    @Test func localRuntimeEditorBridgePathSurvivesBridgeRecreation() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let home = root.appendingPathComponent("home", isDirectory: true)
        let support = root.appendingPathComponent("support", isDirectory: true)
        let temporary = root.appendingPathComponent("temporary", isDirectory: true)
        try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true,
                                                attributes: [.posixPermissions: 0o700])
        try FileManager.default.createDirectory(at: support, withIntermediateDirectories: true,
                                                attributes: [.posixPermissions: 0o700])
        try FileManager.default.createDirectory(at: temporary, withIntermediateDirectories: true,
                                                attributes: [.posixPermissions: 0o700])
        defer { try? FileManager.default.removeItem(at: root) }

        let settings = OhMyGhosttySettings.shared
        let previous = settings.quickInputImportShortcut
        settings.quickInputImportShortcut = "control+g"
        defer { settings.quickInputImportShortcut = previous }

        let descriptor = SessionRuntimeDescriptor(
            connection: nil,
            revision: "local-bridge-test",
            policy: .init(),
            localWorkingDirectory: home.path
        )
        let surfaceID = UUID()
        let first = QuickInputDraftBridge(
            applicationSupportRoot: support,
            homeDirectory: home,
            temporaryDirectory: temporary
        )
        var firstConfig = Ghostty.SurfaceConfiguration()
        first.configure(&firstConfig, surfaceID: surfaceID, runtimeDescriptor: descriptor)
        let helperPath = try #require(firstConfig.environmentVariables["EDITOR"])
        let bridgePath = try #require(firstConfig.environmentVariables["OMG_QUICK_INPUT_BRIDGE"])
        #expect(FileManager.default.isExecutableFile(atPath: helperPath))

        let second = QuickInputDraftBridge(
            applicationSupportRoot: support,
            homeDirectory: home,
            temporaryDirectory: temporary
        )
        var secondConfig = Ghostty.SurfaceConfiguration()
        second.configure(&secondConfig, surfaceID: surfaceID, runtimeDescriptor: descriptor)
        #expect(secondConfig.environmentVariables["EDITOR"] == helperPath)
        #expect(secondConfig.environmentVariables["OMG_QUICK_INPUT_BRIDGE"] == bridgePath)
        let request = try second.begin(surfaceID: surfaceID)
        defer { second.finish(request) }
        #expect(request.input ==
                firstConfig.environmentVariables["OMG_QUICK_INPUT_BRIDGE"].map {
                    URL(fileURLWithPath: $0).appendingPathComponent("\(surfaceID.uuidString).request")
                })
        let draft = root.appendingPathComponent("persistent draft.txt")
        let content = "Draft from the reattached local session"
        try content.write(to: draft, atomically: true, encoding: .utf8)
        let process = Process()
        process.executableURL = URL(fileURLWithPath: helperPath)
        process.arguments = [draft.path]
        process.environment = secondConfig.environmentVariables
        process.environment?["SDKROOT"] = "/nonexistent/omg-test-sdk"
        process.environment?["DEVELOPER_DIR"] = "/nonexistent/omg-test-developer"
        try process.run()
        process.waitUntilExit()
        #expect(process.terminationStatus == 0)
        #expect(try second.receive(request) == content)
        #expect(try String(contentsOf: draft, encoding: .utf8) == content)
    }

    @Test func readonlyAndDisconnectedSurfacesCannotImportEditorDrafts() {
        #expect(QuickInputDraftBridge.canImportDraft(
            isReadOnly: false,
            isRuntime: true,
            runtimeState: .ready,
            isSSHConnecting: false,
            hasPendingSSHRecovery: false
        ))
        #expect(!QuickInputDraftBridge.canImportDraft(
            isReadOnly: true,
            isRuntime: true,
            runtimeState: .ready,
            isSSHConnecting: false,
            hasPendingSSHRecovery: false
        ))
        #expect(!QuickInputDraftBridge.canImportDraft(
            isReadOnly: false,
            isRuntime: true,
            runtimeState: .attention(attempt: 3, message: "offline"),
            isSSHConnecting: false,
            hasPendingSSHRecovery: false
        ))
        #expect(!QuickInputDraftBridge.canImportDraft(
            isReadOnly: false,
            isRuntime: false,
            runtimeState: nil,
            isSSHConnecting: true,
            hasPendingSSHRecovery: false
        ))
    }

    @Test func versionedPythonWrapperResolvesAgentIdentityWithoutPromptLeakage() throws {
        #expect(LocalAgentProcessDetector.detect(in: "python3.12 /home/user/.local/bin/hermes") == .hermes)
        #expect(LocalAgentProcessDetector.detect(in: "/usr/bin/env python3.13 /opt/tools/bin/agy") == .antigravity)
        #expect(LocalAgentProcessDetector.detect(in: "/usr/bin/env agy") == .antigravity)
        #expect(LocalAgentProcessDetector.detect(in: "/bin/bash /home/user/.local/bin/agy") == .antigravity)
        #expect(LocalAgentProcessDetector.detect(
            in: "/usr/bin/env node /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js"
        ) == .claude)
        #expect(LocalAgentProcessDetector.detect(
            in: "/usr/bin/env -S bun --smol /usr/local/lib/node_modules/@mariozechner/pi-coding-agent/dist/cli.js"
        ) == .pi)
        // Direct Node/Bun/Deno shebang execs where `argv[0]` is the runtime and the script basename
        // (`agy`, `pi`, `omp`, `qoder`) differs from `runtimeMarkers` (`antigravity`, `pi-coding-agent`, etc.).
        #expect(LocalAgentProcessDetector.detect(in: "node /home/user/.nvm/versions/node/v22.0.0/bin/agy") == .antigravity)
        #expect(LocalAgentProcessDetector.detect(in: "bun /home/user/.bun/bin/agy") == .antigravity)
        #expect(LocalAgentProcessDetector.detect(in: "node -r /opt/preload.js /usr/local/bin/agy") == .antigravity)
        #expect(LocalAgentProcessDetector.detect(in: "node /usr/local/bin/pi") == .pi)
        #expect(LocalAgentProcessDetector.detect(in: "node /usr/local/bin/omp") == .omp)
        #expect(LocalAgentProcessDetector.detect(in: "node /usr/local/bin/qoder") == .qoder)
        #expect(LocalAgentProcessDetector.detect(in: "/home/test/.local/bin/qoderclicn") == .qodercn)
        #expect(LocalAgentProcessDetector.detect(in: "bash /home/test/.qoder-cn/entry/qodercn") == .qodercn)
        #expect(LocalAgentProcessDetector.detect(
            in: "python3.12 -u /opt/venv/lib/python3.12/site-packages/hermes/cli.py"
        ) == .hermes)
        #expect(LocalAgentProcessDetector.detect(in: "python3 -m kimi") == .kimi)
        #expect(LocalAgentProcessDetector.detect(in: "node /tmp/myscript.js agy") == nil)
        #expect(LocalAgentProcessDetector.detect(in: "python3 /tmp/tool.py claude") == nil)
        let command = QuickInputRemoteDraftBridge.command(
            "draft-begin",
            session: "omg-runtime-test",
            request: UUID().uuidString,
            tty: "/dev/pts/2",
            root: "/home/user/.omg/run/s-0123456789ab/draft",
            generation: "gen-1"
        )
        #expect(command.contains("base64 -d"))
    }

    @Test func receiveWaitsForKernelFlockReleaseBeforePublishingResponse() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let python = try #require(LocalPythonInterpreter.cached())
        let bridge = QuickInputDraftBridge(
            temporaryDirectory: root,
            pythonExecutable: { python.executablePath }
        )
        let surfaceID = UUID()
        var config = Ghostty.SurfaceConfiguration()
        bridge.configure(&config, surfaceID: surfaceID)

        let request = try bridge.begin(surfaceID: surfaceID)
        defer { bridge.finish(request) }

        let flockFn: (Int32, Int32) -> Int32 = flock
        let lockFD = Darwin.open(request.lock.path, O_WRONLY | O_CREAT, 0o600)
        #expect(lockFD >= 0)
        defer { if lockFD >= 0 { _ = Darwin.close(lockFD) } }
        #expect(flockFn(lockFD, LOCK_EX | LOCK_NB) == 0)

        try Data("held-until-exit".utf8).write(to: request.output, options: .atomic)
        // While `$VISUAL` still holds LOCK_EX (before process exit), `receive` must return `nil`.
        #expect(try bridge.receive(request) == nil)

        // Once the helper releases LOCK_EX on process exit, `receive` returns the response immediately.
        #expect(flockFn(lockFD, LOCK_UN) == 0)
        #expect(try bridge.receive(request) == "held-until-exit")
    }

    @Test func renderFreezeLeaseRefcountsOverlappingTokensTimeoutAndReleaseAll() async throws {
        let app = try #require(NSApp.delegate as? AppDelegate)
        var configuration = Ghostty.SurfaceConfiguration()
        configuration.command = "/bin/sleep 30"
        configuration.workingDirectory = "/tmp"
        let controller = TerminalController(app.ghostty, withBaseConfig: configuration, tabLayout: .vertical)
        defer {
            controller.window?.delegate = nil
            controller.window?.close()
        }
        let surface = try #require(controller.focusedSurface)
        var transitions: [Bool] = []
        surface.onRenderFreezeChangeForTesting = { frozen in
            transitions.append(frozen)
        }

        // Overlapping leases: only 0 -> 1 and 1 -> 0 emit transitions.
        let token1 = surface.acquireRenderFreeze(timeout: 2.0)
        let token2 = surface.acquireRenderFreeze(timeout: 2.0)
        #expect(transitions == [true])

        // Releasing one token keeps frozen; releasing the same token again is a no-op.
        surface.releaseRenderFreeze(token1)
        surface.releaseRenderFreeze(token1)
        #expect(transitions == [true])

        // Releasing the final token transitions to false.
        surface.releaseRenderFreeze(token2)
        #expect(transitions == [true, false])

        // Timeout expiry automatically releases a leaked token.
        _ = surface.acquireRenderFreeze(timeout: 0.05)
        #expect(transitions == [true, false, true])
        try await waitForAppKit(timeout: .seconds(1)) { transitions == [true, false, true, false] }

        // Overlapping short + long timeout: short expiry does not unfreeze while long token is active.
        _ = surface.acquireRenderFreeze(timeout: 0.04)
        let longToken = surface.acquireRenderFreeze(timeout: 2.0)
        #expect(transitions == [true, false, true, false, true])
        try await Task.sleep(for: .milliseconds(80))
        #expect(transitions == [true, false, true, false, true])

        // releaseAllRenderFreezes immediately unfreezes all active tokens.
        _ = surface.acquireRenderFreeze(timeout: 2.0)
        surface.releaseAllRenderFreezes()
        #expect(transitions == [true, false, true, false, true, false])
        surface.releaseRenderFreeze(longToken)
        #expect(transitions == [true, false, true, false, true, false])

        // renewOrAcquireRenderFreeze extends an active token without a 1 -> 0 -> 1 drop,
        // and re-acquires if the previous token already expired.
        let renewed = surface.renewOrAcquireRenderFreeze(nil, timeout: 0.06)
        #expect(transitions == [true, false, true, false, true, false, true])
        try await Task.sleep(for: .milliseconds(30))
        let sameToken = surface.renewOrAcquireRenderFreeze(renewed, timeout: 0.08)
        #expect(sameToken == renewed)
        try await Task.sleep(for: .milliseconds(45))
        #expect(transitions == [true, false, true, false, true, false, true])
        surface.releaseRenderFreeze(sameToken)
        #expect(transitions == [true, false, true, false, true, false, true, false])

        // handlePostResizeRedrawSettled releases post-resize tokens early while
        // preserving external-editor tokens (`releaseOnPostResizeSettle: false`),
        // and wakes waitForPostResizeSettle before its fallback timeout.
        let postResizeToken = surface.acquireRenderFreeze(timeout: 2.0)
        let editorToken = surface.acquireRenderFreeze(timeout: 2.0, releaseOnPostResizeSettle: false)
        #expect(transitions == [true, false, true, false, true, false, true, false, true])

        let genBeforeSettle = surface.postResizeSettleGeneration
        let waitTask = Task { @MainActor in
            await surface.waitForPostResizeSettle(since: genBeforeSettle, timeout: .seconds(2))
        }
        try await Task.sleep(for: .milliseconds(10))
        surface.handlePostResizeRedrawSettled()
        await waitTask.value
        #expect(surface.postResizeSettleGeneration == genBeforeSettle + 1)
        // Editor token keeps the surface frozen even though postResizeToken was released.
        #expect(transitions == [true, false, true, false, true, false, true, false, true])
        // Releasing postResizeToken again is a no-op because handlePostResizeRedrawSettled removed it.
        surface.releaseRenderFreeze(postResizeToken)
        #expect(transitions == [true, false, true, false, true, false, true, false, true])
        // Releasing editorToken now unfreezes.
        surface.releaseRenderFreeze(editorToken)
        #expect(transitions == [true, false, true, false, true, false, true, false, true, false])
    }

    @Test func quickInputImportFreezeSettleDelayRespectsMinimumAndDockedSlide() {
        #expect(TerminalController.quickInputImportFreezeSettleDelay(dockedSlideRemaining: 0) == .milliseconds(70))
        #expect(TerminalController.quickInputImportFreezeSettleDelay(dockedSlideRemaining: 0.03) == .milliseconds(330))
        #expect(TerminalController.quickInputImportFreezeSettleDelay(dockedSlideRemaining: 0.12) == .milliseconds(420))
        #expect(
            TerminalController.quickInputImportFreezeSettleDelay(
                dockedSlideRemaining: 0,
                pendingDockedOpen: true
            ) == .milliseconds(410)
        )
        #expect(
            TerminalController.quickInputImportFreezeSettleDelay(
                dockedSlideRemaining: 0.05,
                pendingDockedOpen: true
            ) == .milliseconds(350)
        )
    }

    @Test func quickInputImportAndReplaceManageRenderFreezeLifecycle() async throws {
        let app = try #require(NSApp.delegate as? AppDelegate)
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let script = root.appendingPathComponent("agent.py")
        let ready = root.appendingPathComponent("ready")
        let submitted = root.appendingPathComponent("submitted")
        try #"""
        import os, tty, subprocess
        from pathlib import Path
        tty.setraw(0)
        os.write(1, b"\x1b[>1u")
        root = Path(__file__).parent
        draft = root / "draft"
        draft.write_text("initial draft")
        (root / "ready").touch()
        while True:
            data = os.read(0, 64)
            if not data:
                break
            if b"\x1b[103;5u" in data:
                subprocess.run([os.environ["EDITOR"], str(draft)], check=True)
            if b"\r" in data:
                (root / "submitted").write_text(draft.read_text())
        """#.write(to: script, atomically: true, encoding: .utf8)
        let settings = OhMyGhosttySettings.shared
        let previousShortcut = settings.quickInputImportShortcut
        settings.quickInputImportShortcut = "auto"
        defer { settings.quickInputImportShortcut = previousShortcut }
        var configuration = Ghostty.SurfaceConfiguration()
        let python = try #require(LocalPythonInterpreter.cached())
        configuration.command = Ghostty.Shell.quote(python.executablePath) + " " + Ghostty.Shell.quote(script.path)
        let controller = TerminalController(app.ghostty, withBaseConfig: configuration, tabLayout: .vertical)
        defer {
            controller.dismissQuickInput()
            controller.window?.delegate = nil
            controller.window?.close()
        }
        let surface = try #require(controller.focusedSurface)
        try await waitForAppKit { FileManager.default.fileExists(atPath: ready.path) }
        controller.adoptAgentResumeDescriptor(
            AgentResumeDescriptor(agent: .pi, scope: .local, workingDirectory: root.path), for: surface
        )

        var transitions: [Bool] = []
        surface.onRenderFreezeChangeForTesting = { frozen in
            transitions.append(frozen)
        }

        // 1. Local draft import freezes before Ctrl+G, imports draft, and unfreezes after settle.
        controller.presentQuickInput(for: surface, requestFocus: true, autoImportDraft: false)
        controller.importQuickInputDraftFromTerminal(for: surface.id, automatic: true)
        try await waitForAppKit(timeout: .seconds(2)) {
            controller.quickInputModel.draft == "initial draft"
        }
        try await waitForAppKit(timeout: .seconds(2)) {
            transitions == [true, false]
        }

        // 2. Local draft replace + submit freezes around replaceQuickInputAgentDraft and unfreezes before Enter.
        controller.quickInputModel.draft = "replaced draft"
        let submittedOK = controller.submitQuickInputText(
            "replaced draft",
            to: surface.id,
            restoreFocus: false
        )
        #expect(submittedOK)
        try await waitForAppKit(timeout: .seconds(3)) {
            FileManager.default.fileExists(atPath: submitted.path)
        }
        #expect(try String(contentsOf: submitted, encoding: .utf8) == "replaced draft")
        #expect(transitions == [true, false, true, false])

        // 3. Dismissing QuickInput immediately releases any active render freeze.
        _ = surface.acquireRenderFreeze(timeout: 2.0)
        #expect(transitions.last == true)
        controller.dismissQuickInput()
        #expect(transitions.last == false)
    }

    @Test func presentQuickInputReturnsImmediatelyWhileProcessProbeRunsOffMainActorAndCancelsCleanly() async throws {
        final class ProbeState: @unchecked Sendable {
            private let lock = NSLock()
            var started = false
            var ranOffMainThread = false
            var cancelled = false

            func markStarted(offMain: Bool) {
                lock.lock()
                started = true
                ranOffMainThread = offMain
                lock.unlock()
            }

            func markCancelled() {
                lock.lock()
                cancelled = true
                lock.unlock()
            }

            var snapshot: (started: Bool, offMain: Bool, cancelled: Bool) {
                lock.lock()
                defer { lock.unlock() }
                return (started, ranOffMainThread, cancelled)
            }
        }

        let app = try #require(NSApp.delegate as? AppDelegate)
        let settings = OhMyGhosttySettings.shared
        let previous = settings.quickInputImportShortcut
        settings.quickInputImportShortcut = "auto"
        defer { settings.quickInputImportShortcut = previous }

        var configuration = Ghostty.SurfaceConfiguration()
        configuration.command = "/bin/sleep 30"
        configuration.workingDirectory = "/tmp"
        let controller = TerminalController(app.ghostty, withBaseConfig: configuration, tabLayout: .vertical)
        defer {
            TerminalController.processGroupProbeForTesting = nil
            controller.dismissQuickInput()
            controller.window?.delegate = nil
            controller.window?.close()
        }
        let surface = try #require(controller.focusedSurface)
        try await waitForAppKit(timeout: .seconds(2)) {
            surface.surfaceModel?.foregroundPID != nil
        }

        let probeState = ProbeState()
        TerminalController.processGroupProbeForTesting = { _ in
            probeState.markStarted(offMain: !Thread.isMainThread)
            return await withTaskCancellationHandler {
                try? await Task.sleep(for: .seconds(10))
                return nil
            } onCancel: {
                probeState.markCancelled()
            }
        }

        var freezeTransitions: [Bool] = []
        surface.onRenderFreezeChangeForTesting = { frozen in
            freezeTransitions.append(frozen)
        }

        controller.quickInputModel.dismiss()
        controller.toggleQuickInput()
        // QuickInput opens immediately without waiting for the probe.
        #expect(controller.quickInputModel.isPresented)
        #expect(controller.quickInputModel.targetSurfaceID == surface.id)
        #expect(controller.quickInputDraftImportTask != nil)
        #expect(controller.quickInputModel.isAutomaticDraftImport)
        #expect(freezeTransitions.isEmpty)

        try await waitForAppKit(timeout: .seconds(2)) {
            probeState.snapshot.started
        }
        #expect(probeState.snapshot.offMain)

        // Cancelling mid-probe tears down the in-flight task cleanly.
        controller.cancelQuickInputDraftImport()
        #expect(controller.quickInputDraftImportTask == nil)
        #expect(!controller.quickInputModel.isAutomaticDraftImport)
        try await waitForAppKit(timeout: .seconds(2)) {
            probeState.snapshot.cancelled
        }
        #expect(freezeTransitions.isEmpty)
        #expect(controller.quickInputModel.statusMessage == nil)
    }

    @Test func beginAsyncWritesRequestAndProcessGroupCommandLinesAsyncSupportsCancellation() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let bridge = QuickInputDraftBridge(temporaryDirectory: root)
        let surfaceID = UUID()
        var config = Ghostty.SurfaceConfiguration()
        bridge.configure(&config, surfaceID: surfaceID)

        let request = try await bridge.beginAsync(surfaceID: surfaceID)
        #expect(FileManager.default.fileExists(atPath: request.input.path))
        QuickInputDraftBridge.finishInBackground(request)
        try await waitForAppKit(timeout: .seconds(2)) {
            !FileManager.default.fileExists(atPath: request.input.path)
        }

        let commands = await TerminalController.processGroupCommandLinesAsync(Int(getpgrp()))
        #expect(commands != nil)

        let cancelledTask = Task {
            await TerminalController.processGroupCommandLinesAsync(Int(getpgrp()))
        }
        cancelledTask.cancel()
        let cancelledResult = await cancelledTask.value
        #expect(cancelledResult == nil)
    }
}
