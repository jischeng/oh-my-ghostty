import AppKit
import Foundation
import Testing
@testable import Ghostty

struct OMGKeyNotationTests {
    @Test func parsesAndCanonicalizesModifiersAndAliases() throws {
        #expect(try OMGKeyChord(parsing: "cmd+shift+p").canonical == "cmd+shift+p")
        #expect(try OMGKeyChord(parsing: "shift+super+P").canonical == "cmd+shift+p")
        #expect(try OMGKeyChord(parsing: "opt+control+command+shift+k").canonical == "cmd+ctrl+alt+shift+k")
        #expect(try OMGKeyChord(parsing: "option+ctrl+a").canonical == "ctrl+alt+a")
        #expect(try OMGKeyChord(parsing: "meta+1").canonical == "cmd+1")
    }

    @Test func parsesSpecialKeysAndAliases() throws {
        #expect(try OMGKeyChord(parsing: "escape").canonical == "esc")
        #expect(try OMGKeyChord(parsing: "esc").isEscape)
        #expect(try OMGKeyChord(parsing: "return").canonical == "enter")
        #expect(try OMGKeyChord(parsing: "ctrl+space").canonical == "ctrl+space")
        #expect(try OMGKeyChord(parsing: "bs").canonical == "backspace")
        #expect(try OMGKeyChord(parsing: "del").canonical == "delete")
        #expect(try OMGKeyChord(parsing: "arrow_left").canonical == "left")
        #expect(try OMGKeyChord(parsing: "arrow_right").canonical == "right")
        #expect(try OMGKeyChord(parsing: "page_up").canonical == "pageup")
        #expect(try OMGKeyChord(parsing: "pgdn").canonical == "pagedown")
        #expect(try OMGKeyChord(parsing: "cmd+f12").canonical == "cmd+f12")
        #expect(try OMGKeyChord(parsing: "cmd+plus").canonical == "cmd++")
        #expect(try OMGKeyChord(parsing: "cmd++").canonical == "cmd++")
    }

    @Test func parsesPhysicalKeyCodes() throws {
        let chord = try OMGKeyChord(parsing: "cmd+code:KeyA")
        #expect(chord.modifiers == .cmd)
        #expect(chord.key == .physical("KeyA"))
        #expect(chord.canonical == "cmd+code:KeyA")

        // Case normalization for known DOM codes
        #expect(try OMGKeyChord(parsing: "super+code:keya").canonical == "cmd+code:KeyA")
        #expect(try OMGKeyChord(parsing: "code:escape").isEscape)
    }

    @Test func parsesSequencesAndModePrefixes() throws {
        let seq = try OMGKeyBindingSpec(parsing: "ctrl+b>c")
        #expect(seq.mode == nil)
        #expect(seq.sequence.chords.count == 2)
        #expect(seq.canonical == "ctrl+b>c")

        let modeSingle = try OMGKeyBindingSpec(parsing: "resize/left")
        #expect(modeSingle.mode == "resize")
        #expect(modeSingle.sequence.chords.count == 1)
        #expect(modeSingle.canonical == "resize/left")

        let modeSeq = try OMGKeyBindingSpec(parsing: "resize/ctrl+b>shift+5")
        #expect(modeSeq.mode == "resize")
        #expect(modeSeq.sequence.chords.count == 2)
        #expect(modeSeq.canonical == "resize/ctrl+b>shift+5")

        // Bare `/` and `cmd+/` must NOT be misinterpreted as mode prefixes.
        let slash = try OMGKeyBindingSpec(parsing: "/")
        #expect(slash.mode == nil)
        #expect(slash.canonical == "/")

        let cmdSlash = try OMGKeyBindingSpec(parsing: "cmd+/")
        #expect(cmdSlash.mode == nil)
        #expect(cmdSlash.canonical == "cmd+/")

        let modeCmdSlash = try OMGKeyBindingSpec(parsing: "nav/cmd+/")
        #expect(modeCmdSlash.mode == "nav")
        #expect(modeCmdSlash.canonical == "nav/cmd+/")
    }

