# MCP Gateway 프로토콜 명세

| 항목 | 값 |
|---|---|
| 문서 버전 | 1.1 (파일 중계 추가) |
| 대상 Gateway | 0.1.0 이상 (파일 중계는 0.2.0 이상) |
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
- 한 터널 세션 안에서 앱이 **아직 처리 중인** `id` 를 Gateway가 다시 보내지 않습니다. Agent가 처리 중인 `id` 를 다시 쓰면(저장해 둔 세션을 이어 쓰며 `id` 를 0부터 다시 세는 클라이언트) Gateway는 앞 요청에 `notifications/cancelled` 를 보내고, 새 요청을 `"gw-…"` 형식의 문자열 `id` 로 바꿔 보냅니다(5.1).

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
  "heartbeatSec": 20,
  "features": ["files"],
  "files": { "maxBytes": 52428800, "maxTtlSec": 3600, "defaultTtlSec": 900 }
}
```

| 필드 | 설명 |
|---|---|
| `protocol` | 터널 프로토콜 주 버전. 앱이 모르는 값이면 연결을 닫고 업데이트를 안내하기를 권장합니다 |
| `connectionId` | 이 연결의 ID. 관리 UI와 로그에 같은 값이 나오므로 진단용으로 기록해 두면 좋습니다 |
| `server` | 이 토큰이 묶인 서버 |
| `features` | (0.2.0+) Gateway가 켜 둔 선택 기능 목록. 현재 `"files"`(6절 파일 중계)뿐입니다. 필드가 없거나 비어 있으면 선택 기능이 없는 Gateway입니다 |
| `files` | (`features` 에 `"files"` 가 있을 때만) 파일 하나의 최대 바이트, 최대·기본 유효 시간(초) |

#### `open`

Agent 세션이 이 연결에서 **시작되거나 재개될 때** 옵니다.

```json
{ "type": "open", "session": "Jk2pX0aQe9vN4bLr", "agent": { "label": "Claude Code" } }
```

| 필드 | 설명 |
|---|---|
| `session` | 터널 세션 ID. 1~128자의 불투명 문자열 |
| `agent.label` | 관리자가 API 키에 붙인 이름. 앱 UI에 “Claude Code 연결됨” 같은 표시를 할 때 쓸 수 있습니다. Gateway의 시험 콘솔(`/console/{slug}`)에서 연 세션은 `"Test console"`, Gateway의 도구 확인 세션은 `"MCP Gateway (tool check)"` 입니다 |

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

#### `rpc_result` / `rpc_error`

앱이 보낸 `rpc` 프레임(3.2)에 대한 응답입니다. `id` 는 앱이 보낸 값을 그대로 돌려줍니다.

```json
{ "type": "rpc_result", "id": "r1", "result": { "fileId": "…", "appUrl": "…", "agentUrl": "…", "expiresAt": 1796019000000 } }
{ "type": "rpc_error",  "id": "r2", "error": { "code": "quota", "message": "file quota for this server is exhausted" } }
```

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

#### `rpc` (0.2.0+)

MCP 세션과 무관하게 **Gateway 자체** 에 요청하는 제어 호출입니다. 현재는 파일 중계(6절)용 메서드만 있습니다.

```json
{ "type": "rpc", "id": "r1", "method": "files.create", "params": { "direction": "download", "name": "trip.kml" } }
```

| 필드 | 필수 | 설명 |
|---|---|---|
| `id` | 필수 | 연결 안에서 유일한 값. 문자열(1~64자) 또는 숫자 |
| `method` | 필수 | `files.create`, `files.status`, `files.delete` |
| `params` | 선택 | 메서드별 인자(객체) |

- 응답은 같은 `id` 의 `rpc_result` 또는 `rpc_error` 로 옵니다. 순서는 보장되지 않으므로 `id` 로 짝을 맞추세요.
- `welcome.features` 에 해당 기능이 없는 Gateway(0.1.x)는 `rpc` 를 모르는 프레임으로 보고 `error` 프레임을 돌려줍니다. 이때 앱은 대체 경로를 써야 합니다.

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
2. 그 세션에 다음 요청이 오면, 앱이 **방금 끊긴 경우에만**(끊긴 지 또는 Gateway가 시작한 지 `RECONNECT_GRACE_MS`, 기본 15초 안) Gateway가 재접속을 기다립니다. 최대 `waitForDeviceMs`(기본·최대 10초, 서버별 설정)입니다. 그 밖에는 기다리지 않고 바로 `-32010` 을 돌려줍니다(5.3.1).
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

- Gateway는 JSON-RPC 메시지의 내용(method, params, result)을 **바꾸지 않습니다**. 예외는 셋입니다.
  - 4.3의 재생된 `initialize` 는 `id` 만 바뀝니다.
  - Agent 요청의 `id` 가 그 세션에서 앱이 아직 처리 중이거나 Gateway가 기다리기를 그만둔(시간 초과 · 취소) 요청의 `id` 와 같으면, 그 요청은 `"gw-…"` 문자열 `id` 로 바뀌어 앱에 갑니다. 앱의 응답 · `relatedRequestId` · `notifications/cancelled` 의 `requestId` 는 Gateway가 Agent의 원래 `id` 로 되돌립니다. Gateway가 기다리기를 그만둔 요청에 앱이 늦게 보낸 응답과 알림은 버립니다.
  - Agent에게 가는 `initialize` 응답의 `capabilities` 에 `tools.listChanged: true`(prompts · resources 가 있으면 그쪽도)를 넣습니다(5.3.1).
- 앱이 연결되어 있으면 `initialize`, `ping`, `tools/list` 를 포함한 모든 요청은 앱이 답합니다. 앱이 **연결되어 있지 않을 때만** Gateway가 `initialize` · `ping` · 목록 요청에 대신 답합니다(5.3.1).
- 관리 UI 표시와 앱 미연결 시 대리 응답을 위해 다음 응답의 내용을 **읽어 저장** 합니다.
  - `initialize` 응답의 `serverInfo`, `capabilities`, `instructions`
  - `tools/list` · `prompts/list` · `resources/list` · `resources/templates/list` 의 첫 페이지(`nextCursor` 없는 경우)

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

### 5.3.1 앱이 연결되어 있지 않을 때 (Gateway가 대신 답하는 것)

Claude Desktop 같은 클라이언트는 시작할 때 `initialize` 가 실패하면 그 서버를 다시 연결하지 않습니다. 그래서 앱이 연결되어 있지 않으면 Gateway가 다음과 같이 답합니다.

| Agent 요청 | 앱이 없을 때의 응답 |
|---|---|
| `initialize` | 앱이 마지막으로 보낸 `serverInfo` · `capabilities` · `instructions`. 저장된 값이 없으면 서버 이름과 빈 capabilities. `protocolVersion` 은 Agent가 요청한 값(지원하는 경우) |
| `ping` | `{}` |
| `tools/list` · `prompts/list` · `resources/list` · `resources/templates/list` (첫 페이지) | 앱이 마지막으로 보낸 목록, 없으면 빈 목록 |
| 그 밖의 모든 요청(`tools/call` 등) | 바로 `-32010` (재접속 중일 때만 ≤ 10초 대기) |

- 앱의 `initialize` 응답이든 Gateway의 대리 응답이든, Agent가 받는 `capabilities.tools.listChanged`(있으면 prompts · resources 도)는 항상 `true` 입니다.
- 대리 `initialize` 로 시작한 세션도 앱이 연결되면 4.3 과 같이 `initialize` 가 재생되어 이어집니다.
- 목록은 앱이 `nextCursor` 없이 한 번에 보낸 경우에만 저장합니다.

**`notifications/tools/list_changed`** — Gateway는 다음 경우 그 서버의 열린 Agent 세션마다 이 알림을 GET 스트림으로 보냅니다.
- 앱이 연결되어 `hello` 를 보냈을 때(`hello` 가 없으면 연결 2초 뒤). 이때 Gateway는 먼저 **도구 확인 세션**으로 앱의 현재 `tools/list` 를 받아 저장(해시 비교)한 뒤 알림을 보냅니다. 저장된 capabilities 에 prompts · resources 가 있으면 `notifications/prompts/list_changed` · `notifications/resources/list_changed` 도 보냅니다.
- Agent의 목록 요청에 앱이 돌려준 목록이 저장된 목록과 다를 때. 그 서버의 열린 세션 **모두**에 보냅니다.
- 비교는 도구 **이름만이 아니라 항목 전체**(`inputSchema` · `description` · `annotations` …)의 해시입니다. 객체 키 순서와 항목 순서는 무시합니다(정규화 JSON, SHA-256). 이름 목록만 비교하는 클라이언트도 스키마 변경을 놓치지 않게 하려는 것입니다. 이벤트 로그에 `app.list_changed`(전후 해시 앞 12자리) · `app.announced`(`toolsChanged`)가 남습니다.

**도구 확인 세션** — 앱 연결마다 한 번, Gateway가 자기 이름으로 짧은 세션을 엽니다: `open`(`agent.label` = `"MCP Gateway (tool check)"`) → `initialize` → `notifications/initialized` → `tools/list` → `close`. 앱은 이것을 보통 Agent 세션처럼 처리하면 됩니다(별도 구현 불필요). 이 세션에서 앱이 Agent에게 보내는 요청(sampling 등)은 `-32601` 로 거절됩니다. 10초 안에 답하지 않으면 확인을 건너뛰고 알림만 보냅니다.
- 앱이 보낸 `list_changed` 는 그 세션에 그대로 전달합니다.

**`-32010` 의 `error.data`**
```json
{
  "code": -32010,
  "message": "The app serving this MCP server is not connected to the gateway (last connected 2026-12-03T01:02:03.000Z). Open the app on your phone and keep the screen on. Turn on the connection in Settings > AI agent connection.",
  "data": {
    "lastConnectedAt": "2026-12-03T01:02:03.000Z",
    "lastDisconnectedAt": "2026-12-03T01:05:00.000Z",
    "lastDisconnectReason": "code 1001: going away",
    "hint": "Open the app on your phone and keep the screen on. Turn on the connection in Settings > AI agent connection.",
    "hintKo": "휴대폰에서 앱을 열어 화면을 켜 두세요. 설정 > AI 에이전트 연결에서 연결을 켜세요."
  }
}
```
한 번도 연결된 적이 없으면 `lastConnectedAt` 은 `null` 이고 메시지는 `(the app has never connected)` 입니다.

### 5.4 Gateway가 만드는 오류 (Agent가 받는 값)

| 코드 | 상황 |
|---|---|
| `-32010` | 앱이 연결되어 있지 않음. 바로 돌려주며, 재접속 중일 때만 ≤ 10초 기다림. `data` 에 마지막 연결 시각 · 안내(5.3.1) |
| `-32011` | 앱 응답 시간 초과 |
| `-32012` | 응답 전에 앱 연결이 끊김 |
| `-32013` | Gateway가 세션을 닫음 |
| `-32014` | 재접속한 앱에서 세션 재개 실패 |

앱이 직접 쓰는 오류 코드는 JSON-RPC 표준(`-32700`~`-32603`)과 MCP 관례를 따르세요.
예를 들어 리소스가 없으면 `-32002` 입니다. Gateway 전용 범위인 `-32010`~`-32019` 는 쓰지 마세요.

---

## 6. 파일 중계 (0.2.0+)

### 6.1 목적과 흐름

KML·CSV·백업 JSON 같은 파일을 MCP 메시지(base64)에 실으면 Agent의 컨텍스트를 크게 차지하고 크기 한계에도 걸립니다.
파일 중계는 파일 **바이트를 MCP 밖의 HTTPS로** 주고받게 합니다.

- Gateway가 짧은 시간만 유효한 **1회용 슬롯** 을 만들고, 두 개의 URL을 줍니다.
  - `appUrl`: 앱용. 앱 토큰으로 인증합니다.
  - `agentUrl`: Agent용 **능력 URL(capability URL)**. URL 자체가 비밀이며, 아는 사람만 쓸 수 있습니다.
- MCP 도구는 URL과 메타데이터만 주고받습니다.
- 슬롯은 만든 앱 토큰의 **서버에 묶입니다**. 다른 서버의 토큰으로는 조회·접근할 수 없습니다.
- 앱 연결이 끊겨도 슬롯은 유효 시간까지 남습니다.

| 방향 (`direction`) | 뜻 | 바이트를 올리는 쪽 | 받는 쪽 |
|---|---|---|---|
| `download` | 앱 → Agent (내보내기) | 앱: `PUT appUrl` | Agent: `GET agentUrl` |
| `upload` | Agent → 앱 (가져오기) | Agent: `PUT agentUrl` (또는 multipart `POST`) | 앱: `GET appUrl` |

**내보내기 (download)**

```diagram
Agent                        Gateway                               App
  | tools/call export_kml       |                                     |
  |---------------------------->|-- message {tools/call} ------------>|
  |                             |<- rpc files.create(download) -------|
  |                             |-- rpc_result {appUrl, agentUrl} --->|
  |                             |<======= PUT appUrl (bytes) =========|  app token
  |                             |<- message {result: resource_link} --|
  |<-- result (agentUrl) -------|                                     |
  |===== GET agentUrl =========>|  capability URL                     |
  |<==== bytes =================|                                     |
