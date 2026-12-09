import Foundation
import Testing
@testable import Ghostty

private final class ActionOwnerToken {}

@MainActor
struct ExtensionActionRegistryTests {
    @Test func builtInCatalogContainsAllSection82Actions() {
        let registry = ExtensionActionRegistry()
        let names = Set(registry.list(includeBuiltIn: true).map(\.name))

        let expected: Set<String> = [
            "tab.new", "tab.close", "tab.next", "tab.previous", "tab.goto",
            "pane.split", "pane.close", "pane.zoom", "pane.focus", "pane.resize", "pane.swap", "pane.send_key",
            "workspace.switch", "workspace.new",
            "palette.open", "quick_input.toggle", "inspector.toggle", "sidebar.toggle",
            "config.reload",
        ]
        #expect(expected.isSubset(of: names))
    }

    @Test func registerUnregisterListAndNameValidation() throws {
        let store = ExtensionCommandStore()
        let registry = ExtensionActionRegistry(commandStore: store)
        let owner = ActionOwnerToken()
        let connID = ObjectIdentifier(owner)

        // Valid user action registers and appears in ExtensionCommandStore with stable ID.
        let registered = try registry.register(
            params: .init(
                name: "open_project",
                title: "Open Project…",
                description: "Pick a project via zoxide",
                category: "Workflows",
                keywords: ["zoxide", "dir"]
            ),
            principal: .user,
            ownerConnectionID: connID
        )
        #expect(registered.name == "open_project")
        #expect(registry.action(named: "open_project")?.title == "Open Project…")
        #expect(registry.list(includeBuiltIn: false).map(\.name) == ["open_project"])

        // Invalid user action name rejected.
        #expect(throws: OMGControlError.self) {
            try registry.register(
                params: .init(name: "Bad-Name!", title: "Invalid"),
                principal: .user,
                ownerConnectionID: connID
            )
        }

