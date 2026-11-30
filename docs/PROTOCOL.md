# MCP Gateway 프로토콜 명세

| 항목 | 값 |
|---|---|
| 문서 버전 | 1.0 |
| 대상 Gateway | 0.1.0 이상 |
| 터널 프로토콜 | `mcp-gateway.v1` (welcome 프레임의 `protocol: 1`) |
| MCP 버전 | 2024-11-05, 2025-03-26, 2025-06-18, 2025-11-25 (Agent가 고른 버전이 그대로 앱에 전달됨) |
| 저장소 | <https://github.com/yjinchoi/mcp-gateway> |

이 문서는 **앱 개발자와 앱을 만드는 AI Agent** 가 Gateway에 붙는 클라이언트(“앱 터널 클라이언트”)를
처음부터 구현할 수 있도록 쓴 규범 문서입니다.

- 앱 구현 언어나 프레임워크(Swift, Kotlin, React Native/TypeScript, Flutter 등)는 상관없습니다.
- 앱 쪽 SDK는 따로 제공하지 않습니다. 이 문서가 구현 기준입니다.
- `sdk/swift` 와 `tools/fake-app.ts` 는 참고 구현이며, 이 문서와 다르면 이 문서가 우선합니다.

**규범 표현.** 아래에서 쓰는 표현의 뜻은 다음과 같습니다.

| 표현 | 뜻 |
|---|---|
| 해야 한다 (MUST) | 반드시 지킬 것 |
| 하지 말아야 한다 (MUST NOT) | 절대 하지 말 것 |
| 권장한다 (SHOULD) | 특별한 이유가 없으면 지킬 것 |
| 할 수 있다 (MAY) | 선택 |

---

## 1. 개요

### 1.1 왜 터널인가

iOS 앱은 다른 앱이나 외부에서 들어오는 연결을 받을 수 없습니다. 그래서 다음 구조를 씁니다.

- **앱이 MCP 서버** 역할을 하되, 연결은 앱이 Gateway로 **나가는** 방향(WebSocket)으로 엽니다.
- **AI Agent** 는 Gateway를 보통의 원격 MCP 서버(Streamable HTTP)로 보고 접속합니다.
- **Gateway** 는 Agent의 JSON-RPC 메시지를 **바꾸지 않고** 터널로 앱에 넘기고, 앱의 메시지를 Agent에 돌려줍니다.

```diagram
+--------------------+   HTTPS  POST/GET/DELETE /mcp/{slug}   +---------------+
|  AI Agent (client) | -------------------------------------> |               |
|                    |   Authorization: Bearer mgw_key_...    |  MCP Gateway  |
|                    | <------------ JSON / SSE ------------- |   (relay)     |
+--------------------+                                        |               |
+--------------------+   WSS  /tunnel  (outbound from app)    |               |
|  App (MCP server)  | -------------------------------------> |               |
|  tunnel client     |   Authorization: Bearer mgw_app_...    |               |
+--------------------+ <======= frames in both directions ===> +---------------+
```

### 1.2 용어

| 용어 | 뜻 |
|---|---|
| **서버(server)** | Gateway에 등록한 MCP 서버 하나. 고유한 `slug` 로 `/mcp/{slug}` 에 노출됩니다. 보통 앱 하나(또는 앱 기능 묶음 하나)에 대응합니다. |
| **앱 토큰** | 앱이 터널을 열 때 쓰는 비밀 값 `mgw_app_…`. 서버 하나에 묶입니다. |
| **API 키** | Agent가 `/mcp/{slug}` 에 접속할 때 쓰는 비밀 값 `mgw_key_…`. 허용된 서버들에만 쓸 수 있습니다. |
| **연결(connection)** | 앱과 Gateway 사이의 WebSocket 하나. Gateway가 `connectionId` 를 붙입니다. |
| **Agent 세션** | Agent와 Gateway 사이의 MCP 세션 하나(HTTP 헤더 `Mcp-Session-Id`). |
| **터널 세션(session)** | Agent 세션 하나를 터널 안에서 가리키는 ID(`session` 필드). Agent의 `Mcp-Session-Id` 와는 **다른 값** 입니다. |

### 1.3 다중화

하나의 터널 연결은 여러 Agent 세션을 동시에 나릅니다.

- 앱은 **터널 세션마다 독립된 MCP 서버 세션** 을 유지해야 합니다(협상된 프로토콜 버전, 클라이언트 정보, 진행 중 요청 등).
- JSON-RPC `id` 는 터널 세션 안에서만 유일합니다. 서로 다른 세션에 같은 `id` 가 동시에 올 수 있습니다.

---

## 2. 앱 터널 연결

### 2.1 엔드포인트

```
wss://{gateway-host}/tunnel
```

- 운영 환경에서는 TLS(`wss://`)를 써야 합니다(MUST). iOS ATS는 평문 `ws://` 를 기본으로 막습니다.
- 로컬 개발에서만 `ws://localhost:8080/tunnel` 을 쓸 수 있습니다.

### 2.2 핸드셰이크 요청

앱은 WebSocket 업그레이드 요청에 다음 헤더를 보내야 합니다.

| 헤더 | 필수 | 값 |
|---|---|---|
| `Authorization` | 필수 | `Bearer mgw_app_…` (관리 UI에서 발급한 앱 토큰) |
| `Sec-WebSocket-Protocol` | 권장 | `mcp-gateway.v1` |

