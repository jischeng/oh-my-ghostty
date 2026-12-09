import Foundation
import Testing
@testable import Ghostty

/// Shared contract tests loading `control-protocol/schema/` and
/// `control-protocol/schema/fixtures/frames.json` so the exact same vectors
/// pass on both Rust and Swift.
struct OMGControlContractFixtureTests {
    private static func repoRootURL() -> URL {
        // #filePath is <repo>/macos/Tests/Extensibility/OMGControlContractFixtureTests.swift
        URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent() // Extensibility
            .deletingLastPathComponent() // Tests
            .deletingLastPathComponent() // macos
            .deletingLastPathComponent() // <repo>
    }

    private static func loadSchemaFile(_ relativePath: String) throws -> Data {
        let url = repoRootURL().appendingPathComponent(relativePath)
        _ = try? FileManager.default.contentsOfDirectory(atPath: url.deletingLastPathComponent().path)
        return try Data(contentsOf: url, options: .uncached)
    }

    // MARK: - Frame Fixture Models

    private struct FramesFixture: Decodable {
        let schemaVersion: Int
        let validFrames: [ValidFrameCase]
        let invalidFrames: [InvalidFrameCase]

        enum CodingKeys: String, CodingKey {
            case schemaVersion = "schema_version"
            case validFrames = "valid_frames"
            case invalidFrames = "invalid_frames"
        }
    }

    private struct ValidFrameCase: Decodable {
        let name: String
        let kind: String
        let idNumber: Int?
        let idString: String?
        let method: String?
        let isError: Bool?
        let errorCode: Int?
        let ndjson: String

        enum CodingKeys: String, CodingKey {
            case name
            case kind
            case idNumber = "id_number"
            case idString = "id_string"
            case method
            case isError = "is_error"
            case errorCode = "error_code"
            case ndjson
        }
    }

    private struct InvalidFrameCase: Decodable {
        let name: String
        let rawLine: String?
        let oversizeBytes: Int?
        let expectedErrorKind: String
        let expectedErrorCode: Int?

        enum CodingKeys: String, CodingKey {
            case name
            case rawLine = "raw_line"
            case oversizeBytes = "oversize_bytes"
            case expectedErrorKind = "expected_error_kind"
            case expectedErrorCode = "expected_error_code"
        }
    }

    // MARK: - Schema Contract Tests

    @Test func sharedValidFrameFixturesDecodeAndRoundTrip() throws {
        let data = try Self.loadSchemaFile("control-protocol/schema/fixtures/frames.json")
        let fixture = try JSONDecoder().decode(FramesFixture.self, from: data)
        #expect(!fixture.validFrames.isEmpty)

        for testCase in fixture.validFrames {
            var framer = OMGControlLineFramer()
            let lines = try framer.append(Data((testCase.ndjson + "\n").utf8))
            #expect(lines.count == 1, "Expected 1 framed line for \(testCase.name)")

            let decoded = try OMGControlFrame.decode(lines[0]).get()
            switch testCase.kind {
            case "request":
                guard case .request(let request) = decoded else {
                    Issue.record("Fixture \(testCase.name): expected request, got \(decoded)")
                    continue
                }
                #expect(request.method == testCase.method, "Method mismatch in \(testCase.name)")
                if let expectedNum = testCase.idNumber {
                    #expect(request.id == .number(expectedNum), "ID mismatch in \(testCase.name)")
                }
                if let expectedStr = testCase.idString {
                    #expect(request.id == .string(expectedStr), "ID mismatch in \(testCase.name)")
                }
                let reencoded = try OMGControlFrame.encode(request)
                let roundTripped = try OMGControlFrame.decode(reencoded).get()
                #expect(roundTripped == decoded, "Round-trip mismatch in \(testCase.name)")

            case "notification":
                guard case .notification(let notification) = decoded else {
                    Issue.record("Fixture \(testCase.name): expected notification, got \(decoded)")
                    continue
                }
                #expect(notification.method == testCase.method, "Method mismatch in \(testCase.name)")
                let reencoded = try OMGControlFrame.encode(notification)
                let roundTripped = try OMGControlFrame.decode(reencoded).get()
                #expect(roundTripped == decoded, "Round-trip mismatch in \(testCase.name)")

            case "response":
                guard case .response(let response) = decoded else {
                    Issue.record("Fixture \(testCase.name): expected response, got \(decoded)")
                    continue
                }
                if let expectedNum = testCase.idNumber {
                    #expect(response.id == .number(expectedNum), "ID mismatch in \(testCase.name)")
                }
                if let expectedStr = testCase.idString {
                    #expect(response.id == .string(expectedStr), "ID mismatch in \(testCase.name)")
                }
                if testCase.isError == true {
                    #expect(response.error != nil, "Expected error in \(testCase.name)")
                    #expect(response.result == nil, "Expected nil result in \(testCase.name)")
                    if let expectedCode = testCase.errorCode {
                        #expect(response.error?.code == expectedCode, "Error code mismatch in \(testCase.name)")
                    }
                } else {
                    #expect(response.result != nil, "Expected result in \(testCase.name)")
                    #expect(response.error == nil, "Expected nil error in \(testCase.name)")
                }
                let reencoded = try OMGControlFrame.encode(response)
                let roundTripped = try OMGControlFrame.decode(reencoded).get()
                #expect(roundTripped == decoded, "Round-trip mismatch in \(testCase.name)")

            default:
                Issue.record("Unknown fixture kind `\(testCase.kind)` in \(testCase.name)")
            }
        }
    }