```

**가져오기 (upload)**

```diagram
Agent                        Gateway                               App
  | tools/call begin_import     |-- message ------------------------->|
  |                             |<- rpc files.create(upload) ---------|
  |<-- result (agentUrl) -------|<- message {result: agentUrl} -------|
  |===== PUT agentUrl =========>|                                     |
  |<==== 201 {size, sha256} ====|                                     |
  | tools/call import({fileId}) |-- message ------------------------->|
  |                             |<- rpc files.status / GET appUrl ====|  app token
  |                             |<- rpc files.delete -----------------|
  |<-- result ------------------|<- message {result} -----------------|
```

### 6.2 기능 확인

- `welcome.features` 에 `"files"` 가 있을 때만 파일 중계를 쓸 수 있습니다.
- 없으면(파일 중계를 끈 Gateway, 0.1.x) 앱은 작은 파일을 MCP 결과에 base64로 넣는 등 **대체 경로** 를 써야 합니다.
- 한도는 `welcome.files` 로 알 수 있습니다.

| 항목 | 기본값 | 운영자 설정 |
|---|---|---|
| 파일 하나 최대 크기 | 50 MiB | `FILES_MAX_BYTES` |
| 기본 유효 시간 | 900초 | `FILES_DEFAULT_TTL_SEC` |
| 최대 유효 시간 | 3600초 | `FILES_MAX_TTL_SEC` |
| 서버별 총량 | 200 MiB | `FILES_SERVER_QUOTA_BYTES` |
| Gateway 전체 총량 | 1 GiB | `FILES_GLOBAL_QUOTA_BYTES` |

총량은 슬롯이 채워지기 전에는 `maxBytes` 만큼, 채워진 뒤에는 실제 크기만큼 차지합니다.

### 6.3 제어 메서드

#### `files.create`

| 인자 | 필수 | 설명 |
|---|---|---|
| `direction` | 필수 | `"download"` 또는 `"upload"` |
| `name` | 필수 | 파일 이름. 경로 구분자와 제어 문자는 `_` 로 바뀌고 200자로 잘립니다. 다운로드 응답의 `Content-Disposition` 에 쓰입니다 |
| `mimeType` | 선택 | 기본 `application/octet-stream`. 다운로드 응답의 `Content-Type` 으로 **고정** 됩니다(6.5의 예외 참고) |
| `maxBytes` | 선택 | 이 슬롯의 최대 크기. 기본은 Gateway 최대값이고, 그보다 크면 `too_large` 입니다 |
| `ttlSec` | 선택 | 유효 시간(초). 10 이상 `maxTtlSec` 이하이고, 기본은 `defaultTtlSec` 입니다 |
| `maxDownloads` | 선택 | `download` 슬롯을 Agent가 받을 수 있는 횟수. 1~100, 기본 3(재시도 대비) |

결과:

```json
{
  "fileId": "0b6c2f0e-…",
  "appUrl": "https://gw.example.com/files/app/0b6c2f0e-…",
  "agentUrl": "https://gw.example.com/files/Qm9yN2…",
  "expiresAt": 1796019000000
}
```

- `expiresAt` 은 Unix 밀리초입니다.
- URL은 `PUBLIC_URL` 기준 절대 URL입니다. `PUBLIC_URL` 이 없으면 앱이 터널에 접속한 주소를 기준으로 만듭니다.
- **`agentUrl` 은 비밀** 입니다. 도구 결과로 Agent에게만 주고, 앱 로그나 분석 도구에 남기지 마세요.

#### `files.status`

인자 `{ fileId }`. 결과:

```json
{ "state": "ready", "direction": "upload", "name": "backup.json", "mimeType": "application/json",
  "expiresAt": 1796019000000, "size": 20480, "sha256": "9f86d0…", "uploadedAt": 1796018400000,
  "downloads": 0, "maxDownloads": 3 }