- 토큰을 URL 쿼리에 넣지 말아야 합니다(MUST NOT). 로그나 프록시에 남습니다.
- 서브프로토콜을 보내면 Gateway는 `mcp-gateway.v1` 로 응답합니다. 보내지 않아도 연결은 됩니다.

플랫폼별 헤더 지정 방법:

| 플랫폼 | 방법 |
|---|---|
| iOS / macOS | `URLRequest` 에 헤더를 넣고 `URLSession.webSocketTask(with: request)` |
| Android (OkHttp) | `Request.Builder().header("Authorization", …)` 후 `newWebSocket` |
| React Native | `new WebSocket(url, ['mcp-gateway.v1'], { headers: { Authorization: 'Bearer …' } })` (RN 전용 세 번째 인자) |
| 브라우저 | WebSocket에 헤더를 넣을 수 없으므로 **지원하지 않습니다** |

### 2.3 핸드셰이크 응답

| HTTP 상태 | 뜻 | 앱의 처리 |
|---|---|---|
| `101` | 연결 성공. 곧 `welcome` 프레임이 옵니다 | 정상 진행 |
| `401` | 토큰이 없거나, 틀렸거나, 폐기됨 | **재시도하지 말 것.** 사용자에게 새 토큰이 필요하다고 알립니다 |
| `403` | 서버가 비활성 상태 | 긴 간격(예: 60초 이상)으로만 재시도 |
| `404` | 경로가 틀림 | URL 확인 |
| `429` | 같은 IP에서 인증 실패가 너무 많음 | `Retry-After`(초) 뒤 재시도 |

### 2.4 프레임 형식

- 모든 프레임은 **WebSocket 텍스트 프레임** 하나에 담긴 **JSON 객체** 하나입니다(UTF-8).
- 바이너리 프레임은 쓰지 않습니다. 보내면 `error` 프레임을 받습니다.
- 모든 프레임에는 `type` 필드가 있습니다.
- 수신 측은 모르는 `type` 과 모르는 필드를 무시해야 합니다(MUST). 그래야 이후 버전과 호환됩니다.
- 프레임 하나의 최대 크기는 기본 16 MiB입니다(`TUNNEL_MAX_PAYLOAD_BYTES`). 넘으면 Gateway가 연결을 닫습니다(close 1009).
- 압축(permessage-deflate)은 쓰지 않습니다.

### 2.5 연결 수명과 하트비트

- 연결 직후 Gateway가 `welcome` 을 보냅니다. 앱은 `welcome` 을 받기 전에 `message` 프레임을 보내지 말아야 합니다(SHOULD NOT).
- Gateway는 **20초마다 WebSocket ping** 을 보냅니다. 다음 ping 시점까지 pong(또는 어떤 프레임이든)이 없으면 연결을 끊습니다.
  - iOS `URLSessionWebSocketTask`, OkHttp, RN WebSocket은 ping에 자동으로 pong을 보내므로 따로 구현할 것이 없습니다.
- 앱도 끊긴 연결을 빨리 알아채도록 **25초 안팎으로 자체 ping** 을 보내기를 권장합니다(SHOULD).
  - iOS: `sendPing(pongReceiveHandler:)`
  - 15초 안에 pong이 없으면 연결을 닫고 재접속합니다.

### 2.6 Gateway가 연결을 닫을 때의 코드

| 코드 | 뜻 | 앱의 처리 |
|---|---|---|
| `1000`/`1006` 등 | 일반 종료·네트워크 끊김 | 백오프 후 재접속 |
| `1001` | Gateway 재시작·종료 | 백오프 후 재접속 |
| `1009` | 프레임이 너무 큼 | 메시지 크기를 줄일 것. 재접속 |
| `4000` | 관리자가 강제로 끊음 | 백오프 후 재접속 |
| `4401` | 앱 토큰이 폐기됨 | **재접속하지 말 것** |
| `4403` | 서버가 비활성화되거나 삭제됨 | 긴 간격으로만 재시도 |

---

## 3. 터널 프레임

### 3.1 Gateway → 앱

#### `welcome`

연결 직후 한 번 옵니다.

```json
{
  "type": "welcome",
  "protocol": 1,
  "connectionId": "mQ6mpKW02K8S",
  "server": { "id": "8c5c…", "slug": "travel-notes", "name": "여행 노트" },
  "heartbeatSec": 20
}
```

| 필드 | 설명 |
|---|---|
| `protocol` | 터널 프로토콜 주 버전. 앱이 모르는 값이면 연결을 닫고 업데이트를 안내하기를 권장합니다 |
| `connectionId` | 이 연결의 ID. 관리 UI와 로그에 같은 값이 나오므로 진단용으로 기록해 두면 좋습니다 |
| `server` | 이 토큰이 묶인 서버 |

#### `open`

Agent 세션이 이 연결에서 **시작되거나 재개될 때** 옵니다.

```json
{ "type": "open", "session": "Jk2pX0aQe9vN4bLr", "agent": { "label": "Claude Code" } }
```

| 필드 | 설명 |
|---|---|
| `session` | 터널 세션 ID. 1~128자의 불투명 문자열 |
| `agent.label` | 관리자가 API 키에 붙인 이름. 앱 UI에 “Claude Code 연결됨” 같은 표시를 할 때 쓸 수 있습니다 |

앱의 처리:

