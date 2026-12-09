import Foundation
import Testing
@testable import Ghostty

struct LuaRuntimePathsTests {
    @Test func devChannelsNeverReadReleaseInitLua() {
        let home = URL(fileURLWithPath: "/Users/tester", isDirectory: true)

        let releasePath = LuaRuntimePaths.initLuaURL(channel: "release", homeURL: home).path
        let devPath = LuaRuntimePaths.initLuaURL(channel: "debug", homeURL: home).path
        let devWorkspacePath = LuaRuntimePaths.initLuaURL(channel: "debug-workspace", homeURL: home).path
        let devPtyPath = LuaRuntimePaths.initLuaURL(channel: "debug-pty", homeURL: home).path

        #expect(releasePath == "/Users/tester/.config/oh-my-ghostty/init.lua")
        #expect(devPath == "/Users/tester/.config/oh-my-ghostty-dev/init.lua")
        #expect(devWorkspacePath == "/Users/tester/.config/oh-my-ghostty-dev-workspace/init.lua")
        #expect(devPtyPath == "/Users/tester/.config/oh-my-ghostty-dev-pty/init.lua")

        #expect(devPath != releasePath)
        #expect(devWorkspacePath != releasePath)
        #expect(devPtyPath != releasePath)
        #expect(Set([releasePath, devPath, devWorkspacePath, devPtyPath]).count == 4)
    }

    @Test func initLuaDirectoryMatchesOhMyGhosttySettingsChannelLogic() {
        let home = URL(fileURLWithPath: "/Users/tester", isDirectory: true)
        let settingsDir = OMGApplicationEnvironment.settingsFileURL(homeURL: home)
            .deletingLastPathComponent()
            .standardizedFileURL
        let luaDir = LuaRuntimePaths.configDirectoryURL(homeURL: home).standardizedFileURL

        #expect(luaDir == settingsDir)
    }

    @Test func stateDirectoriesAreChannelIsolated() {
        let appSupport = URL(fileURLWithPath: "/Users/tester/Library/Application Support", isDirectory: true)

        let releaseState = LuaRuntimePaths.stateDirectoryURL(channel: "release", applicationSupportBase: appSupport).path
        let devState = LuaRuntimePaths.stateDirectoryURL(channel: "debug", applicationSupportBase: appSupport).path
        let workspaceState = LuaRuntimePaths.stateDirectoryURL(channel: "debug-workspace", applicationSupportBase: appSupport).path
        let ptyState = LuaRuntimePaths.stateDirectoryURL(channel: "debug-pty", applicationSupportBase: appSupport).path

        #expect(releaseState == "/Users/tester/Library/Application Support/OMG/lua/state")
        #expect(devState == "/Users/tester/Library/Application Support/OMG Dev/lua/state")
        #expect(workspaceState == "/Users/tester/Library/Application Support/OMG Dev Workspace/lua/state")
        #expect(ptyState == "/Users/tester/Library/Application Support/OMG Dev PTY/lua/state")
    }

    @Test func unknownChannelFallsBackToRelease() {
        let home = URL(fileURLWithPath: "/Users/tester", isDirectory: true)
        #expect(
            LuaRuntimePaths.initLuaURL(channel: "unknown-channel", homeURL: home).path ==
                "/Users/tester/.config/oh-my-ghostty/init.lua"
        )
    }
}