```

| `state` | 뜻 |
|---|---|
| `waiting` | 아직 바이트가 올라오지 않음(올라오는 중 포함) |
| `ready` | 업로드 완료. `size`·`sha256`·`uploadedAt` 이 있음 |
| `expired` | 유효 시간이 지나 삭제됨 |
| `deleted` | `files.delete` 또는 관리자가 삭제함 |

#### `files.delete`

인자 `{ fileId }`, 결과 `{}`. 바이트를 지우고 두 URL을 즉시 무효로 만듭니다.
가져오기를 마쳤거나 내보내기가 더 필요 없으면 지우는 것을 권장합니다(SHOULD). 총량을 빨리 돌려받을 수 있습니다.

#### 오류 코드 (`rpc_error.error.code`)

| 코드 | 뜻 |
|---|---|
| `invalid` | 인자가 잘못됨 |
| `too_large` | `maxBytes` 가 Gateway 한도보다 큼 |
| `quota` | 서버별 또는 전체 총량 초과 |
| `not_found` | 없는 파일이거나 다른 서버의 파일 |
| `expired` | (예약) 만료된 파일 |
| `unsupported` | 모르는 메서드, 또는 파일 중계가 꺼져 있음 |

### 6.4 앱용 HTTP 엔드포인트

모두 `Authorization: Bearer mgw_app_…` 가 필요합니다(터널과 같은 토큰).

| 요청 | 대상 슬롯 | 성공 | 실패 |
|---|---|---|---|
| `PUT /files/app/{fileId}` + 원본 바이트 | `download` | `201 {fileId, size, sha256}` + `X-Content-SHA256` | 401 토큰 없음, 404 없음·다른 서버·만료, 409 이미 올림 또는 방향이 다름, 413 크기 초과 |
| `GET /files/app/{fileId}` | `upload` | `200` + 바이트, `X-Content-SHA256` | 401, 404, 409 아직 Agent가 올리지 않음(`not_ready`) 또는 방향이 다름 |

- 앱이 `upload` 슬롯을 읽는 것은 Agent의 다운로드 횟수에 포함되지 않습니다.
- 본문은 그대로의 바이트(raw)입니다. `Content-Type` 은 무시하며, 슬롯의 `mimeType` 이 기준입니다.

### 6.5 Agent용 HTTP 엔드포인트 (능력 URL)

| 요청 | 대상 슬롯 | 성공 |
|---|---|---|
| `GET {agentUrl}` | `download` | `200` + 바이트 |
| `PUT {agentUrl}` + 원본 바이트 | `upload` | `201 {fileId, size, sha256}` |
| `POST {agentUrl}` (multipart/form-data, 필드 이름 `file`) | `upload` | `201 {fileId, size, sha256}` |

- **인증**: 기본은 URL만으로 충분합니다(curl·WebFetch 호환). 토큰은 192비트 난수입니다.
  - 관리 UI의 서버 설정 「파일 중계 URL에도 Agent API 키 요구」를 켜면 그 서버의 Agent API 키를 `Authorization: Bearer mgw_key_…` 로 함께 보내야 하고, 없으면 401입니다.
- **다운로드 응답 헤더**:
  - `Content-Type`: 슬롯의 `mimeType`. 단 `text/html`, `image/svg+xml`, `*/javascript`, `*/xml` 등 브라우저가 실행할 수 있는 형식은 `application/octet-stream` 으로 바꿉니다.
  - `Content-Disposition: attachment; filename="…"; filename*=UTF-8''…`
  - `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, `Content-Security-Policy: default-src 'none'; sandbox`, `X-Content-SHA256`