- 해당 `session` 의 **새 MCP 세션 상태를 만들어야 합니다**(MUST).
- 이미 같은 ID의 상태가 있으면 버리고 새로 만듭니다. 재접속 뒤 같은 세션이 다시 열리는 경우이며, 4.3절을 보세요.
- 곧이어 `initialize` 요청이 옵니다.

#### `message`

```json
{
  "type": "message",
  "session": "Jk2pX0aQe9vN4bLr",
  "message": { "jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": { "name": "search_notes", "arguments": { "query": "제주" } } }
}
```

- `message` 는 JSON-RPC 2.0 메시지 **하나** 입니다. 요청, 알림, 응답 중 하나입니다.
- 배치(배열)는 오지 않습니다. Agent가 배치를 보내도 Gateway가 개별 메시지로 나눠 보냅니다.

#### `close`

```json
{ "type": "close", "session": "Jk2pX0aQe9vN4bLr", "reason": "agent closed the session" }
```

- 세션이 끝났다는 뜻입니다. 앱은 그 세션의 진행 중 작업을 **취소** 하고 상태를 지워야 합니다(MUST).
- 이후 이 세션으로 메시지를 보내지 말아야 합니다.

`reason` 은 사람이 읽는 설명입니다. 표시·진단 용도로만 쓰고, 값에 따라 동작을 바꾸지 마세요.
현재 쓰는 값은 다음과 같습니다.

| `reason` | 뜻 |
|---|---|
| `agent closed the session` | Gateway 쪽에서 세션이 끝남. 원인은 Agent의 DELETE, 유휴 만료, 관리자 종료, API 키 폐기·범위 축소, 서버 비활성화 중 하나 |
| `resume failed` | 재접속 후 세션 재개(4.3)에 실패함 |

#### `error`

```json
{ "type": "error", "code": "protocol_error", "message": "unknown session abc" }
```

- 앱이 보낸 프레임에 문제가 있다는 **알림** 입니다. 연결은 유지됩니다.
- 앱은 이를 로그에 남기고 버그로 다뤄야 합니다.
- `message` 에 오는 원인:
  - JSON이 아님
  - 모르는 `type` 이거나 필수 필드가 없음
  - JSON-RPC 2.0 형식이 아님
  - 열리지 않은 세션으로 보냄

### 3.2 앱 → Gateway

#### `hello` (선택, 권장)

`welcome` 을 받은 직후 한 번 보냅니다. 관리 UI에 표시되는 정보일 뿐 동작에는 영향이 없습니다.

```json
{
  "type": "hello",
  "app": { "name": "여행 노트", "version": "1.4.0", "bundleId": "com.example.travelnotes" },
  "device": { "model": "iPhone17,1", "system": "iOS 27.1" }
}
```

- 모든 필드는 선택입니다. 길이 제한은 `name`·`bundleId`·`model`·`system` 200자, `version` 100자입니다.
- 사용자를 식별할 수 있는 정보(이름, 이메일, 기기 고유 ID)를 넣지 말아야 합니다(MUST NOT).

#### `message`

```json
{
  "type": "message",
  "session": "Jk2pX0aQe9vN4bLr",
  "message": { "jsonrpc": "2.0", "id": 3, "result": { "content": [{ "type": "text", "text": "…" }] } },
  "relatedRequestId": 3
}
```

| 필드 | 필수 | 설명 |
|---|---|---|
| `session` | 필수 | `open` 으로 받은, 아직 닫히지 않은 세션 |
| `message` | 필수 | JSON-RPC 2.0 메시지 하나 |
| `relatedRequestId` | 선택 | Agent의 요청을 처리하는 **도중** 보내는 요청·알림이면, 그 Agent 요청의 `id` 를 넣습니다 |

`relatedRequestId` 를 넣으면 메시지가 그 요청의 응답 스트림(SSE)으로 전달되어 Agent가 확실히 받습니다.
넣지 않으면 Agent의 공용 GET 스트림으로 가는데, Agent가 GET 스트림을 열어 두지 않았으면 **버려질 수 있습니다**.

| 보내는 메시지 | `relatedRequestId` |
|---|---|
| 응답 (`result`/`error`) | 필요 없음(응답의 `id` 로 자동 연결) |
| 도구 실행 중 진행률 `notifications/progress` | 선택. 생략해도 `progressToken` 으로 자동 연결됩니다 |
| 도구 실행 중 Agent에게 보내는 요청 (`sampling/createMessage`, `elicitation/create`, `roots/list`) | **넣어야 함** |
| 도구 실행 중 로그 `notifications/message` | 넣는 것을 권장 |
| 요청과 무관한 알림(`notifications/tools/list_changed` 등) | 넣지 않음 |

#### `close`

```json
{ "type": "close", "session": "Jk2pX0aQe9vN4bLr" }
```

- 앱 쪽에서 세션을 끝냅니다. Gateway는 Agent 세션을 종료합니다.
- Agent는 다음 요청에서 HTTP 404를 받고 새로 `initialize` 합니다.
- 사용자가 앱에서 “AI 연결 끊기”를 눌렀을 때 등에 씁니다.

---

## 4. 세션 수명

### 4.1 정상 흐름

