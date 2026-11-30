import XCTest
@testable import MCPGatewayKit

final class MCPServerTests: XCTestCase {
    let info = MCPServer.SessionInfo(sessionId: "s1", agentLabel: "test", clientInfo: nil)

    func makeServer() -> MCPServer {
        let s = MCPServer(name: "T", version: "1.2.3")
        s.addTool(name: "echo", description: "echo", inputSchema: ["type": "object"]) { ctx in
            .text(ctx.arguments["msg"]?.stringValue ?? "")
        }
        s.addTool(name: "boom", description: "throws") { _ in throw URLError(.badURL) }
        return s
    }

    func testInitializeNegotiatesVersion() async throws {
        let s = makeServer()
        let r = try await s.handle(method: "initialize", params: ["protocolVersion": "2025-06-18"], session: info, progress: nil)
        XCTAssertEqual(r["protocolVersion"], "2025-06-18")
        XCTAssertEqual(r["serverInfo"]?["version"], "1.2.3")
        XCTAssertNotNil(r["capabilities"]?["tools"])
        XCTAssertNil(r["capabilities"]?["resources"])
        let r2 = try await s.handle(method: "initialize", params: ["protocolVersion": "1999-01-01"], session: info, progress: nil)
        XCTAssertEqual(r2["protocolVersion"]?.stringValue, MCPServer.supportedProtocolVersions[0])
    }

    func testToolsListAndCall() async throws {
        let s = makeServer()
        let list = try await s.handle(method: "tools/list", params: nil, session: info, progress: nil)
        XCTAssertEqual(list["tools"]?.arrayValue?.compactMap { $0["name"]?.stringValue }, ["echo", "boom"])
        let r = try await s.handle(method: "tools/call", params: ["name": "echo", "arguments": ["msg": "hi"]], session: info, progress: nil)
        XCTAssertEqual(r["content"]?.arrayValue?.first?["text"], "hi")
        // Handler errors become in-band tool errors.
        let e = try await s.handle(method: "tools/call", params: ["name": "boom"], session: info, progress: nil)
        XCTAssertEqual(e["isError"], true)
    }

    func testUnknownMethodAndTool() async {
        let s = makeServer()
        do {
            _ = try await s.handle(method: "nope", params: nil, session: info, progress: nil)
            XCTFail()
        } catch let e as MCPError { XCTAssertEqual(e.code, -32601) } catch { XCTFail() }
        do {
            _ = try await s.handle(method: "tools/call", params: ["name": "missing"], session: info, progress: nil)
            XCTFail()
        } catch let e as MCPError { XCTAssertEqual(e.code, -32602) } catch { XCTFail() }
    }

    func testJSONValueRoundTripKeepsIntegers() throws {
        let v: JSONValue = ["id": 7, "x": 1.5, "s": "a", "n": nil, "b": true, "arr": [1, 2]]
        let text = String(decoding: try JSONEncoder().encode(v), as: UTF8.self)
        XCTAssertTrue(text.contains("\"id\":7"))
        XCTAssertEqual(try JSONDecoder().decode(JSONValue.self, from: Data(text.utf8)), v)
    }
}