    @Test func sharedInvalidFrameFixturesFailIdentically() throws {
        let data = try Self.loadSchemaFile("control-protocol/schema/fixtures/frames.json")
        let fixture = try JSONDecoder().decode(FramesFixture.self, from: data)
        #expect(!fixture.invalidFrames.isEmpty)

        for testCase in fixture.invalidFrames {
            if let oversizeBytes = testCase.oversizeBytes {
                var framer = OMGControlLineFramer()
                let oversizedPayload = Data(repeating: UInt8(ascii: "a"), count: oversizeBytes)
                #expect(throws: OMGControlFrame.TooLarge.self) {
                    _ = try framer.append(oversizedPayload)
                }
                continue
            }

            guard let rawLine = testCase.rawLine else {
                Issue.record("Invalid fixture \(testCase.name) missing both raw_line and oversize_bytes")
                continue
            }
            let result = OMGControlFrame.decode(Data(rawLine.utf8))
            guard case .failure(let response) = result else {
                Issue.record("Expected failure for invalid fixture \(testCase.name), got \(result)")
                continue
            }
            if let expectedCode = testCase.expectedErrorCode {
                #expect(
                    response.error?.code == expectedCode,
                    "Error code mismatch for \(testCase.name): got \(String(describing: response.error?.code))"
                )
            }
        }
    }

    @Test func sharedSchemasMatchSwiftCatalogs() throws {
        // 1. Capabilities schema matches PluginCapability (9 plugin capabilities) and is a subset of OMGControlCapability.
        struct CapabilitiesSchema: Decodable {
            struct Entry: Decodable { let name: String }
            let capabilities: [Entry]
        }
        let capSchema = try JSONDecoder().decode(
            CapabilitiesSchema.self,
            from: try Self.loadSchemaFile("control-protocol/schema/capabilities.json")
        )
        let schemaCaps = Set(capSchema.capabilities.map(\.name))
        let pluginCaps = Set(PluginCapability.allCases.map(\.rawValue))
        let controlCaps = Set(OMGControlCapability.allCases.map(\.rawValue))
        #expect(pluginCaps == schemaCaps)
        #expect(schemaCaps.isSubset(of: controlCaps))

        // 2. Events schema matches OMGControlEventTopic and coalesceable flags.
        struct EventsSchema: Decodable {
            struct Entry: Decodable {
                let topic: String
                let coalesceable: Bool
            }
            let topics: [Entry]
        }
        let eventsSchema = try JSONDecoder().decode(
            EventsSchema.self,
            from: try Self.loadSchemaFile("control-protocol/schema/events.json")
        )
        let swiftTopics = Set(OMGControlEventTopic.allCases.map(\.rawValue))
        let schemaTopics = Set(eventsSchema.topics.map(\.topic))
        #expect(swiftTopics == schemaTopics)
        for entry in eventsSchema.topics {
            let swiftTopic = try #require(OMGControlEventTopic(rawValue: entry.topic))
            #expect(
                swiftTopic.isCoalesceable == entry.coalesceable,
                "Coalesceable flag mismatch for \(entry.topic)"
            )
        }

        // 3. Protocol schema matches Swift protocol constants and 5 agent activity states.
        struct ProtocolSchema: Decodable {
            struct Limits: Decodable {
                let maxFrameBytes: Int
                let maxReadBytes: Int
                let maxPendingEvents: Int
                enum CodingKeys: String, CodingKey {
                    case maxFrameBytes = "max_frame_bytes"
                    case maxReadBytes = "max_read_bytes"
                    case maxPendingEvents = "max_pending_events"
                }
            }
            let jsonrpcVersion: String
            let protocolVersion: Int
            let minProtocolVersion: Int
            let maxProtocolVersion: Int
            let limits: Limits
            let agentActivityStates: [String]
            enum CodingKeys: String, CodingKey {
                case jsonrpcVersion = "jsonrpc_version"
                case protocolVersion = "protocol_version"
                case minProtocolVersion = "min_protocol_version"
                case maxProtocolVersion = "max_protocol_version"
                case limits
                case agentActivityStates = "agent_activity_states"
            }
        }
        let protoSchema = try JSONDecoder().decode(
            ProtocolSchema.self,
            from: try Self.loadSchemaFile("control-protocol/schema/protocol.json")
        )
        #expect(protoSchema.jsonrpcVersion == OMGControlProtocol.version)
        #expect(protoSchema.minProtocolVersion == OMGControlProtocol.protocolVersion)
        #expect(protoSchema.maxProtocolVersion == OMGControlProtocol.protocolVersionV2)
        #expect(protoSchema.protocolVersion == OMGControlProtocol.protocolVersionV2)
        #expect(protoSchema.limits.maxFrameBytes == OMGControlProtocol.maximumFrameBytes)
        #expect(protoSchema.limits.maxReadBytes == OMGControlProtocol.maximumReadBytes)
        #expect(protoSchema.limits.maxPendingEvents == OMGControlSendQueueLimits.default.maxEventFrames)
        #expect(
            Set(protoSchema.agentActivityStates) == Set(TabActivityState.allCases.map(\.rawValue))
        )

        // 4. Every Swift OMGControlProtocol.Method is documented in control-protocol/schema/methods.json.
        struct MethodsSchema: Decodable {
            struct Entry: Decodable { let name: String }
            let methods: [Entry]
        }
        let methodsSchema = try JSONDecoder().decode(
            MethodsSchema.self,
            from: try Self.loadSchemaFile("control-protocol/schema/methods.json")
        )
        let schemaMethods = Set(methodsSchema.methods.map(\.name))
        let swiftMethods = Set(OMGControlProtocol.Method.allCases.map(\.rawValue))
        #expect(swiftMethods.isSubset(of: schemaMethods))
    }
}