- **업로드**: 같은 슬롯에 두 번째 업로드는 `409` 입니다. 크기 초과는 `413` 이며, 이때 슬롯은 다시 업로드할 수 있는 상태로 남습니다.
- **404**: 없는 토큰, 만료, 다운로드 횟수 초과, 아직 업로드되지 않은 다운로드 슬롯, 방향이 다른 요청은 **모두 같은 404** 입니다(열거 방지). 없거나 만료된 토큰으로 같은 IP에서 분당 60회를 넘게 요청하면, 잠시 그 IP의 요청을 모두 404로 막습니다.

Agent 예:

```bash
curl -fSL -o trip.kml 'https://gw.example.com/files/Qm9yN2…'                    # 내보내기 받기
curl -fS -T backup.json 'https://gw.example.com/files/Zx81kQ…'                   # 가져오기 올리기 (PUT)
curl -fS -F 'file=@places.csv' 'https://gw.example.com/files/Zx81kQ…'            # 가져오기 올리기 (multipart)
```

### 6.6 MCP 도구 결과에 담는 방법 (권장)

내보내기 도구의 결과 예:

```json
{
  "content": [
    { "type": "resource_link", "uri": "https://gw.example.com/files/Qm9yN2…", "name": "trip.kml",
      "mimeType": "application/vnd.google-earth.kml+xml", "size": 18234 },
    { "type": "text", "text": "파일을 받으려면: curl -fSL -o trip.kml 'https://gw.example.com/files/Qm9yN2…' (15분 후 만료, 3회까지)" }
  ]
}
```