```diagram
Agent                            Gateway                                 App
  | POST initialize                 |                                      |
  |-------------------------------->| (pick app connection; wait if none)  |
  |                                 |-- open {session:S} ----------------->| create state for S
  |                                 |-- message {S, initialize id=0} ----->|
  |                                 |<- message {S, result id=0} ----------|
  |<-- 200 + Mcp-Session-Id --------|                                      |
  | POST notifications/initialized  |-- message {S, notification} -------->|
  | POST tools/call id=1            |-- message {S, tools/call id=1} ----->| run tool
  |                                 |<- message {S, progress, rel=1} ------|
  |<-- SSE: progress ---------------|                                      |
  |                                 |<- message {S, result id=1} ----------|
  |<-- SSE: result -----------------|                                      |
  | DELETE (end session)            |-- close {S} ------------------------>| drop state for S
```

### 4.2 연결 선택

- 한 서버에 여러 앱 연결이 있으면(예: 같은 토큰으로 iPhone과 iPad가 동시에 접속), Gateway는 새 세션을 **가장 최근에 연결된** 연결에 엽니다.
- 세션은 그 연결에 고정됩니다.

### 4.3 재접속과 세션 재개 (중요)

앱 연결이 끊겨도 Agent 세션은 **끝나지 않습니다**. 끊기는 이유는 백그라운드 전환, 네트워크 변경, 앱 재시작 등입니다.

1. 연결이 끊기는 순간, 그 연결에서 처리 중이던 Agent 요청은 오류 `-32012` 로 끝납니다.
2. 그 세션에 다음 요청이 오면 Gateway는 앱이 다시 연결되기를 기다립니다. 최대 `waitForDeviceMs` 이고, 기본 10초이며 서버별로 바꿀 수 있습니다.
3. 앱이 다시 연결되면 Gateway는 그 새 연결로 **같은 `session` ID** 에 대해 다음을 보냅니다.
   - `open`
   - Agent가 처음 보냈던 `initialize` 요청. `id` 는 `"gw-resume-…"` 형식의 문자열로 바뀝니다.
   - 앱의 `initialize` 응답을 받으면 `notifications/initialized` 를 보냅니다. 이 응답은 Gateway가 받고 Agent에게는 전달하지 않습니다.
   - 대기 중이던 요청
4. 따라서 앱은 다음을 지켜야 합니다.
   - `initialize` 를 **몇 번이든** 받을 수 있어야 합니다(MUST).
   - `open` 을 받으면 이전 상태를 초기화해야 합니다(MUST).
   - 이전 연결에서 진행 중이던 작업은 다시 오지 않습니다. 필요하면 Agent가 다시 요청합니다.
5. 재생된 `initialize` 에 앱이 오류로 응답하거나 15초 안에 응답하지 않으면 재개는 실패합니다.
   - 대기 중이던 요청은 `-32014` 로 끝납니다.
   - Gateway는 `close` 를 보냅니다.

> 앱 프로세스가 재시작되어 메모리 상태가 사라진 경우에도 위 절차로 이어집니다.
> 구독(`resources/subscribe`) 같은 세션 상태는 복구되지 않습니다. 필요하면 앱이 영속 저장하거나 Agent가 다시 구독해야 합니다.

### 4.4 Gateway가 세션을 끝내는 경우

다음 경우에 앱은 `close` 를 받습니다.

- Agent가 DELETE를 보냄
- 유휴 만료(기본 1시간 동안 요청 없음)
- 관리자가 세션을 종료함
- API 키 폐기, 또는 키의 서버 범위에서 빠짐
- 서버 비활성화·삭제(이때는 연결 자체도 4403으로 닫힘)

---

## 5. JSON-RPC 처리 규칙

### 5.1 Gateway의 투명성

- Gateway는 JSON-RPC 메시지의 내용(method, params, result)을 **바꾸지 않습니다**. 단, 4.3의 재생된 `initialize` 는 `id` 만 바뀝니다.
- Gateway가 대신 처리하는 메서드는 없습니다. `initialize`, `ping`, `tools/list` 를 포함한 모든 요청은 앱이 답해야 합니다.
- 관리 UI 표시를 위해 다음 응답의 내용을 **읽어 저장** 합니다.
  - `initialize` 응답의 `serverInfo`, `capabilities`
  - `tools/list` 첫 페이지 응답의 `tools`

### 5.2 앱이 지켜야 할 규칙

1. **응답 id 보존** — 응답의 `id` 는 요청의 `id` 와 **값과 타입이 같아야 합니다**(MUST). 숫자 `1` 과 문자열 `"1"` 은 다릅니다.
   - JSON 라이브러리가 `3` 을 `3.0` 으로 내보내지 않게 하세요.
   - 큰 정수는 정밀도를 잃지 않게 다루세요.
2. **모든 요청에 응답** — 알림(`id` 없음)에는 응답하지 말아야 합니다.
3. **`initialize`**
   - 요청의 `params.protocolVersion` 을 앱이 지원하면 그 값을 그대로, 아니면 앱이 지원하는 최신 버전을 `result.protocolVersion` 에 넣습니다.
   - `result` 에는 `capabilities`, `serverInfo{name,version}` 를 넣고, 필요하면 `instructions` 를 넣습니다.
4. **`ping`** 에는 `{}` 로 응답해야 합니다.
5. **모르는 메서드** 에는 `-32601 Method not found` 로 응답합니다.
6. **도구 오류** — 실행 중 업무 오류(데이터 없음, 권한 거부 등)는 JSON-RPC 오류가 아니라 `result` 에 `isError: true` 와 설명 텍스트를 넣어 돌려주기를 권장합니다(SHOULD). 그래야 모델이 읽고 대응할 수 있습니다.
   - Gateway 로그에서는 이런 응답도 “오류”로 집계됩니다.
