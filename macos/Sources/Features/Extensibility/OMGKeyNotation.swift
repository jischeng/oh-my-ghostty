import AppKit
import Foundation

// MARK: - Errors

enum OMGKeyNotationError: Error, Equatable, Sendable, LocalizedError {
    case empty
    case invalidMode(String)
    case emptyChord
    case duplicateModifier(String)
    case unknownModifier(String)
    case missingKey
    case invalidKey(String)
    case invalidPhysicalCode(String)

    var errorDescription: String? {
        switch self {
        case .empty:
            "Key notation must not be empty"
        case .invalidMode(let mode):
            "Invalid mode name `\(mode)`"
        case .emptyChord:
            "Key sequence contains an empty chord"
        case .duplicateModifier(let mod):
            "Duplicate modifier `\(mod)`"
        case .unknownModifier(let mod):
            "Unknown modifier `\(mod)`"
        case .missingKey:
            "Key chord is missing a key"
        case .invalidKey(let key):
            "Invalid key `\(key)`"
        case .invalidPhysicalCode(let code):
            "Invalid physical key code `\(code)`"
        }
    }
}

// MARK: - Modifiers

/// Canonical modifier set for OMG key notation (Section 10.5).
/// Canonical order: `cmd`, `ctrl`, `alt`, `shift`.
struct OMGKeyModifiers: OptionSet, Hashable, Sendable, Codable {
    let rawValue: UInt8

    static let cmd = OMGKeyModifiers(rawValue: 1 << 0)
    static let ctrl = OMGKeyModifiers(rawValue: 1 << 1)
    static let alt = OMGKeyModifiers(rawValue: 1 << 2)
    static let shift = OMGKeyModifiers(rawValue: 1 << 3)

    init(rawValue: UInt8) {
        self.rawValue = rawValue
    }

    init(nsModifierFlags flags: NSEvent.ModifierFlags) {
        var value: OMGKeyModifiers = []
        if flags.contains(.command) { value.insert(.cmd) }
        if flags.contains(.control) { value.insert(.ctrl) }
        if flags.contains(.option) { value.insert(.alt) }
        if flags.contains(.shift) { value.insert(.shift) }
        self = value
    }

    var nsModifierFlags: NSEvent.ModifierFlags {
        var flags: NSEvent.ModifierFlags = []
        if contains(.cmd) { flags.insert(.command) }
        if contains(.ctrl) { flags.insert(.control) }
        if contains(.alt) { flags.insert(.option) }
        if contains(.shift) { flags.insert(.shift) }
        return flags
    }

    var canonicalParts: [String] {
        var parts: [String] = []
        if contains(.cmd) { parts.append("cmd") }
        if contains(.ctrl) { parts.append("ctrl") }
        if contains(.alt) { parts.append("alt") }
        if contains(.shift) { parts.append("shift") }
        return parts
    }

    static func parse(_ token: String) -> OMGKeyModifiers? {
        switch token.lowercased() {
        case "cmd", "super", "command", "meta":
            return .cmd
        case "ctrl", "control":
            return .ctrl
        case "alt", "opt", "option":
            return .alt
        case "shift":
            return .shift
        default:
            return nil
        }
    }
}

// MARK: - Key Target

/// Either a layout-dependent logical key (`"p"`, `"esc"`, `"f1"`) or a physical
/// DOM key code (`code:KeyA`, `code:Digit1`).
enum OMGKeyTarget: Hashable, Equatable, Sendable {
    case logical(String)
    case physical(String)

    var canonical: String {
        switch self {
        case .logical(let key):
            key
        case .physical(let code):
            "code:\(code)"
        }
    }
}

// MARK: - Key Chord

/// A single key press consisting of optional modifiers and a logical or physical key.
struct OMGKeyChord: Hashable, Equatable, Sendable, Codable {
    let modifiers: OMGKeyModifiers
    let key: OMGKeyTarget

    init(modifiers: OMGKeyModifiers, key: OMGKeyTarget) {
        self.modifiers = modifiers
        self.key = key
    }

    var canonical: String {
        var parts = modifiers.canonicalParts
        parts.append(key.canonical)
        return parts.joined(separator: "+")
    }

    var isEscape: Bool {
        modifiers.isEmpty && (key == .logical("esc") || key == .physical("Escape"))
    }

