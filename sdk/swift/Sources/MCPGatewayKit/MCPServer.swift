import Foundation

/// Result of a tool call.
public struct ToolResult: Sendable {
    public var content: [JSONValue]
    public var structuredContent: JSONValue?
    public var isError: Bool

    public init(content: [JSONValue], structuredContent: JSONValue? = nil, isError: Bool = false) {
        self.content = content
        self.structuredContent = structuredContent
        self.isError = isError
    }

    /// A plain text result.
    public static func text(_ text: String, isError: Bool = false) -> ToolResult {
        ToolResult(content: [["type": "text", "text": .string(text)]], isError: isError)
    }

    /// Structured JSON result (also mirrored as text for clients that ignore `structuredContent`).
    public static func json<T: Encodable>(_ value: T) throws -> ToolResult {
        let data = try JSONEncoder().encode(value)
        return ToolResult(
            content: [["type": "text", "text": .string(String(decoding: data, as: UTF8.self))]],
            structuredContent: try JSONDecoder().decode(JSONValue.self, from: data))
    }

    /// An image result (base64-encoded).
    public static func image(_ data: Data, mimeType: String) -> ToolResult {
        ToolResult(content: [["type": "image", "data": .string(data.base64EncodedString()), "mimeType": .string(mimeType)]])
    }

    /// A tool-level error the model can see and react to (not a protocol error).
    public static func error(_ message: String) -> ToolResult { .text(message, isError: true) }

    var json: JSONValue {
        var o: [String: JSONValue] = ["content": .array(content)]
        if let structuredContent { o["structuredContent"] = structuredContent }
        if isError { o["isError"] = true }
        return .object(o)
    }
}

/// Context passed to a tool handler.
public struct ToolContext: Sendable {
    /// Tool arguments sent by the agent.
    public let arguments: [String: JSONValue]
    /// Gateway session id (stable for the lifetime of one agent session).
    public let sessionId: String
    /// Label of the API key the agent used (as configured in the gateway).
    public let agentLabel: String
    /// Info the agent sent in `initialize` (`clientInfo`).
    public let clientInfo: JSONValue?
    let progressSink: (@Sendable (Double, Double?, String?) async -> Void)?

    /// Reports progress if the agent asked for it (no-op otherwise).
    public func reportProgress(_ progress: Double, total: Double? = nil, message: String? = nil) async {
        await progressSink?(progress, total, message)
    }

    /// Decodes the arguments into a `Decodable` struct.
    public func decode<T: Decodable>(_ type: T.Type) throws -> T {
        try JSONValue.object(arguments).decode(T.self)
    }
}

public struct ResourceContents: Sendable {
    public var uri: String
    public var mimeType: String?
    public var text: String?
    public var blob: Data?

    public static func text(_ text: String, uri: String, mimeType: String = "text/plain") -> ResourceContents {
        ResourceContents(uri: uri, mimeType: mimeType, text: text, blob: nil)
    }
    public static func blob(_ data: Data, uri: String, mimeType: String) -> ResourceContents {
        ResourceContents(uri: uri, mimeType: mimeType, text: nil, blob: data)
    }

    var json: JSONValue {
        var o: [String: JSONValue] = ["uri": .string(uri)]
        if let mimeType { o["mimeType"] = .string(mimeType) }
        if let text { o["text"] = .string(text) }
        if let blob { o["blob"] = .string(blob.base64EncodedString()) }
        return .object(o)
    }
}

public struct PromptMessage: Sendable {
    public var role: String
    public var text: String
    public init(role: String = "user", text: String) {
        self.role = role
        self.text = text
    }
}

/// A JSON-RPC error a handler may throw to return a protocol-level error.
public struct MCPError: Error, Sendable {
    public var code: Int
    public var message: String
    public var data: JSONValue?
    public init(code: Int, message: String, data: JSONValue? = nil) {
        self.code = code
        self.message = message
        self.data = data
    }
    public static func invalidParams(_ m: String) -> MCPError { MCPError(code: -32602, message: m) }
    public static func methodNotFound(_ m: String) -> MCPError { MCPError(code: -32601, message: "Method not found: \(m)") }
    public static func internalError(_ m: String) -> MCPError { MCPError(code: -32603, message: m) }
}

/// A minimal MCP server (tools, resources, prompts) living inside the app.
///
/// One `MCPServer` serves every agent session; per-session state such as the negotiated
/// protocol version is handled by the gateway client.
public final class MCPServer: @unchecked Sendable {
    public typealias ToolHandler = @Sendable (ToolContext) async throws -> ToolResult
    public typealias ResourceHandler = @Sendable (String) async throws -> [ResourceContents]
    public typealias PromptHandler = @Sendable ([String: String]) async throws -> [PromptMessage]

    struct Tool {
        var definition: JSONValue
        var handler: ToolHandler
    }
    struct Resource {
        var definition: JSONValue
        var handler: ResourceHandler
    }
    struct Prompt {
        var definition: JSONValue
        var handler: PromptHandler
    }

    public let name: String
    public let version: String
    public let instructions: String?

    private let lock = NSLock()
    private var tools: [(String, Tool)] = []
    private var resources: [(String, Resource)] = []
    private var prompts: [(String, Prompt)] = []