7. **취소** — `notifications/cancelled {requestId}` 를 받으면 해당 작업을 중단하고 **응답하지 말아야 합니다**(SHOULD NOT respond). 응답해도 Gateway가 버립니다.
8. **진행률**
   - 요청의 `params._meta.progressToken` 이 있으면 `notifications/progress {progressToken, progress, total?, message?}` 를 보낼 수 있습니다.
   - `progress` 는 매번 증가해야 합니다.
9. **앱 → Agent 요청**
   - 대상 메서드: `sampling/createMessage`, `elicitation/create`, `roots/list`, `ping`
   - 해당 세션의 `initialize` 에서 Agent가 그 capability(`sampling`, `elicitation`, `roots`)를 밝힌 경우에만 보냅니다.
   - `id` 는 세션 안에서 유일해야 합니다. 예: `"app-1"`, `"app-2"` …
   - 앱은 **자체 시간 한도** 를 둬야 합니다(MUST). Agent의 응답 스트림이 닫혀 있으면 응답이 영영 오지 않을 수 있습니다.
10. **메시지 크기** — 응답 하나가 터널 프레임 한도(기본 16 MiB)와 Agent 쪽 처리 한계를 넘지 않게 하세요.
    - 큰 데이터는 페이지네이션(`cursor`)이나 요약으로 나눕니다.
    - 이미지·파일은 base64로 커지므로 특히 주의합니다.

### 5.3 시간 한도

- Gateway는 Agent 요청마다 **응답 시간 한도**(기본 60초, 서버별 설정)를 둡니다.
- 한도를 넘으면 다음과 같이 처리합니다.
  - Agent에게 `-32011` 오류를 돌려줍니다.
  - 앱에게 `notifications/cancelled {requestId, reason:"gateway timeout"}` 를 보냅니다.
- 오래 걸리는 도구는 진행률을 보내도 한도가 늘어나지 **않습니다**. 다음 중 하나로 대응하세요.
  - 관리 UI에서 서버의 한도를 늘립니다(최대 30분).
  - 작업을 “시작 → 상태 조회” 두 도구로 나눕니다.

### 5.4 Gateway가 만드는 오류 (Agent가 받는 값)

| 코드 | 상황 |
|---|---|
| `-32010` | 앱이 연결되어 있지 않음(대기 시간 안에 재접속 없음) |
| `-32011` | 앱 응답 시간 초과 |
| `-32012` | 응답 전에 앱 연결이 끊김 |
| `-32013` | Gateway가 세션을 닫음 |
| `-32014` | 재접속한 앱에서 세션 재개 실패 |

앱이 직접 쓰는 오류 코드는 JSON-RPC 표준(`-32700`~`-32603`)과 MCP 관례를 따르세요.
예를 들어 리소스가 없으면 `-32002` 입니다. Gateway 전용 범위인 `-32010`~`-32019` 는 쓰지 마세요.

---

## 6. Agent 접속 규격 (참고)

Agent(MCP 클라이언트) 쪽은 표준 **MCP Streamable HTTP** 이므로, 공식 SDK나 MCP를 지원하는 Agent라면 설정만 하면 됩니다.

| 항목 | 값 |
|---|---|
| URL | `https://{gateway-host}/mcp/{slug}` |
| 인증 | `Authorization: Bearer mgw_key_…` (헤더만 지원) |
| 메서드 | `POST` (메시지), `GET` (서버→클라이언트 SSE 스트림), `DELETE` (세션 종료) |
| 세션 | `initialize` 응답의 `Mcp-Session-Id` 를 이후 요청에 보냄. 세션은 처음 만든 API 키에서만 쓸 수 있음 |
| Origin | 브라우저 `Origin` 헤더가 있으면 `MCP_ALLOWED_ORIGINS` 에 있어야 함 |

설정 예 (Claude Code):

```bash
claude mcp add --transport http travel-notes https://gw.example.com/mcp/travel-notes \
  --header "Authorization: Bearer mgw_key_…"
```

HTTP 응답 코드:

| 코드 | 뜻 |
|---|---|
| `401` | 키 없음·틀림·폐기·만료, 키의 서버 범위 밖, 또는 없는 slug. 서버 이름이 노출되지 않도록 모두 같은 응답을 줍니다 |
| `403` | 허용되지 않은 Origin |
| `404` | 세션 없음 → 새로 `initialize` 할 것 |
| `429` | 분당 요청 한도 초과, 인증 실패 과다, 키당 세션 100개 초과 |
| `503` | 서버 비활성 |

---

## 7. 앱 구현 가이드

### 7.1 클라이언트 상태 기계

```diagram
          start()
  idle ------------> connecting --(101 + welcome)--> connected
                       ^   |                            |
                       |   +--(fail / closed)--> waiting <--+  (closed: 1006, 1001, 4000 ...)
                       +--------(after backoff)------+
  connecting/connected --(HTTP 401 or close 4401)--> stopped(unauthorized)
  any --stop()--> stopped(requested)
```

재접속 백오프:

- 1초에서 시작해 실패할 때마다 2배로 늘리고, 최대 60초까지 둡니다. ±20% 지터를 줍니다.
- 30초 이상 연결이 유지됐다면 백오프를 1초로 되돌립니다.
- HTTP 403이나 close 4403이면 최대 간격을 씁니다.