        // Overriding built-in action rejected.
        #expect(throws: OMGControlError.self) {
            try registry.register(
                params: .init(name: "pane.split", title: "Hijack"),
                principal: .user,
                ownerConnectionID: connID
            )
        }

        // Plugin action auto-prefixed with `<plugin-id>.`.
        let pluginOwner = ActionOwnerToken()
        let pluginConn = ObjectIdentifier(pluginOwner)
        let pluginEntry = try registry.register(
            params: .init(name: "show_ports", title: "Show Ports"),
            principal: .plugin(id: "com.example.ports"),
            ownerConnectionID: pluginConn
        )
        #expect(pluginEntry.name == "com.example.ports.show_ports")

        // Unregister removes action.
        let removed = try registry.unregister(name: "open_project", principal: .user, ownerConnectionID: connID)
        #expect(removed == true)
        #expect(registry.action(named: "open_project") == nil)
    }

    @Test func extensionCommandStoreUsesStableActionNameIDsAndIncludesReloadLuaConfig() throws {
        let store = ExtensionCommandStore()
        let registry = ExtensionActionRegistry(commandStore: store)
        let owner = ActionOwnerToken()
        let connID = ObjectIdentifier(owner)

        // Even with no Lua actions, Reload Lua Config is always present with stable ID.
        let initialOptions = store.paletteOptions { _ in }
        #expect(initialOptions.map(\.id) == ["config.reload"])
        #expect(initialOptions.first?.title == "Reload Lua Config")

        try registry.register(
            params: .init(name: "scratch_toggle", title: "Toggle Scratch"),
            principal: .user,
            ownerConnectionID: connID
        )
        try registry.register(
            params: .init(name: "hidden_action", title: "Hidden", palette: false),
            principal: .user,
            ownerConnectionID: connID
        )

        let firstRender = store.paletteOptions { _ in }
        let secondRender = store.paletteOptions { _ in }

        #expect(firstRender.map(\.id) == ["config.reload", "scratch_toggle"])
        #expect(firstRender.map(\.id) == secondRender.map(\.id))
        #expect(!firstRender.contains(where: { $0.id == "hidden_action" }))

        var invoked: [String] = []
        let options = store.paletteOptions { invoked.append($0) }
        options.first(where: { $0.id == "scratch_toggle" })?.action()
        options.first(where: { $0.id == "config.reload" })?.action()
        #expect(invoked == ["scratch_toggle", "config.reload"])
    }

    @Test func invokeForwardsLuaActionToOwningConnectionViaControlService() async throws {
        let socketDir = URL(fileURLWithPath: "/tmp")
            .appendingPathComponent("omg-ext-action-\(UUID().uuidString.prefix(8))", isDirectory: true)
        let socketPath = socketDir.appendingPathComponent("v1.sock").path
        defer { try? FileManager.default.removeItem(at: socketDir) }

        let store = ExtensionCommandStore()
        let registry = ExtensionActionRegistry(commandStore: store)
        let service = OMGControlService()
        service.actionRegistry = registry
        service.start(path: socketPath)
        defer { service.stop() }

        guard let luaFD = OMGControlSocket.connect(path: socketPath),
              let callerFD = OMGControlSocket.connect(path: socketPath) else {
            Issue.record("Failed to connect test sockets")
            return
        }
        defer {
            Darwin.close(luaFD)
            Darwin.close(callerFD)
        }

        // 1. Handshake both clients as v2 with server_requests
        let hello = OMGControlRequest(
            id: .number(1),
            method: "client.hello",
            params: .object([
                "protocol": .object(["min": .int(2), "max": .int(2)]),
                "client": .object(["kind": .string("lua"), "name": .string("test-lua")]),
                "capabilities": .array([.string("actions")]),
                "features": .array([.string("server_requests"), .string("cancel")]),
            ])
        )
        #expect(OMGControlSocket.writeAll(luaFD, try hello.frame() + Data([0x0A])))
        #expect(OMGControlSocket.writeAll(callerFD, try hello.frame() + Data([0x0A])))
        _ = await Self.readLine(fd: luaFD)
        _ = await Self.readLine(fd: callerFD)

        // 2. luaFD registers `greet_user`
        let registerReq = OMGControlRequest(
            id: .number(2),
            method: "action.register",
            params: .object([
                "name": .string("greet_user"),
                "title": .string("Greet User"),
            ])
        )
        #expect(OMGControlSocket.writeAll(luaFD, try registerReq.frame() + Data([0x0A])))
        let regLine = try #require(await Self.readLine(fd: luaFD))
        let regResp = try JSONDecoder().decode(OMGControlResponse.self, from: regLine)
        #expect(regResp.error == nil)
        #expect(regResp.result?["registered"] == .bool(true))

        // 3. callerFD invokes `greet_user`; host forwards `action.invoke` server request to luaFD
        let invokeReq = OMGControlRequest(
            id: .number(3),
            method: "action.invoke",
            params: .object([
                "name": .string("greet_user"),
                "args": .object(["who": .string("world")]),
            ])
        )
        #expect(OMGControlSocket.writeAll(callerFD, try invokeReq.frame() + Data([0x0A])))

        let serverReqLine = try #require(await Self.readLine(fd: luaFD))
        let serverReq = try JSONDecoder().decode(OMGControlRequest.self, from: serverReqLine)
        #expect(serverReq.method == "action.invoke")
        #expect(serverReq.params?["name"] == .string("greet_user"))

        // 4. luaFD replies to host server request; callerFD receives the result
        let luaReply = OMGControlResponse.success(serverReq.id, .object(["greeting": .string("hello world")]))
        #expect(OMGControlSocket.writeAll(luaFD, luaReply.frame() + Data([0x0A])))

        let callerLine = try #require(await Self.readLine(fd: callerFD))
        let callerResp = try JSONDecoder().decode(OMGControlResponse.self, from: callerLine)
        #expect(callerResp.error == nil)
        #expect(callerResp.result?["greeting"] == .string("hello world"))

        // 5. Read-only settings.get succeeds
        let settingsReq = OMGControlRequest(
            id: .number(4),
            method: "settings.get",
            params: .object(["key": .string("tabs.layout")])
        )
        #expect(OMGControlSocket.writeAll(callerFD, try settingsReq.frame() + Data([0x0A])))
        let settingsLine = try #require(await Self.readLine(fd: callerFD))
        let settingsResp = try JSONDecoder().decode(OMGControlResponse.self, from: settingsLine)
        #expect(settingsResp.error == nil)
        #expect(settingsResp.result?["key"] == .string("tabs.layout"))
    }

    private static func readLine(fd: Int32, timeoutMs: Int32 = 3_000) async -> Data? {
        await Task.detached {
            var buffer = Data()
            var byte: UInt8 = 0
            var pfd = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
            while true {
                let ready = poll(&pfd, 1, timeoutMs)
                guard ready > 0 else { return nil }
                let count = read(fd, &byte, 1)
                if count < 0, errno == EINTR { continue }
                guard count == 1 else { return nil }
                if byte == 0x0A { return buffer }
                buffer.append(byte)
            }
        }.value
    }
}