    init(parsing raw: String) throws {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { throw OMGKeyNotationError.emptyChord }

        let tokens = Self.splitChordTokens(trimmed)
        guard let keyToken = tokens.last, !keyToken.isEmpty else {
            throw OMGKeyNotationError.missingKey
        }

        var mods: OMGKeyModifiers = []
        for modToken in tokens.dropLast() {
            guard !modToken.isEmpty else {
                throw OMGKeyNotationError.unknownModifier("")
            }
            guard let parsed = OMGKeyModifiers.parse(modToken) else {
                throw OMGKeyNotationError.unknownModifier(modToken)
            }
            if mods.contains(parsed) {
                throw OMGKeyNotationError.duplicateModifier(modToken.lowercased())
            }
            mods.insert(parsed)
        }

        let target = try Self.parseKeyTarget(keyToken)
        self.modifiers = mods
        self.key = target
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        let raw = try container.decode(String.self)
        try self.init(parsing: raw)
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(canonical)
    }

    /// Converts an `OMGKeyboardShortcut` from Settings into an `OMGKeyChord`.
    init?(shortcut: OMGKeyboardShortcut) {
        let mods = OMGKeyModifiers(nsModifierFlags: shortcut.modifiers)
        guard let target = try? Self.parseKeyTarget(shortcut.key) else { return nil }
        self.init(modifiers: mods, key: target)
    }

    /// Converts an `NSEvent` into its primary logical `OMGKeyChord`.
    init?(event: NSEvent) {
        guard event.type == .keyDown else { return nil }
        let mods = OMGKeyModifiers(nsModifierFlags: event.modifierFlags)
        guard let logicalKey = Self.logicalKey(for: event) else { return nil }
        self.init(modifiers: mods, key: .logical(logicalKey))
    }

    /// Converts an `NSEvent` into its physical `code:...` `OMGKeyChord` based on virtual keyCode.
    static func physicalChord(for event: NSEvent) -> OMGKeyChord? {
        guard event.type == .keyDown else { return nil }
        guard let domCode = Self.keyCodeToDOMCode[event.keyCode] else { return nil }
        let mods = OMGKeyModifiers(nsModifierFlags: event.modifierFlags)
        return OMGKeyChord(modifiers: mods, key: .physical(domCode))
    }

    /// Returns candidate chords for matching an `NSEvent` in priority order:
    /// 1. Primary logical chord (layout-aware)
    /// 2. Unshifted logical digit/punctuation chord when Shift is held (so `shift+5` matches `%`)
    /// 3. Physical `code:...` chord (layout-independent)
    static func matchingChords(for event: NSEvent) -> [OMGKeyChord] {
        guard event.type == .keyDown else { return [] }
        var result: [OMGKeyChord] = []
        if let logical = OMGKeyChord(event: event) {
            result.append(logical)
        }
        let mods = OMGKeyModifiers(nsModifierFlags: event.modifierFlags)
        if mods.contains(.shift),
           let unshifted = Self.unshiftedLogicalKey(forKeyCode: event.keyCode) {
            let candidate = OMGKeyChord(modifiers: mods, key: .logical(unshifted))
            if !result.contains(candidate) {
                result.append(candidate)
            }
        }
        if let physical = physicalChord(for: event), !result.contains(physical) {
            result.append(physical)
        }
        return result
    }

    /// Creates a synthetic keyDown `NSEvent` suitable for probing `ghostty_config_key_is_binding`
    /// and `NSMenu` key equivalents.
    func makeSyntheticNSEvent() -> NSEvent? {
        let chars: String
        let keyCode: UInt16
        switch key {
        case .logical(let name):
            guard let mapped = Self.logicalKeyToSynthetic(name) else { return nil }
            chars = mapped.chars
            keyCode = mapped.keyCode
        case .physical(let domCode):
            guard let mappedCode = Self.domCodeToKeyCode[domCode] else { return nil }
            keyCode = mappedCode
            chars = Self.unshiftedLogicalKey(forKeyCode: mappedCode) ?? ""
        }
        return NSEvent.keyEvent(
            with: .keyDown,
            location: .zero,
            modifierFlags: modifiers.nsModifierFlags,
            timestamp: 0,
            windowNumber: 0,
            context: nil,
            characters: chars,
            charactersIgnoringModifiers: chars,
            isARepeat: false,
            keyCode: keyCode
        )
    }

    /// Converts this chord to an `OMGKeyboardShortcut` if it represents a single
    /// printable character with at least one modifier (compatible with Settings storage).
    func toOMGKeyboardShortcut() -> OMGKeyboardShortcut? {
        guard !modifiers.isEmpty else { return nil }
        guard case .logical(let logical) = key, logical.count == 1 else { return nil }
        return OMGKeyboardShortcut(key: logical, modifiers: modifiers.nsModifierFlags)
    }

    // MARK: - Parsing Helpers