    /// Protocol versions this implementation understands, newest first.
    public static let supportedProtocolVersions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]

    public init(name: String, version: String, instructions: String? = nil) {
        self.name = name
        self.version = version
        self.instructions = instructions
    }

    // MARK: registration

    /// Registers a tool. `inputSchema` is a JSON Schema object describing the arguments.
    public func addTool(
        name: String,
        title: String? = nil,
        description: String,
        inputSchema: JSONValue = ["type": "object", "properties": [:]],
        annotations: JSONValue? = nil,
        handler: @escaping ToolHandler
    ) {
        var def: [String: JSONValue] = ["name": .string(name), "description": .string(description), "inputSchema": inputSchema]
        if let title { def["title"] = .string(title) }
        if let annotations { def["annotations"] = annotations }
        withLock {
            tools.removeAll { $0.0 == name }
            tools.append((name, Tool(definition: .object(def), handler: handler)))
        }
    }

    public func addResource(
        uri: String, name: String, description: String? = nil, mimeType: String? = nil,
        handler: @escaping ResourceHandler
    ) {
        var def: [String: JSONValue] = ["uri": .string(uri), "name": .string(name)]
        if let description { def["description"] = .string(description) }
        if let mimeType { def["mimeType"] = .string(mimeType) }
        withLock {
            resources.removeAll { $0.0 == uri }
            resources.append((uri, Resource(definition: .object(def), handler: handler)))
        }
    }

    public func addPrompt(
        name: String, description: String? = nil, arguments: [(name: String, description: String?, required: Bool)] = [],
        handler: @escaping PromptHandler
    ) {
        var def: [String: JSONValue] = ["name": .string(name)]
        if let description { def["description"] = .string(description) }
        if !arguments.isEmpty {
            def["arguments"] = .array(arguments.map { a in
                var o: [String: JSONValue] = ["name": .string(a.name), "required": .bool(a.required)]
                if let d = a.description { o["description"] = .string(d) }
                return .object(o)
            })
        }
        withLock {
            prompts.removeAll { $0.0 == name }
            prompts.append((name, Prompt(definition: .object(def), handler: handler)))
        }
    }

    private func withLock<T>(_ f: () -> T) -> T {
        lock.lock()
        defer { lock.unlock() }
        return f()
    }

    // MARK: dispatch

    struct SessionInfo: Sendable {
        var sessionId: String
        var agentLabel: String
        var clientInfo: JSONValue?
    }

    /// Handles one JSON-RPC request and returns its `result`, or throws `MCPError`.
    func handle(method: String, params: JSONValue?, session: SessionInfo,
                progress: (@Sendable (Double, Double?, String?) async -> Void)?) async throws -> JSONValue {
        let p = params?.objectValue ?? [:]
        switch method {
        case "initialize":
            let requested = p["protocolVersion"]?.stringValue ?? ""
            let version = Self.supportedProtocolVersions.contains(requested) ? requested : Self.supportedProtocolVersions[0]
            var caps: [String: JSONValue] = [:]
            let (hasTools, hasResources, hasPrompts) = withLock { (!tools.isEmpty, !resources.isEmpty, !prompts.isEmpty) }
            if hasTools { caps["tools"] = ["listChanged": false] }
            if hasResources { caps["resources"] = ["listChanged": false, "subscribe": false] }
            if hasPrompts { caps["prompts"] = ["listChanged": false] }
            var result: [String: JSONValue] = [
                "protocolVersion": .string(version),
                "capabilities": .object(caps),
                "serverInfo": ["name": .string(name), "version": .string(self.version)],
            ]
            if let instructions { result["instructions"] = .string(instructions) }
            return .object(result)

        case "ping":
            return [:]

        case "tools/list":
            return ["tools": .array(withLock { tools.map { $0.1.definition } })]

        case "tools/call":
            guard let name = p["name"]?.stringValue else { throw MCPError.invalidParams("missing tool name") }
            guard let tool = withLock({ tools.first { $0.0 == name }?.1 }) else {
                throw MCPError.invalidParams("Unknown tool: \(name)")
            }
            let ctx = ToolContext(
                arguments: p["arguments"]?.objectValue ?? [:], sessionId: session.sessionId,
                agentLabel: session.agentLabel, clientInfo: session.clientInfo, progressSink: progress)
            do {
                return try await tool.handler(ctx).json
            } catch let e as MCPError {
                throw e
            } catch is CancellationError {
                throw MCPError(code: -32800, message: "Request cancelled")
            } catch {
                // Tool failures are reported in-band so the model can see them.
                return ToolResult.error(error.localizedDescription).json
            }

        case "resources/list":
            return ["resources": .array(withLock { resources.map { $0.1.definition } })]

        case "resources/templates/list":
            return ["resourceTemplates": []]

        case "resources/read":
            guard let uri = p["uri"]?.stringValue else { throw MCPError.invalidParams("missing uri") }
            guard let r = withLock({ resources.first { $0.0 == uri }?.1 }) else {
                throw MCPError(code: -32002, message: "Resource not found: \(uri)")
            }
            return ["contents": .array(try await r.handler(uri).map(\.json))]

        case "prompts/list":
            return ["prompts": .array(withLock { prompts.map { $0.1.definition } })]

        case "prompts/get":
            guard let name = p["name"]?.stringValue else { throw MCPError.invalidParams("missing prompt name") }
            guard let pr = withLock({ prompts.first { $0.0 == name }?.1 }) else {
                throw MCPError.invalidParams("Unknown prompt: \(name)")
            }
            var args: [String: String] = [:]
            for (k, v) in p["arguments"]?.objectValue ?? [:] { args[k] = v.stringValue ?? "" }
            let msgs = try await pr.handler(args)
            return ["messages": .array(msgs.map { ["role": .string($0.role), "content": ["type": "text", "text": .string($0.text)]] })]

        case "logging/setLevel":
            return [:]

        default:
            throw MCPError.methodNotFound(method)
        }
    }
}