### 7.2 수신 처리 의사코드

```text
on frame(f):
  switch f.type
    "welcome": state = connected(f.connectionId); send hello
    "open":    sessions[f.session] = new McpSession(agentLabel = f.agent.label)   // 기존 것은 폐기
    "close":   sessions[f.session]?.cancelAll(); delete sessions[f.session]
    "message":
        s = sessions[f.session]; if !s: return
        m = f.message
        if m has "method" and has "id":           // 요청
            task = async {
                try   result = await s.dispatch(m.method, m.params, progress = m.params?._meta?.progressToken)
                      reply  = {jsonrpc:"2.0", id:m.id, result}
                catch McpError e: reply = {jsonrpc:"2.0", id:m.id, error:{code:e.code, message:e.message}}
                if not cancelled(task): send {type:"message", session:f.session, message:reply}
            }
            s.inflight[key(m.id)] = task
        else if m has "method":                      // 알림
            if m.method == "notifications/cancelled": s.inflight[key(m.params.requestId)]?.cancel()
        else:                                        // 앱이 보낸 요청에 대한 Agent의 응답
            s.pendingOutgoing[key(m.id)]?.resolve(m)
    default: ignore
on socket closed: 모든 세션의 inflight 취소, sessions 비우기, 재접속 예약
```

`key(id)` 는 타입을 구분해야 합니다. 예: 숫자 3은 `"n:3"`, 문자열 `"3"` 은 `"s:3"`.

### 7.3 Swift (URLSessionWebSocketTask) 핵심 코드

```swift
var request = URLRequest(url: URL(string: "wss://gw.example.com/tunnel")!)
request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
request.setValue("mcp-gateway.v1", forHTTPHeaderField: "Sec-WebSocket-Protocol")
let ws = URLSession.shared.webSocketTask(with: request)
ws.maximumMessageSize = 16 * 1024 * 1024
ws.resume()

func receiveLoop() async {
    do {
        while true {
            guard case .string(let text) = try await ws.receive(),
                  let frame = try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any],
                  let type = frame["type"] as? String else { continue }
            await handle(type: type, frame: frame)          // 7.2 의사코드
        }
    } catch {
        // 끊김: ws.closeCode / (ws.response as? HTTPURLResponse)?.statusCode 로 401·4401 판별 후 재접속 예약
    }
}

func send(_ frame: [String: Any]) async throws {
    let data = try JSONSerialization.data(withJSONObject: frame)
    try await ws.send(.string(String(decoding: data, as: UTF8.self)))
}
```

`JSONSerialization` 은 JSON 정수를 `NSNumber` 로 읽습니다. 응답에 그 `id` 객체를 그대로 다시 넣으면 타입이 보존됩니다.
`Codable` 로 바꿀 때는 정수와 실수를 구분하세요(참고 구현 `sdk/swift/Sources/MCPGatewayKit/JSONValue.swift`).

### 7.4 React Native / TypeScript 핵심 코드

```ts
type Frame = { type: string; [k: string]: unknown };

function connect(url: string, token: string, onFrame: (f: Frame) => void) {
  // RN 전용: 세 번째 인자로 헤더 전달
  const ws = new (WebSocket as any)(url, ['mcp-gateway.v1'], { headers: { Authorization: `Bearer ${token}` } });
  ws.onmessage = (e: MessageEvent) => {
    let f: Frame;
    try { f = JSON.parse(e.data as string); } catch { return; }
    if (typeof f?.type === 'string') onFrame(f);
  };
  ws.onclose = (e: CloseEvent) => {
    if (e.code === 4401) return stopWithUnauthorized();   // 토큰 폐기: 재접속 금지
    scheduleReconnect();                                  // 7.1 백오프
  };
  return {
    send: (f: Frame) => ws.readyState === 1 && ws.send(JSON.stringify(f)),
    close: () => ws.close(1000),
  };
}

// 응답 예: 요청 id를 그대로 돌려준다(타입 보존)
function reply(t: ReturnType<typeof connect>, session: string, id: string | number, result: unknown) {
  t.send({ type: 'message', session, message: { jsonrpc: '2.0', id, result } });
}
```

RN의 WebSocket은 핸드셰이크 HTTP 상태(401 등)를 직접 알려 주지 않습니다. 다음 기준으로 판단하세요.

- `onclose` 가 `welcome` 없이 바로 오면 인증 실패 가능성이 높습니다.
- 이런 실패가 계속되면 백오프를 최대로 늘리고, 사용자에게 토큰 확인을 안내하세요.

### 7.5 iOS 앱 생명주기 가이드

- iOS는 앱이 백그라운드로 가면 곧 소켓을 끊고 앱을 일시 중지합니다. **앱이 화면에 떠 있는 동안에만** 터널이 유지된다고 보고 설계하세요.
  - scene이 `active` 가 되면 `start`, `background` 로 가면 `stop` 합니다.
  - Gateway는 Agent 세션을 유지하다가 앱이 돌아오면 이어 줍니다(4.3).
- 사용자가 AI Agent로 앱을 쓰는 동안에는 **화면 자동 잠금을 끄도록** 앱에서 안내하거나 제공합니다.
  - 제공 방법: 해당 기능 화면에서 `UIApplication.shared.isIdleTimerDisabled = true`. 화면을 벗어나면 반드시 `false` 로 되돌립니다.
