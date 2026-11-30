# MCPGatewayKit (참고 구현)

> 앱 쪽 SDK는 공식 제공하지 않습니다. 이 패키지는 [프로토콜 명세](../../docs/PROTOCOL.md)를 Swift로 구현한 **예제** 입니다. 그대로 쓰거나 복사해 고쳐 써도 되지만, 기준은 명세입니다.

iPhone·iPad(그리고 macOS·tvOS·watchOS·visionOS) 앱 안에 MCP 서버를 두고, MCP Gateway를 통해 외부 AI Agent에 공개하는 Swift 패키지입니다.
외부 의존성 없이 Foundation(`URLSessionWebSocketTask`)만 씁니다.

## 설치

Xcode → File → Add Package Dependencies… 에서 이 저장소를 추가하거나, 로컬 경로(`sdk/swift`)를 추가합니다.

```swift
.package(path: "../mcp-gateway/sdk/swift")   // 또는 Git URL
.product(name: "MCPGatewayKit", package: "MCPGatewayKit")
```

## 사용법

```swift
import MCPGatewayKit

let server = MCPServer(name: "TravelNotes", version: "1.4.0",
                       instructions: "사용자의 여행 노트를 검색하고 읽습니다.")

struct SearchArgs: Decodable { let query: String; let limit: Int? }

server.addTool(
    name: "search_notes",
    title: "노트 검색",
    description: "키워드로 여행 노트를 검색합니다",
    inputSchema: [
        "type": "object",
        "properties": ["query": ["type": "string"], "limit": ["type": "integer"]],
        "required": ["query"],
    ],
    annotations: ["readOnlyHint": true]
) { ctx in
    let args = try ctx.decode(SearchArgs.self)
    let notes = try await NoteStore.shared.search(args.query, limit: args.limit ?? 20)
    return try .json(notes)                 // Encodable → structuredContent + text
}

server.addTool(name: "export_trip", description: "여행 전체를 내보냅니다") { ctx in
    for (i, day) in trip.days.enumerated() {
        try Task.checkCancellation()        // Agent 취소·Gateway 시간 초과 시 중단됨
        await ctx.reportProgress(Double(i + 1), total: Double(trip.days.count))
        …
    }
    return .text("완료")
}

server.addResource(uri: "notes://recent", name: "최근 노트", mimeType: "application/json") { uri in
    [.text(try NoteStore.shared.recentJSON(), uri: uri, mimeType: "application/json")]
}

let gateway = GatewayClient(
    url: URL(string: "wss://gw.example.com/tunnel")!,
    token: try Keychain.read("mcp-gateway-token"),     // 소스 코드에 넣지 말 것
    server: server
)
await gateway.setStateHandler { state in print("gateway:", state) }
```

### 앱 생명주기

iOS는 백그라운드 앱의 소켓을 곧 끊습니다. 활성 상태일 때만 연결하세요.
Gateway는 앱이 없는 동안에도 Agent 세션을 유지했다가, 다시 연결되면 이어 줍니다.

```swift
.onChange(of: scenePhase) { phase in
    switch phase {
    case .active: gateway.start()
    case .background: gateway.stop()
    default: break
    }
}
```

### 상태

`GatewayState` 값은 다음과 같습니다.

| 상태 | 뜻 |
|---|---|
| `.idle` | 아직 시작하지 않음 |
| `.connecting` | 연결 중 |
| `.connected(connectionId:serverSlug:)` | 연결됨 |
| `.waitingToReconnect(attempt:delay:)` | 끊겨서 재접속 대기. 1초에서 시작해 최대 60초까지 지수 백오프 + 지터 |
| `.stopped(reason:)` | 멈춤. `.unauthorized` 면 토큰이 폐기되었거나 틀렸으니 새 토큰이 필요합니다 |

### 오류 처리

- 도구 핸들러가 던진 일반 오류는 `isError: true` 인 도구 결과가 되어 모델에 전달됩니다. 모델은 이를 보고 다시 시도할 수 있습니다.
- 프로토콜 오류를 내려면 `throw MCPError.invalidParams("…")` 처럼 `MCPError` 를 던집니다.

## 보안 권장 사항

- 앱 토큰은 **Keychain**에 저장하세요(`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`). 앱 번들이나 소스에 넣으면 누구나 꺼낼 수 있습니다.
- 사용자·기기마다 토큰을 따로 발급하면 하나만 폐기할 수 있습니다. 토큰을 서버에서 받아 오는 구조라면 앱 로그인과 묶어 발급하세요.
- 도구는 Agent가 호출할 수 있는 **공개 API**입니다. 쓰기·삭제·결제처럼 위험한 도구는 앱 안에서 사용자 확인을 거치게 하고, `annotations` 에 `destructiveHint` 를 표시하세요.
- 운영 환경에서는 반드시 `wss://` 를 쓰세요(ATS가 평문 `ws://` 를 막습니다).

## 데모와 테스트 (macOS)

```bash
swift test
swift run mcp-gateway-demo ws://localhost:8080/tunnel mgw_app_…
```