가져오기는 두 도구로 나누는 방식을 권장합니다.

1. `begin_upload({name, mimeType, size})` 가 `files.create(upload)` 를 부르고 `agentUrl`, `fileId`, 만료 시각, curl 예시를 돌려줍니다.
2. Agent가 업로드한 뒤 `import_xxx({fileId})` 를 부르면, 앱은 다음 순서로 처리합니다.
   - `files.status` 로 `ready` 와 크기를 확인합니다.
   - `GET appUrl` 로 받습니다.
   - `sha256` 을 검증하고 처리합니다.
   - `files.delete` 로 슬롯을 지웁니다.

`resource_link` 는 MCP 2025-06-18 이상의 콘텐츠 형식입니다. 그 이전 버전을 쓰는 Agent를 위해 텍스트에도 URL을 함께 넣으세요.

### 6.7 보안·운영 메모

- **받은 파일은 신뢰할 수 없는 입력** 입니다. 앱은 형식과 크기를 검증하고, 압축 파일(KMZ 등)은 풀린 크기와 항목 수를 제한하세요(zip bomb).
- **Gateway가 남기는 기록**:
  - 바이트는 `DATA_DIR/files` 에 슬롯이 끝날 때까지만 둡니다.
  - 로그와 이벤트(`file.created`, `file.uploaded`, `file.downloaded`, `file.expired`, `file.deleted`)에는 이름·크기·SHA-256 등 메타데이터만 남깁니다.