- 앱이 꺼져 있거나 백그라운드에 있으면 Agent는 `-32010` 을 받습니다. 앱 UI에 “AI 연결 중에는 앱을 켜 두세요” 같은 안내를 두세요.
- 연결 상태(연결됨, 재접속 중, 토큰 오류)를 앱 UI에 보여 주면 사용자가 문제를 스스로 해결하기 쉽습니다.

### 7.6 보안 요구사항 (앱)

1. **토큰 저장** — 앱 토큰은 Keychain(Android는 Keystore 기반 암호화 저장소)에 저장해야 합니다(MUST). 소스 코드, 번들, UserDefaults, 로그에 두지 마세요.
2. **토큰 입력** — 사용자가 직접 운영하는 Gateway URL과 토큰을 앱 설정 화면에서 입력받는 구조를 권장합니다. QR 코드나 붙여 넣기를 쓰면 편합니다.
3. **도구는 공개 API다** — 토큰이 있는 Agent는 노출된 모든 도구를 부를 수 있습니다.
   - 삭제, 대량 변경, 외부 전송, 결제처럼 되돌리기 어려운 도구는 앱 안에서 사용자 확인을 거치게 하거나 노출하지 마세요.
   - `annotations` 에 `destructiveHint`, `readOnlyHint` 를 정확히 표시하세요.
4. **입력 검증** — 도구 인자는 신뢰할 수 없는 입력입니다. 스키마를 검증하고, 경로나 쿼리를 조립할 때는 주입을 막으세요.
5. **응답 내용** — 응답은 Agent(외부 모델)로 전송되고, Gateway 로그에도 남을 수 있습니다.
   - 필요 이상의 개인정보를 돌려주지 마세요.
   - Gateway는 `password`, `token`, `secret`, `authorization`, `api_key` 등의 **키 이름** 으로 값을 가리지만, 일반 텍스트 안의 민감 정보는 가리지 못합니다.
   - 민감한 앱이라면 관리 UI에서 서버의 “본문 기록”을 끄도록 안내하세요.
6. **TLS** — `wss://` 만 사용하세요. 인증서 고정(pinning)은 선택입니다.

### 7.7 구현 점검표

- [ ] `Authorization: Bearer` 헤더로 연결하고 토큰을 URL에 넣지 않는다
- [ ] `welcome` 을 받은 뒤 `hello` 를 보낸다
- [ ] 모르는 프레임 `type` 과 필드를 무시한다
- [ ] `open` 마다 세션 상태를 새로 만들고, 같은 세션 ID가 다시 열리면 초기화한다
- [ ] `initialize` 를 여러 번 받아도 정상 응답한다
- [ ] 응답 `id` 의 값과 타입을 그대로 돌려준다
- [ ] `ping` 에 `{}` 로 응답하고, 모르는 메서드에 `-32601` 을 돌려준다
- [ ] `notifications/cancelled` 와 `close` 에서 작업을 취소하고 응답하지 않는다
- [ ] 진행률 알림에 `progressToken` 을 그대로 쓴다
- [ ] 도구 실행 중 Agent에 보내는 요청에 `relatedRequestId` 를 넣고 자체 시간 한도를 둔다
- [ ] 끊기면 지수 백오프로 재접속하고, 401/4401이면 멈춘다
- [ ] 25초 안팎으로 ping을 보내 죽은 연결을 감지한다
- [ ] 토큰을 Keychain에 저장한다
- [ ] 위험한 도구에 사용자 확인 또는 annotations를 적용한다

---

## 8. 시험 방법

### 8.1 로컬 Gateway 실행

```bash
git clone https://github.com/yjinchoi/mcp-gateway && cd mcp-gateway
ADMIN_PASSWORD='change-me-please' docker compose -f docker-compose.local.yml up --build
# 관리 UI http://localhost:8081 → 서버 추가 → 앱 토큰 발급 → API 키 발급
```

### 8.2 앱 없이 Agent 쪽 확인

```bash
npx tsx tools/fake-app.ts ws://localhost:8080 mgw_app_…      # 가짜 앱(도구: echo, slow, progress, ask, fail)
curl -sS http://localhost:8080/mcp/<slug> \
  -H "Authorization: Bearer mgw_key_…" -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"curl","version":"1"}}}'
```

### 8.3 앱 구현 확인 시나리오

| # | 시나리오 | 기대 결과 |
|---|---|---|
| 1 | 앱 연결 후 Agent에서 `tools/list` → `tools/call` | 관리 UI 「요청 로그」에 `ok` 로 기록 |
| 2 | 도구 실행 중 Agent에서 취소 | 앱 작업이 멈추고 응답을 보내지 않음 |
| 3 | 관리 UI에서 앱 연결 「끊기」 → 바로 Agent에서 도구 호출 | 앱이 재접속하고, 재생된 `initialize` 에 응답한 뒤 도구 호출 성공. 이벤트에 `session.resumed` |
| 4 | 앱을 종료한 채 Agent에서 도구 호출 | 대기 시간 뒤 `-32010` |
| 5 | 관리 UI에서 앱 토큰 폐기 | 앱이 close 4401을 받고 재접속하지 않으며 토큰 오류를 표시 |
| 6 | 응답 시간 한도보다 오래 걸리는 도구 | Agent는 `-32011`, 앱은 `notifications/cancelled` 수신 |
| 7 | 서로 다른 Agent 두 개가 동시에 같은 `id` 로 요청 | 두 세션 모두 올바른 결과 |