    @Test func rejectsInvalidKeyNotations() {
        let invalidInputs = [
            "",
            "   ",
            "cmd+",
            "cmd+cmd+a",
            "super+cmd+a",
            "hyper+a",
            "ctrl+b>",
            ">c",
            "ctrl+b>>c",
            "resize/",
            "bad mode/a",
            "code:",
            "code:123",
            "unknownkeyname",
        ]
        for input in invalidInputs {
            #expect(throws: (any Error).self, "Expected `\(input)` to fail parsing") {
                _ = try OMGKeyBindingSpec(parsing: input)
            }
        }
    }

    @Test func convertsNSEventToLogicalAndPhysicalChords() throws {
        let cmdShiftP = try #require(NSEvent.keyEvent(
            with: .keyDown,
            location: .zero,
            modifierFlags: [.command, .shift],
            timestamp: 0,
            windowNumber: 0,
            context: nil,
            characters: "P",
            charactersIgnoringModifiers: "P",
            isARepeat: false,
            keyCode: 35
        ))
        #expect(OMGKeyChord(event: cmdShiftP)?.canonical == "cmd+shift+p")
        #expect(OMGKeyChord.physicalChord(for: cmdShiftP)?.canonical == "cmd+shift+code:KeyP")

        let esc = try #require(NSEvent.keyEvent(
            with: .keyDown,
            location: .zero,
            modifierFlags: [],
            timestamp: 0,
            windowNumber: 0,
            context: nil,
            characters: "\u{1b}",
            charactersIgnoringModifiers: "\u{1b}",
            isARepeat: false,
            keyCode: 53
        ))
        #expect(OMGKeyChord(event: esc)?.canonical == "esc")
        #expect(OMGKeyChord(event: esc)?.isEscape == true)

        // Shift+5 on US keyboard produces `%` in charactersIgnoringModifiers, while keyCode 23 is Digit5.
        let shift5 = try #require(NSEvent.keyEvent(
            with: .keyDown,
            location: .zero,
            modifierFlags: [.shift],
            timestamp: 0,
            windowNumber: 0,
            context: nil,
            characters: "%",
            charactersIgnoringModifiers: "%",
            isARepeat: false,
            keyCode: 23
        ))
        let candidates = OMGKeyChord.matchingChords(for: shift5).map(\.canonical)
        #expect(candidates.contains("shift+5"))
        #expect(candidates.contains("shift+code:Digit5"))
    }

    @Test func convertsOMGKeyboardShortcutToChord() throws {
        let shortcut = OMGKeyboardShortcut(key: "e", modifiers: [.command, .shift])
        let chord = try #require(OMGKeyChord(shortcut: shortcut))
        #expect(chord.canonical == "cmd+shift+e")
        #expect(chord.toOMGKeyboardShortcut() == shortcut)
    }

    @Test func sharedKeyNotationFixturesMatchOMGKeyNotation() throws {
        struct KeysFixture: Decodable {
            struct ChordCase: Decodable {
                let modifiers: [String]
                let keyKind: String
                let key: String
                let canonical: String
                enum CodingKeys: String, CodingKey {
                    case modifiers
                    case keyKind = "key_kind"
                    case key
                    case canonical
                }
            }
            struct ValidCase: Decodable {
                let name: String
                let input: String
                let canonical: String
                let kind: String
                let mode: String?
                let chords: [ChordCase]
            }
            struct InvalidCase: Decodable {
                let name: String
                let input: String
                let expectedErrorKind: String
                enum CodingKeys: String, CodingKey {
                    case name
                    case input
                    case expectedErrorKind = "expected_error_kind"
                }
            }
            let schemaVersion: Int
            let validSpecs: [ValidCase]
            let invalidSpecs: [InvalidCase]
            enum CodingKeys: String, CodingKey {
                case schemaVersion = "schema_version"
                case validSpecs = "valid_specs"
                case invalidSpecs = "invalid_specs"
            }
        }

        let repoRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let data = try Data(contentsOf: repoRoot.appendingPathComponent("control-protocol/schema/fixtures/keys.json"))
        let fixture = try JSONDecoder().decode(KeysFixture.self, from: data)
        #expect(!fixture.validSpecs.isEmpty)
        #expect(!fixture.invalidSpecs.isEmpty)

        for testCase in fixture.validSpecs {
            let parsed = try OMGKeyBindingSpec(parsing: testCase.input)
            #expect(parsed.canonical == testCase.canonical, "Canonical mismatch for \(testCase.name)")
            #expect(parsed.mode == testCase.mode, "Mode mismatch for \(testCase.name)")
            #expect(parsed.sequence.chords.count == testCase.chords.count, "Chord count mismatch for \(testCase.name)")
            for (actual, expected) in zip(parsed.sequence.chords, testCase.chords) {
                #expect(actual.canonical == expected.canonical, "Chord canonical mismatch for \(testCase.name)")
                switch expected.keyKind {
                case "physical":
                    #expect(actual.key == .physical(expected.key), "Physical key mismatch for \(testCase.name)")
                case "logical":
                    #expect(actual.key == .logical(expected.key), "Logical key mismatch for \(testCase.name)")
                default:
                    Issue.record("Unknown key_kind `\(expected.keyKind)` in \(testCase.name)")
                }
            }
        }

        for testCase in fixture.invalidSpecs {
            #expect(
                throws: (any Error).self,
                "Expected invalid fixture \(testCase.name) (`\(testCase.input)`) to fail parsing"
            ) {
                _ = try OMGKeyBindingSpec(parsing: testCase.input)
            }
        }
    }
}
