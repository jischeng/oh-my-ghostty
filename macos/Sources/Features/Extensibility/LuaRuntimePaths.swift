import Foundation

/// Channel-isolated filesystem paths for the `omg-lua` runtime and `init.lua`.
///
/// Uses the exact same channel logic as `OhMyGhosttySettings` (`OMGApplicationEnvironment`)
/// so Dev installs (`debug`, `debug-workspace`, `debug-pty`) never read Release `init.lua`
/// or share Lua state directories with Release.
enum LuaRuntimePaths {
    /// Returns the `~/.config/<dir>` directory name for `channel`, matching
    /// `OMGApplicationEnvironment.settingsFileURL(homeURL:development:)`.
    static func configDirectoryName(channel: String = OMGApplicationEnvironment.channel()) -> String {
        switch OMGControlSocketPath.normalizedChannel(channel) {
        case "debug-pty":
            return "oh-my-ghostty-dev-pty"
        case "debug-workspace":
            return "oh-my-ghostty-dev-workspace"
        case "debug":
            return "oh-my-ghostty-dev"
        default:
            return "oh-my-ghostty"
        }
    }

    /// `~/.config/oh-my-ghostty[-dev|-dev-workspace|-dev-pty]/`
    static func configDirectoryURL(
        channel: String = OMGApplicationEnvironment.channel(),
        homeURL: URL = FileManager.default.homeDirectoryForCurrentUser
    ) -> URL {
        homeURL
            .appendingPathComponent(".config", isDirectory: true)
            .appendingPathComponent(configDirectoryName(channel: channel), isDirectory: true)
    }

    /// `~/.config/oh-my-ghostty[-dev|-dev-workspace|-dev-pty]/init.lua`
    static func initLuaURL(
        channel: String = OMGApplicationEnvironment.channel(),
        homeURL: URL = FileManager.default.homeDirectoryForCurrentUser
    ) -> URL {
        configDirectoryURL(channel: channel, homeURL: homeURL)
            .appendingPathComponent("init.lua", isDirectory: false)
    }

    /// `~/.config/oh-my-ghostty[-dev|-dev-workspace|-dev-pty]/lua/`
    static func userLuaModulesDirectoryURL(
        channel: String = OMGApplicationEnvironment.channel(),
        homeURL: URL = FileManager.default.homeDirectoryForCurrentUser
    ) -> URL {
        configDirectoryURL(channel: channel, homeURL: homeURL)
            .appendingPathComponent("lua", isDirectory: true)
    }

    /// `<Application Support>/<OMG channel>/`
    static func applicationSupportURL(
        channel: String = OMGApplicationEnvironment.channel(),
        applicationSupportBase: URL? = nil
    ) -> URL {
        let base = applicationSupportBase ?? FileManager.default.urls(
            for: .applicationSupportDirectory,
            in: .userDomainMask
        )[0]
        return base.appendingPathComponent(
            OMGControlSocketPath.supportDirectoryName(channel: channel),
            isDirectory: true
        )
    }

    /// `<Application Support>/<OMG channel>/lua/state/`
    static func stateDirectoryURL(
        channel: String = OMGApplicationEnvironment.channel(),
        applicationSupportBase: URL? = nil
    ) -> URL {
        applicationSupportURL(channel: channel, applicationSupportBase: applicationSupportBase)
            .appendingPathComponent("lua", isDirectory: true)
            .appendingPathComponent("state", isDirectory: true)
    }

    /// `<Application Support>/<OMG channel>/Plugins/`
    static func pluginsDirectoryURL(
        channel: String = OMGApplicationEnvironment.channel(),
        applicationSupportBase: URL? = nil
    ) -> URL {
        applicationSupportURL(channel: channel, applicationSupportBase: applicationSupportBase)
            .appendingPathComponent("Plugins", isDirectory: true)
    }

    /// Bundled `Contents/Resources/bin/omg-lua` URL inside `bundle` (regardless of existence).
    static func bundledBinaryURL(bundle: Bundle = .main) -> URL? {
        bundle.resourceURL?
            .appendingPathComponent("bin", isDirectory: true)
            .appendingPathComponent("omg-lua", isDirectory: false)
    }

    /// Executable path for `Contents/Resources/bin/omg-lua`, or `nil` if not present/executable.
    static func executableBinaryPath(
        bundle: Bundle = .main,
        fileManager: FileManager = .default
    ) -> String? {
        guard let url = bundledBinaryURL(bundle: bundle) else { return nil }
        let path = url.path
        return fileManager.isExecutableFile(atPath: path) ? path : nil
    }

    /// Bundled `Contents/Resources/lua/` directory URL inside `bundle`.
    static func bundledLuaResourcesURL(bundle: Bundle = .main) -> URL? {
        bundle.resourceURL?
            .appendingPathComponent("lua", isDirectory: true)
    }
}