---

## 9. 버전 관리

- 터널 프로토콜의 **하위 호환 변경**(새 프레임 `type`, 새 선택 필드)은 `protocol` 값을 올리지 않습니다. 그래서 2.4의 “모르는 것은 무시” 규칙이 중요합니다.
- 호환되지 않는 변경은 `protocol` 을 올리고 서브프로토콜 이름(`mcp-gateway.v2`)을 바꿉니다. Gateway는 일정 기간 이전 버전을 함께 지원합니다.
- 이 문서의 변경 내역은 저장소의 커밋 기록을 보세요.

## 부록 A. 프레임 JSON Schema

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://github.com/yjinchoi/mcp-gateway/docs/tunnel-v1.schema.json",
  "title": "mcp-gateway.v1 tunnel frame",
  "oneOf": [
    { "title": "welcome (G→A)", "type": "object", "required": ["type", "protocol", "connectionId", "server", "heartbeatSec"],
      "properties": { "type": { "const": "welcome" }, "protocol": { "type": "integer" }, "connectionId": { "type": "string" },
        "server": { "type": "object", "required": ["id", "slug", "name"],
          "properties": { "id": { "type": "string" }, "slug": { "type": "string" }, "name": { "type": "string" } } },
        "heartbeatSec": { "type": "integer" } } },
    { "title": "open (G→A)", "type": "object", "required": ["type", "session", "agent"],
      "properties": { "type": { "const": "open" }, "session": { "$ref": "#/$defs/session" },
        "agent": { "type": "object", "properties": { "label": { "type": "string" } } } } },
    { "title": "message (G↔A)", "type": "object", "required": ["type", "session", "message"],
      "properties": { "type": { "const": "message" }, "session": { "$ref": "#/$defs/session" },
        "message": { "$ref": "#/$defs/jsonrpc" }, "relatedRequestId": { "type": ["string", "number"] } } },
    { "title": "close (G↔A)", "type": "object", "required": ["type", "session"],
      "properties": { "type": { "const": "close" }, "session": { "$ref": "#/$defs/session" }, "reason": { "type": "string" } } },
    { "title": "error (G→A)", "type": "object", "required": ["type", "code", "message"],
      "properties": { "type": { "const": "error" }, "code": { "type": "string" }, "message": { "type": "string" } } },
    { "title": "hello (A→G)", "type": "object", "required": ["type"],
      "properties": { "type": { "const": "hello" },
        "app": { "type": "object", "properties": { "name": { "type": "string", "maxLength": 200 },
          "version": { "type": "string", "maxLength": 100 }, "bundleId": { "type": "string", "maxLength": 200 } } },
        "device": { "type": "object", "properties": { "model": { "type": "string", "maxLength": 200 },
          "system": { "type": "string", "maxLength": 200 } } } } }
  ],
  "$defs": {
    "session": { "type": "string", "minLength": 1, "maxLength": 128 },
    "jsonrpc": { "type": "object", "required": ["jsonrpc"], "properties": { "jsonrpc": { "const": "2.0" } },
      "anyOf": [
        { "required": ["method", "id"] },
        { "required": ["method"], "not": { "required": ["id"] } },
        { "required": ["id", "result"] },
        { "required": ["id", "error"] } ] }
  }
}
```

## 부록 B. 전체 메시지 예시 (한 세션)

```text
G→A {"type":"welcome","protocol":1,"connectionId":"c1","server":{"id":"s","slug":"notes","name":"Notes"},"heartbeatSec":20}
A→G {"type":"hello","app":{"name":"Notes","version":"1.0"}}
G→A {"type":"open","session":"S1","agent":{"label":"Claude Code"}}
G→A {"type":"message","session":"S1","message":{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{"sampling":{}},"clientInfo":{"name":"claude-code","version":"2.1"}}}}
A→G {"type":"message","session":"S1","message":{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":"2025-11-25","capabilities":{"tools":{}},"serverInfo":{"name":"Notes","version":"1.0"}}}}
G→A {"type":"message","session":"S1","message":{"jsonrpc":"2.0","method":"notifications/initialized"}}
G→A {"type":"message","session":"S1","message":{"jsonrpc":"2.0","id":1,"method":"tools/list"}}
A→G {"type":"message","session":"S1","message":{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"search","description":"Search notes","inputSchema":{"type":"object","properties":{"q":{"type":"string"}},"required":["q"]}}]}}}
G→A {"type":"message","session":"S1","message":{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"search","arguments":{"q":"제주"},"_meta":{"progressToken":"p2"}}}}
A→G {"type":"message","session":"S1","relatedRequestId":2,"message":{"jsonrpc":"2.0","method":"notifications/progress","params":{"progressToken":"p2","progress":1,"total":2}}}
A→G {"type":"message","session":"S1","relatedRequestId":2,"message":{"jsonrpc":"2.0","id":"app-1","method":"sampling/createMessage","params":{"messages":[{"role":"user","content":{"type":"text","text":"요약해 줘"}}],"maxTokens":200}}}
G→A {"type":"message","session":"S1","message":{"jsonrpc":"2.0","id":"app-1","result":{"role":"assistant","model":"…","content":{"type":"text","text":"…"}}}}
A→G {"type":"message","session":"S1","message":{"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"3건 찾음 …"}]}}}
G→A {"type":"close","session":"S1","reason":"agent closed the session"}
```
