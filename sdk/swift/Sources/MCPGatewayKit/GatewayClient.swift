import Foundation

/// Connection state of a `GatewayClient`.
public enum GatewayState: Sendable, Equatable {
    case idle
    case connecting
    case connected(connectionId: String, serverSlug: String)
    case waitingToReconnect(attempt: Int, delay: TimeInterval)
    /// Terminal: the client stopped and will not reconnect until `start()` is called again.
    case stopped(reason: StopReason)

    public enum StopReason: Sendable, Equatable {
        case requested
        /// The token was rejected or revoked. Issue a new one in the gateway admin UI.
        case unauthorized
    }
}

/// Keeps a tunnel open from the app to an MCP Gateway and serves `server` to every agent session.
///
/// ```swift
/// let gateway = GatewayClient(url: URL(string: "wss://gw.example.com/tunnel")!, token: token, server: server)
/// gateway.start()
/// ```
///
/// iOS suspends sockets of background apps. Call `start()` when the scene becomes active and
/// `stop()` when it moves to the background. The gateway keeps agent sessions alive while the
/// app is away and resumes them when the app reconnects.
public actor GatewayClient {
    public struct Options: Sendable {
        /// Delay before the first reconnect; doubles per failed attempt up to `maxReconnectDelay`.
        public var initialReconnectDelay: TimeInterval = 1
        public var maxReconnectDelay: TimeInterval = 60
        /// WebSocket ping interval used to detect dead connections.
        public var pingInterval: TimeInterval = 25
        /// Sent to the gateway in the `hello` frame and shown in the admin UI.
        public var appName: String? = Bundle.main.infoDictionary?["CFBundleDisplayName"] as? String
            ?? Bundle.main.infoDictionary?["CFBundleName"] as? String
        public var appVersion: String? = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String
        public var bundleId: String? = Bundle.main.bundleIdentifier
        /// Whether to report the device model / OS version to the gateway.
        public var sendDeviceInfo = true
        public init() {}
    }

    public nonisolated let url: URL
    public nonisolated let server: MCPServer
    private let token: String
    private let options: Options
    private let urlSession: URLSession

    public private(set) var state: GatewayState = .idle {
        didSet { if state != oldValue { stateHandler?(state) } }
    }
    private var stateHandler: (@Sendable (GatewayState) -> Void)?

    private var loop: Task<Void, Never>?
    private var socket: URLSessionWebSocketTask?
    private var sessions: [String: SessionState] = [:]
    private var generation = 0

    private struct SessionState {
        var agentLabel: String
        var clientInfo: JSONValue?
        var inflight: [String: Task<Void, Never>] = [:]
    }

    public init(url: URL, token: String, server: MCPServer, options: Options = Options()) {
        self.url = url
        self.token = token
        self.server = server
        self.options = options
        let cfg = URLSessionConfiguration.default
        cfg.waitsForConnectivity = false
        cfg.timeoutIntervalForRequest = 30
        cfg.httpCookieStorage = nil
        cfg.urlCache = nil
        self.urlSession = URLSession(configuration: cfg)
    }

    /// Observes state changes (called on an arbitrary thread).
    public func setStateHandler(_ handler: (@Sendable (GatewayState) -> Void)?) {
        stateHandler = handler
        handler?(state)
    }

    /// Starts connecting (no-op if already running).
    public nonisolated func start() {
        Task { await self.startLoop() }
    }

    /// Closes the tunnel and stops reconnecting.
    public nonisolated func stop() {
        Task { await self.stopLoop(reason: .requested) }
    }

    private func startLoop() {
        guard loop == nil else { return }
        generation += 1
        let gen = generation
        loop = Task { await self.run(generation: gen) }
    }

    private func stopLoop(reason: GatewayState.StopReason) {
        loop?.cancel()
        loop = nil
        socket?.cancel(with: .goingAway, reason: nil)
        socket = nil
        cancelAllSessions()
        state = .stopped(reason: reason)
    }

    // MARK: connection loop

    private func run(generation gen: Int) async {
        var attempt = 0
        while !Task.isCancelled && gen == generation {
            state = .connecting
            var request = URLRequest(url: url)
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            request.setValue("mcp-gateway.v1", forHTTPHeaderField: "Sec-WebSocket-Protocol")
            let ws = urlSession.webSocketTask(with: request)
            ws.maximumMessageSize = 16 * 1024 * 1024
            socket = ws
            ws.resume()
            let started = Date()
            let pinger = Task { [pingInterval = options.pingInterval] in
                while !Task.isCancelled {
                    try? await Task.sleep(nanoseconds: UInt64(pingInterval * 1_000_000_000))
                    if Task.isCancelled { break }
                    let ok = await Self.ping(ws)
                    if !ok { ws.cancel(with: .goingAway, reason: nil); break }
                }
            }
            await receiveLoop(ws)
            pinger.cancel()
            cancelAllSessions()
            if socket === ws { socket = nil }
            if Task.isCancelled || gen != generation { return }

            let http = ws.response as? HTTPURLResponse
            if http?.statusCode == 401 || ws.closeCode.rawValue == 4401 {
                loop = nil
                state = .stopped(reason: .unauthorized)
                return
            }
            if Date().timeIntervalSince(started) > 30 { attempt = 0 }
            attempt += 1
            let base = min(options.maxReconnectDelay, options.initialReconnectDelay * pow(2, Double(attempt - 1)))
            // 403 (server disabled) is not fatal but should not hammer the gateway.
            let delay = (http?.statusCode == 403 ? options.maxReconnectDelay : base) * Double.random(in: 0.8...1.2)
            state = .waitingToReconnect(attempt: attempt, delay: delay)
            try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
        }
    }

    private static func ping(_ ws: URLSessionWebSocketTask) async -> Bool {
        await withCheckedContinuation { (c: CheckedContinuation<Bool, Never>) in
            let once = OnceFlag()
            ws.sendPing { error in if once.claim() { c.resume(returning: error == nil) } }
            DispatchQueue.global().asyncAfter(deadline: .now() + 15) { if once.claim() { c.resume(returning: false) } }
        }
    }

    private func receiveLoop(_ ws: URLSessionWebSocketTask) async {
        while true {
            let message: URLSessionWebSocketTask.Message
            do {
                message = try await ws.receive()
            } catch {
                return
            }
            let data: Data
            switch message {
            case .string(let s): data = Data(s.utf8)
            case .data(let d): data = d
            @unknown default: continue
            }
            guard let frame = try? JSONDecoder().decode(JSONValue.self, from: data), let type = frame["type"]?.stringValue else { continue }
            handleFrame(type: type, frame: frame, ws: ws)
        }
    }

    // MARK: frames

    private func handleFrame(type: String, frame: JSONValue, ws: URLSessionWebSocketTask) {
        switch type {
        case "welcome":
            state = .connected(
                connectionId: frame["connectionId"]?.stringValue ?? "",
                serverSlug: frame["server"]?["slug"]?.stringValue ?? "")
            sendHello(ws)
        case "open":
            guard let sid = frame["session"]?.stringValue else { return }
            sessions[sid] = SessionState(agentLabel: frame["agent"]?["label"]?.stringValue ?? "")
        case "close":
            guard let sid = frame["session"]?.stringValue, let s = sessions.removeValue(forKey: sid) else { return }
            s.inflight.values.forEach { $0.cancel() }
        case "message":
            guard let sid = frame["session"]?.stringValue, let msg = frame["message"] else { return }
            handleMessage(session: sid, msg, ws: ws)
        default:
            break // "error" frames and future types are informational
        }
    }

    private func handleMessage(session sid: String, _ msg: JSONValue, ws: URLSessionWebSocketTask) {
        guard sessions[sid] != nil, let method = msg["method"]?.stringValue else { return }
        guard let id = msg["id"], !id.isNull else {
            // Notification
            if method == "notifications/cancelled", let rid = msg["params"]?["requestId"] {
                sessions[sid]?.inflight.removeValue(forKey: Self.key(rid))?.cancel()
            }
            return
        }
        if method == "initialize" { sessions[sid]?.clientInfo = msg["params"]?["clientInfo"] }
        let s = sessions[sid]!
        let info = MCPServer.SessionInfo(sessionId: sid, agentLabel: s.agentLabel, clientInfo: s.clientInfo)
        let progressToken = msg["params"]?["_meta"]?["progressToken"]
        let server = self.server
        let key = Self.key(id)
        let progress: (@Sendable (Double, Double?, String?) async -> Void)? = progressToken.map { token in
            { @Sendable [weak self] p, total, message in
                var params: [String: JSONValue] = ["progressToken": token, "progress": .number(p)]
                if let total { params["total"] = .number(total) }
                if let message { params["message"] = .string(message) }
                await self?.send(ws, session: sid, ["jsonrpc": "2.0", "method": "notifications/progress", "params": .object(params)], related: id)
            }
        }
        let task = Task { [weak self] in
            let response: JSONValue
            do {
                let result = try await server.handle(method: method, params: msg["params"], session: info, progress: progress)
                response = ["jsonrpc": "2.0", "id": id, "result": result]
            } catch let e as MCPError {
                var err: [String: JSONValue] = ["code": .number(Double(e.code)), "message": .string(e.message)]
                if let d = e.data { err["data"] = d }
                response = ["jsonrpc": "2.0", "id": id, "error": .object(err)]
            } catch {
                response = ["jsonrpc": "2.0", "id": id, "error": ["code": -32603, "message": .string(error.localizedDescription)]]
            }
            await self?.finish(session: sid, key: key, response: response, ws: ws)
        }
        sessions[sid]?.inflight[key] = task
    }

    private func finish(session sid: String, key: String, response: JSONValue, ws: URLSessionWebSocketTask) async {
        // Cancelled requests must not be answered.
        guard sessions[sid]?.inflight.removeValue(forKey: key) != nil else { return }
        await send(ws, session: sid, response)
    }

    private func send(_ ws: URLSessionWebSocketTask, session sid: String, _ message: JSONValue, related: JSONValue? = nil) async {
        guard socket === ws, sessions[sid] != nil else { return }
        var frame: [String: JSONValue] = ["type": "message", "session": .string(sid), "message": message]
        if let related { frame["relatedRequestId"] = related }
        await sendFrame(ws, .object(frame))
    }

    private func sendFrame(_ ws: URLSessionWebSocketTask, _ frame: JSONValue) async {
        guard let data = try? JSONEncoder().encode(frame) else { return }
        try? await ws.send(.string(String(decoding: data, as: UTF8.self)))
    }

    private func sendHello(_ ws: URLSessionWebSocketTask) {
        var app: [String: JSONValue] = [:]
        if let n = options.appName { app["name"] = .string(n) }
        if let v = options.appVersion { app["version"] = .string(v) }
        if let b = options.bundleId { app["bundleId"] = .string(b) }
        var hello: [String: JSONValue] = ["type": "hello", "app": .object(app)]
        if options.sendDeviceInfo { hello["device"] = ["model": .string(Self.deviceModel()), "system": .string(Self.systemVersion())] }
        Task { await sendFrame(ws, .object(hello)) }
    }

    private func cancelAllSessions() {
        for s in sessions.values { s.inflight.values.forEach { $0.cancel() } }
        sessions.removeAll()
    }

    private static func key(_ id: JSONValue) -> String {
        switch id {
        case .string(let s): return "s:\(s)"
        case .number(let n): return "n:\(n)"
        default: return "x:\(id)"
        }
    }

    static func deviceModel() -> String {
        var size = 0
        sysctlbyname("hw.machine", nil, &size, nil, 0)
        var buf = [CChar](repeating: 0, count: max(size, 1))
        sysctlbyname("hw.machine", &buf, &size, nil, 0)
        return String(cString: buf)
    }

    static func systemVersion() -> String {
        let v = ProcessInfo.processInfo.operatingSystemVersion
        #if os(iOS)
        let os = "iOS"
        #elseif os(macOS)
        let os = "macOS"
        #elseif os(tvOS)
        let os = "tvOS"
        #elseif os(watchOS)
        let os = "watchOS"
        #elseif os(visionOS)
        let os = "visionOS"
        #else
        let os = "unknown"
        #endif
        return "\(os) \(v.majorVersion).\(v.minorVersion).\(v.patchVersion)"
    }
}

/// Thread-safe one-shot flag.
final class OnceFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var done = false
    func claim() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if done { return false }
        done = true
        return true
    }
}