    /// Splits a chord string on `+`, allowing `+` itself as the trailing key (e.g. `cmd++` or `+`).
    private static func splitChordTokens(_ raw: String) -> [String] {
        if raw == "+" { return ["+"] }
        if raw.hasSuffix("++") {
            let prefix = String(raw.dropLast(2))
            var parts = prefix.split(separator: "+", omittingEmptySubsequences: false).map(String.init)
            parts.append("+")
            return parts
        }
        return raw.split(separator: "+", omittingEmptySubsequences: false).map(String.init)
    }

    private static func parseKeyTarget(_ rawToken: String) throws -> OMGKeyTarget {
        if rawToken.lowercased().hasPrefix("code:") {
            let code = String(rawToken.dropFirst(5))
            guard let canonicalCode = canonicalPhysicalCode(code) else {
                throw OMGKeyNotationError.invalidPhysicalCode(code)
            }
            return .physical(canonicalCode)
        }

        let lower = rawToken.lowercased()
        if let special = specialKeyAliases[lower] {
            return .logical(special)
        }

        // Single printable non-whitespace character (excluding `>` which is sequence delimiter).
        if lower.count == 1, let scalar = lower.unicodeScalars.first {
            if scalar == ">" {
                throw OMGKeyNotationError.invalidKey(rawToken)
            }
            if !CharacterSet.controlCharacters.contains(scalar) &&
                !CharacterSet.whitespacesAndNewlines.contains(scalar) {
                if lower == "+" {
                    return .logical("plus")
                }
                return .logical(lower)
            }
        }

        throw OMGKeyNotationError.invalidKey(rawToken)
    }

    private static func canonicalPhysicalCode(_ raw: String) -> String? {
        guard !raw.isEmpty else { return nil }
        if let exact = knownDOMCodesByLowercase[raw.lowercased()] {
            return exact
        }
        // Accept valid ASCII identifier DOM codes matching `[A-Za-z][A-Za-z0-9]*`
        // (e.g. `KeyA`, `Digit1`, `Numpad0`, `IntlBackslash`).
        guard let first = raw.unicodeScalars.first,
              CharacterSet.letters.contains(first),
              raw.unicodeScalars.allSatisfy({ CharacterSet.alphanumerics.contains($0) }),
              raw.count <= 32 else {
            return nil
        }
        return raw
    }

    private static func logicalKey(for event: NSEvent) -> String? {
        if let special = specialKeyByKeyCode[event.keyCode] {
            return special
        }
        guard let chars = event.charactersIgnoringModifiers, !chars.isEmpty else {
            return nil
        }
        if chars == " " { return "space" }
        if chars == "\t" { return "tab" }
        if chars == "\r" || chars == "\n" { return "enter" }
        if chars == "\u{1b}" { return "esc" }
        if chars == "\u{7f}" || chars == "\u{08}" { return "backspace" }
        if chars == "+" { return "plus" }
        let lower = chars.lowercased()
        guard lower.count == 1 else { return nil }
        return lower
    }

    private static func unshiftedLogicalKey(forKeyCode keyCode: UInt16) -> String? {
        keyCodeToUnshiftedChar[keyCode]
    }

    private static func logicalKeyToSynthetic(_ name: String) -> (chars: String, keyCode: UInt16)? {
        switch name {
        case "esc": return ("\u{1b}", 53)
        case "tab": return ("\t", 48)
        case "enter": return ("\r", 36)
        case "space": return (" ", 49)
        case "backspace": return ("\u{7f}", 51)
        case "delete": return ("\u{f728}", 117)
        case "left": return ("\u{f702}", 123)
        case "right": return ("\u{f703}", 124)
        case "down": return ("\u{f701}", 125)
        case "up": return ("\u{f700}", 126)
        case "home": return ("\u{f729}", 115)
        case "end": return ("\u{f72b}", 119)
        case "pageup": return ("\u{f72c}", 116)
        case "pagedown": return ("\u{f72d}", 121)
        case "plus": return ("+", 24)
        default:
            if let fCode = functionKeyToKeyCode[name] {
                return ("", fCode)
            }
            if name.count == 1, let code = unshiftedCharToKeyCode[name] {
                return (name, code)
            }
            if name.count == 1 {
                return (name, 0)
            }
            return nil
        }
    }

    // MARK: - Key Lookup Tables