- **관리 UI**: 서버 상세의 「파일 중계」 탭에서 진행 중인 슬롯을 보고 지울 수 있습니다.
- **Caddy 등 리버스 프록시**: `/files/*` 경로를 Gateway로 넘겨야 합니다. 저장소의 `deploy/Caddyfile` 에 반영되어 있습니다.

## 7. Agent 접속 규격 (참고)

Agent(MCP 클라이언트) 쪽은 표준 **MCP Streamable HTTP** 이므로, 공식 SDK나 MCP를 지원하는 Agent라면 설정만 하면 됩니다.

| 항목 | 값 |
|---|---|
| URL | `https://{gateway-host}/mcp/{slug}` |
| 인증 | `Authorization: Bearer mgw_key_…` (헤더만 지원) |
| 메서드 | `POST` (메시지), `GET` (서버→클라이언트 SSE 스트림), `DELETE` (세션 종료) |
| 세션 | `initialize` 응답의 `Mcp-Session-Id` 를 이후 요청에 보냄. 세션은 처음 만든 API 키에서만 쓸 수 있음 |
| Origin | 브라우저 `Origin` 헤더가 있으면 `MCP_ALLOWED_ORIGINS` 에 있어야 함. 예외: 시험 콘솔을 켠 서버에 Gateway 자신의 주소(PUBLIC_URL)에서 온 요청 |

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

