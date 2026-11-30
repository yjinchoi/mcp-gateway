// A runnable example (macOS): serves a small MCP server through the gateway.
//   swift run mcp-gateway-demo ws://localhost:8080/tunnel mgw_app_xxx
import Foundation
import MCPGatewayKit

let args = CommandLine.arguments
guard args.count >= 3, let url = URL(string: args[1]) else {
    FileHandle.standardError.write(Data("usage: mcp-gateway-demo <tunnel-url> <app-token>\n".utf8))
    exit(2)
}

let server = MCPServer(name: "MCPGatewayDemo", version: "1.0.0", instructions: "Demo server running behind MCP Gateway.")

struct AddArgs: Decodable { let a: Double; let b: Double }

server.addTool(
    name: "add",
    description: "Adds two numbers",
    inputSchema: ["type": "object", "properties": ["a": ["type": "number"], "b": ["type": "number"]], "required": ["a", "b"]]
) { ctx in
    let p = try ctx.decode(AddArgs.self)
    return .text("\(p.a + p.b)")
}

server.addTool(name: "device_info", description: "Returns information about the device running the app") { ctx in
    try .json([
        "host": ProcessInfo.processInfo.hostName,
        "os": ProcessInfo.processInfo.operatingSystemVersionString,
        "agent": ctx.agentLabel,
    ])
}

server.addTool(
    name: "countdown",
    description: "Counts down with progress notifications",
    inputSchema: ["type": "object", "properties": ["from": ["type": "integer"]]]
) { ctx in
    let n = ctx.arguments["from"]?.intValue ?? 3
    for i in 0..<n {
        try await Task.sleep(nanoseconds: 100_000_000)
        await ctx.reportProgress(Double(i + 1), total: Double(n), message: "\(n - i - 1) left")
    }
    return .text("liftoff")
}

server.addTool(name: "fail", description: "Always fails") { _ in
    struct Boom: LocalizedError { var errorDescription: String? { "something went wrong" } }
    throw Boom()
}

server.addResource(uri: "demo://readme", name: "README", mimeType: "text/markdown") { uri in
    [.text("# Demo\nServed from Swift.", uri: uri, mimeType: "text/markdown")]
}

server.addPrompt(name: "greet", description: "Greets someone", arguments: [("name", "Who to greet", true)]) { args in
    [PromptMessage(text: "Say hello to \(args["name"] ?? "world")")]
}

let gateway = GatewayClient(url: url, token: args[2], server: server)
Task {
    await gateway.setStateHandler { state in print("state:", state) }
    gateway.start()
}
dispatchMain()