    private static let specialKeyAliases: [String: String] = [
        "esc": "esc",
        "escape": "esc",
        "tab": "tab",
        "enter": "enter",
        "return": "enter",
        "cr": "enter",
        "space": "space",
        "backspace": "backspace",
        "bs": "backspace",
        "delete": "delete",
        "del": "delete",
        "forward_delete": "delete",
        "up": "up",
        "arrow_up": "up",
        "uparrow": "up",
        "down": "down",
        "arrow_down": "down",
        "downarrow": "down",
        "left": "left",
        "arrow_left": "left",
        "leftarrow": "left",
        "right": "right",
        "arrow_right": "right",
        "rightarrow": "right",
        "home": "home",
        "end": "end",
        "page_up": "pageup",
        "pageup": "pageup",
        "pgup": "pageup",
        "page_down": "pagedown",
        "pagedown": "pagedown",
        "pgdn": "pagedown",
        "plus": "plus",
        "f1": "f1", "f2": "f2", "f3": "f3", "f4": "f4",
        "f5": "f5", "f6": "f6", "f7": "f7", "f8": "f8",
        "f9": "f9", "f10": "f10", "f11": "f11", "f12": "f12",
        "f13": "f13", "f14": "f14", "f15": "f15", "f16": "f16",
        "f17": "f17", "f18": "f18", "f19": "f19", "f20": "f20",
    ]

    private static let specialKeyByKeyCode: [UInt16: String] = [
        36: "enter",
        48: "tab",
        49: "space",
        51: "backspace",
        53: "esc",
        76: "enter",
        96: "f5",
        97: "f6",
        98: "f7",
        99: "f3",
        100: "f8",
        101: "f9",
        103: "f11",
        105: "f13",
        107: "f14",
        109: "f10",
        111: "f12",
        113: "f15",
        115: "home",
        116: "pageup",
        117: "delete",
        118: "f4",
        119: "end",
        120: "f2",
        121: "pagedown",
        122: "f1",
        123: "left",
        124: "right",
        125: "down",
        126: "up",
    ]

    private static let functionKeyToKeyCode: [String: UInt16] = [
        "f1": 122, "f2": 120, "f3": 99, "f4": 118,
        "f5": 96, "f6": 97, "f7": 98, "f8": 100,
        "f9": 101, "f10": 109, "f11": 103, "f12": 111,
        "f13": 105, "f14": 107, "f15": 113,
    ]

    private static let keyCodeToUnshiftedChar: [UInt16: String] = [
        0: "a", 1: "s", 2: "d", 3: "f", 4: "h", 5: "g", 6: "z", 7: "x",
        8: "c", 9: "v", 11: "b", 12: "q", 13: "w", 14: "e", 15: "r",
        16: "y", 17: "t", 18: "1", 19: "2", 20: "3", 21: "4", 22: "6",
        23: "5", 24: "=", 25: "9", 26: "7", 27: "-", 28: "8", 29: "0",
        30: "]", 31: "o", 32: "u", 33: "[", 34: "i", 35: "p", 37: "l",
        38: "j", 39: "'", 40: "k", 41: ";", 42: "\\", 43: ",", 44: "/",
        45: "n", 46: "m", 47: ".", 50: "`",
    ]

    private static let unshiftedCharToKeyCode: [String: UInt16] = {
        var map: [String: UInt16] = [:]
        for (code, char) in keyCodeToUnshiftedChar {
            map[char] = code
        }
        return map
    }()

    /// macOS Carbon virtual keyCode -> W3C UI Events KeyboardEvent.code.
    static let keyCodeToDOMCode: [UInt16: String] = [
        0: "KeyA", 1: "KeyS", 2: "KeyD", 3: "KeyF", 4: "KeyH", 5: "KeyG",
        6: "KeyZ", 7: "KeyX", 8: "KeyC", 9: "KeyV", 11: "KeyB", 12: "KeyQ",
        13: "KeyW", 14: "KeyE", 15: "KeyR", 16: "KeyY", 17: "KeyT",
        18: "Digit1", 19: "Digit2", 20: "Digit3", 21: "Digit4", 22: "Digit6",
        23: "Digit5", 24: "Equal", 25: "Digit9", 26: "Digit7", 27: "Minus",
        28: "Digit8", 29: "Digit0", 30: "BracketRight", 31: "KeyO", 32: "KeyU",
        33: "BracketLeft", 34: "KeyI", 35: "KeyP", 36: "Enter", 37: "KeyL",
        38: "KeyJ", 39: "Quote", 40: "KeyK", 41: "Semicolon", 42: "Backslash",
        43: "Comma", 44: "Slash", 45: "KeyN", 46: "KeyM", 47: "Period",
        48: "Tab", 49: "Space", 50: "Backquote", 51: "Backspace", 53: "Escape",
        76: "NumpadEnter",
        96: "F5", 97: "F6", 98: "F7", 99: "F3", 100: "F8", 101: "F9",
        103: "F11", 105: "F13", 107: "F14", 109: "F10", 111: "F12", 113: "F15",
        115: "Home", 116: "PageUp", 117: "Delete", 118: "F4", 119: "End",
        120: "F2", 121: "PageDown", 122: "F1",
        123: "ArrowLeft", 124: "ArrowRight", 125: "ArrowDown", 126: "ArrowUp",
    ]