## 8. 앱 구현 가이드

### 8.1 클라이언트 상태 기계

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

### 8.2 수신 처리 의사코드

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

### 8.3 Swift (URLSessionWebSocketTask) 핵심 코드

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
            await handle(type: type, frame: frame)          // 8.2 의사코드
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

### 8.4 React Native / TypeScript 핵심 코드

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
    scheduleReconnect();                                  // 8.1 백오프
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

### 8.5 iOS 앱 생명주기 가이드

- iOS는 앱이 백그라운드로 가면 곧 소켓을 끊고 앱을 일시 중지합니다. **앱이 화면에 떠 있는 동안에만** 터널이 유지된다고 보고 설계하세요.
  - scene이 `active` 가 되면 `start`, `background` 로 가면 `stop` 합니다.
  - Gateway는 Agent 세션을 유지하다가 앱이 돌아오면 이어 줍니다(4.3).
- 사용자가 AI Agent로 앱을 쓰는 동안에는 **화면 자동 잠금을 끄도록** 앱에서 안내하거나 제공합니다.
  - 제공 방법: 해당 기능 화면에서 `UIApplication.shared.isIdleTimerDisabled = true`. 화면을 벗어나면 반드시 `false` 로 되돌립니다.
- 앱이 꺼져 있거나 백그라운드에 있으면 Agent는 `-32010` 을 받습니다. 앱 UI에 “AI 연결 중에는 앱을 켜 두세요” 같은 안내를 두세요.
- 연결 상태(연결됨, 재접속 중, 토큰 오류)를 앱 UI에 보여 주면 사용자가 문제를 스스로 해결하기 쉽습니다.

### 8.6 보안 요구사항 (앱)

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

### 8.7 구현 점검표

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
- [ ] (파일 중계) `welcome.features` 로 지원 여부를 확인하고, 없으면 대체 경로를 쓴다
- [ ] (파일 중계) `rpc` 응답을 `id` 로 짝맞추고, `agentUrl` 을 로그에 남기지 않는다
- [ ] (파일 중계) 받은 파일의 `sha256`·크기·형식을 검증하고, 다 쓴 슬롯을 `files.delete` 한다

---

## 9. 시험 방법

### 9.1 로컬 Gateway 실행

