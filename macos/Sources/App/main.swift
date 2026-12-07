import AppKit
import Cocoa
import GhosttyKit

SessionRuntimeHostLauncher.runIfRequested()
if CommandLine.arguments.count == 2, CommandLine.arguments[1] == "--version" {
    let info = Ghostty.info
    let mode: String = switch info.mode {
    case GHOSTTY_BUILD_MODE_DEBUG: ".debug"
    case GHOSTTY_BUILD_MODE_RELEASE_SAFE: ".safe"
    case GHOSTTY_BUILD_MODE_RELEASE_FAST: ".fast"
    case GHOSTTY_BUILD_MODE_RELEASE_SMALL: ".small"
    default: ".unknown"
    }
    FileHandle.standardOutput.write(Data("OMG \(info.version)\n  - build mode : \(mode)\n".utf8))
    exit(0)
}
_ = OMGApplicationEnvironment.initialBundleURL
_ = OMGApplicationEnvironment.initialBundleIdentifier

// Narrow internal delegation hook for `+ssh` invoked by the standalone Rust
// `omg` CLI when full Zig SSH terminfo/remote-agent bootstrap is required.
if CommandLine.arguments.dropFirst().first == "+ssh" {
    if ghostty_init(UInt(CommandLine.argc), CommandLine.unsafeArgv) != GHOSTTY_SUCCESS {
        exit(1)
    }
    ghostty_cli_try_action()
    exit(1)
}

// Initialize Ghostty global state for the GUI app with argv[0] only so CLI
// flags are handled exclusively by the standalone `omg` CLI binary.
var argv0: UnsafeMutablePointer<CChar>? = CommandLine.unsafeArgv[0]
if withUnsafeMutablePointer(to: &argv0, { ghostty_init(1, $0) }) != GHOSTTY_SUCCESS {
    Ghostty.logger.critical("ghostty_init failed")
    exit(1)
}

// CLI actions above remain usable while the GUI runs. Only the PTY GUI owns
// the profile lock, before AppDelegate can load or save workspace state.
let ptyInstance: PTYApplicationInstance?
do {
    ptyInstance = try MainActor.assumeIsolated {
        try PTYApplicationInstance.acquireForCurrentApplication()
    }
} catch PTYApplicationInstance.Failure.alreadyRunning {
    FileHandle.standardError.write(Data(
        "OMG Dev PTY is already running. Quit its existing instance before starting the session launcher.\n".utf8
    ))
    exit(1)
} catch {
    FileHandle.standardError.write(Data(
        "OMG Dev PTY could not lock its restoration profile: \(error).\n".utf8
    ))
    exit(1)
}
withExtendedLifetime(ptyInstance) {
    _ = NSApplicationMain(CommandLine.argc, CommandLine.unsafeArgv)
}