    private static let domCodeToKeyCode: [String: UInt16] = {
        var map: [String: UInt16] = [:]
        for (code, dom) in keyCodeToDOMCode {
            map[dom] = code
        }
        return map
    }()

    private static let knownDOMCodesByLowercase: [String: String] = {
        var map: [String: String] = [:]
        for dom in keyCodeToDOMCode.values {
            map[dom.lowercased()] = dom
        }
        return map
    }()
}

// MARK: - Key Sequence

/// One or more `OMGKeyChord`s separated by `>` (e.g. `ctrl+b>c`).
struct OMGKeySequence: Hashable, Equatable, Sendable, Codable {
    let chords: [OMGKeyChord]

    init(chords: [OMGKeyChord]) throws {
        guard !chords.isEmpty else { throw OMGKeyNotationError.empty }
        self.chords = chords
    }

    init(parsing raw: String) throws {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { throw OMGKeyNotationError.empty }
        let parts = trimmed.split(separator: ">", omittingEmptySubsequences: false).map(String.init)
        var parsed: [OMGKeyChord] = []
        parsed.reserveCapacity(parts.count)
        for part in parts {
            parsed.append(try OMGKeyChord(parsing: part))
        }
        self.chords = parsed
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        let raw = try container.decode(String.self)
        try self.init(parsing: raw)
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(canonical)
    }

    var canonical: String {
        chords.map(\.canonical).joined(separator: ">")
    }

    var isSingle: Bool {
        chords.count == 1
    }
}

// MARK: - Key Binding Spec

/// Full key binding specification with optional `mode/` prefix and `>` sequence
/// (e.g. `cmd+shift+p`, `ctrl+b>c`, `resize/left`, `resize/ctrl+b>c`).
struct OMGKeyBindingSpec: Hashable, Equatable, Sendable, Codable {
    let mode: String?
    let sequence: OMGKeySequence

    init(mode: String?, sequence: OMGKeySequence) throws {
        if let mode {
            let normalized = mode.lowercased()
            guard Self.isValidModeName(normalized) else {
                throw OMGKeyNotationError.invalidMode(mode)
            }
            self.mode = normalized
        } else {
            self.mode = nil
        }
        self.sequence = sequence
    }

    init(parsing raw: String) throws {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { throw OMGKeyNotationError.empty }

        if let slashIndex = trimmed.firstIndex(of: "/") {
            let prefix = String(trimmed[..<slashIndex])
            let remainder = String(trimmed[trimmed.index(after: slashIndex)...])
            // Distinguish `mode/key` (e.g. `resize/left`, `resize/cmd+/`) from bare `/` or `cmd+/`.
            // Bare `/` has empty prefix; `cmd+/` has `+` in prefix.
            if !prefix.isEmpty, !prefix.contains("+"), !prefix.contains(">") {
                let normalizedMode = prefix.lowercased()
                guard Self.isValidModeName(normalizedMode) else {
                    throw OMGKeyNotationError.invalidMode(prefix)
                }
                guard !remainder.isEmpty else {
                    throw OMGKeyNotationError.missingKey
                }
                self.mode = normalizedMode
                self.sequence = try OMGKeySequence(parsing: remainder)
                return
            }
        }

        self.mode = nil
        self.sequence = try OMGKeySequence(parsing: trimmed)
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        let raw = try container.decode(String.self)
        try self.init(parsing: raw)
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(canonical)
    }

    var canonical: String {
        if let mode {
            return "\(mode)/\(sequence.canonical)"
        }
        return sequence.canonical
    }

    static func isValidModeName(_ name: String) -> Bool {
        guard !name.isEmpty, name.count <= 64 else { return false }
        guard let first = name.unicodeScalars.first else { return false }
        let isStart = (first >= "a" && first <= "z") || (first >= "0" && first <= "9")
        guard isStart else { return false }
        return name.unicodeScalars.allSatisfy { scalar in
            (scalar >= "a" && scalar <= "z") ||
                (scalar >= "0" && scalar <= "9") ||
                scalar == "_" || scalar == "-"
        }
    }
}