```bash
git clone https://github.com/yjinchoi/mcp-gateway && cd mcp-gateway
ADMIN_PASSWORD='change-me-please' docker compose -f docker-compose.local.yml up --build
# 관리 UI http://localhost:8081 → 서버 추가 → 앱 토큰 발급 → API 키 발급
```

### 9.2 앱 없이 Agent 쪽 확인

```bash
npx tsx tools/fake-app.ts ws://localhost:8080 mgw_app_…      # 가짜 앱(도구: echo, slow, progress, ask, fail)
curl -sS http://localhost:8080/mcp/<slug> \
  -H "Authorization: Bearer mgw_key_…" -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"curl","version":"1"}}}'
```

### 9.3 앱 구현 확인 시나리오

| # | 시나리오 | 기대 결과 |
|---|---|---|
| 1 | 앱 연결 후 Agent에서 `tools/list` → `tools/call` | 관리 UI 「요청 로그」에 `ok` 로 기록 |
| 2 | 도구 실행 중 Agent에서 취소 | 앱 작업이 멈추고 응답을 보내지 않음 |
| 3 | 관리 UI에서 앱 연결 「끊기」 → 바로 Agent에서 도구 호출 | 앱이 재접속하고, 재생된 `initialize` 에 응답한 뒤 도구 호출 성공. 이벤트에 `session.resumed` |
| 4 | 앱을 종료한 채 Agent에서 도구 호출 | 1초 안에 `-32010`(마지막 연결 시각 · 안내). `initialize` · `tools/list` 는 마지막 값으로 성공 |
| 4a | 앱을 종료한 채 Claude Desktop 시작 → 앱 실행 | 서버가 `failed` 가 되지 않고, 앱이 붙으면 `tools/list_changed` 를 받은 뒤 도구 호출 성공 |
| 5 | 관리 UI에서 앱 토큰 폐기 | 앱이 close 4401을 받고 재접속하지 않으며 토큰 오류를 표시 |
| 6 | 응답 시간 한도보다 오래 걸리는 도구 | Agent는 `-32011`, 앱은 `notifications/cancelled` 수신 |
| 7 | 서로 다른 Agent 두 개가 동시에 같은 `id` 로 요청 | 두 세션 모두 올바른 결과 |
| 8 | 내보내기 도구 → Agent가 `agentUrl` 을 curl로 받음 | 같은 바이트, `X-Content-SHA256` 일치, 「파일 중계」 탭에 다운로드 횟수 증가 |
| 9 | 가져오기: `begin_upload` → curl `-T` 업로드 → `import({fileId})` | 앱이 `GET appUrl` 로 받아 처리하고 슬롯을 지움 |
| 10 | 유효 시간이 지난 `agentUrl` 로 요청 | 404 |

---

## 10. 버전 관리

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
        "heartbeatSec": { "type": "integer" },
        "features": { "type": "array", "items": { "type": "string" } },
        "files": { "type": "object", "properties": { "maxBytes": { "type": "integer" },
          "maxTtlSec": { "type": "integer" }, "defaultTtlSec": { "type": "integer" } } } } },
    { "title": "rpc (A→G)", "type": "object", "required": ["type", "id", "method"],
      "properties": { "type": { "const": "rpc" }, "id": { "type": ["string", "number"] },
        "method": { "type": "string", "maxLength": 100 }, "params": { "type": "object" } } },
    { "title": "rpc_result (G→A)", "type": "object", "required": ["type", "id", "result"],
      "properties": { "type": { "const": "rpc_result" }, "id": { "type": ["string", "number"] }, "result": {} } },
    { "title": "rpc_error (G→A)", "type": "object", "required": ["type", "id", "error"],
      "properties": { "type": { "const": "rpc_error" }, "id": { "type": ["string", "number"] },
        "error": { "type": "object", "required": ["code", "message"],
          "properties": { "code": { "type": "string" }, "message": { "type": "string" } } } } },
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
