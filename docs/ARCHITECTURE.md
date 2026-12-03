# MCP Gateway 설계

## 1. 요구사항 분석

| # | 요구사항 | 설계 결정 |
|---|---|---|
| R1 | iOS 앱은 들어오는 연결을 받을 수 없다 | 앱이 Gateway로 **나가는** WebSocket(`wss://…/tunnel`)을 연다. Gateway가 이 연결로 요청을 밀어 넣는다(리버스 터널). |
| R2 | AI Agent는 Gateway를 MCP 서버로 본다 | 표준 **MCP Streamable HTTP** 전송(프로토콜 2024-11-05 ~ 2025-11-25)을 그대로 제공한다. 공식 TypeScript SDK의 서버 전송 계층을 써서 SSE·세션 헤더·프로토콜 버전을 규격대로 처리한다. |
| R3 | 요청을 앱으로 전달해 처리 | Gateway는 JSON-RPC를 바꾸지 않는 **투명 중계기**다. Agent 세션 하나가 터널 안의 논리 세션 하나가 된다. |
| R4 | 여러 MCP 서버 지원 | 서버마다 `slug` 를 두고 `/mcp/{slug}` 로 나눈다. 앱 토큰은 한 서버에, API 키는 고른 서버들에 묶는다. |
| R5 | Web UI 관리 | React SPA를 Gateway가 직접 서빙한다. 관리 API는 별도 포트로 분리할 수 있다. |
| R6 | 요청·응답 로깅 | 요청과 응답을 한 행으로 기록한다. 알림은 별도 행으로 남긴다. 상태·시간·크기·본문(마스킹·잘라내기 적용)을 저장하고 SQLite에 일괄 쓴다. |
| R7 | 모니터링 | 실시간 상태·트래픽·이벤트는 SSE(`/api/live`)로 내보내고, 시간대별 지표는 SQL로 집계한다. |
| R8 | Docker로 쉽게 배포 | 단일 이미지와 단일 SQLite 볼륨으로 구성한다. compose에 Caddy(자동 HTTPS)를 포함한다. |
| R9 | 보안 | 아래 7절. |

### iOS 특성에서 나온 추가 요구
- **앱은 자주 끊긴다** — 백그라운드 전환, 셀룰러↔Wi-Fi 전환, 앱 종료 때문이다. 그래서 Agent 세션을 앱 연결과 분리해 두고, 재접속하면 `initialize` 를 재생해 세션을 복구한다. 방금(15초 안에) 끊긴 동안 들어온 요청만 재접속을 기다린다(`waitForDeviceMs`, 최대 10초).
- **앱이 꺼져 있을 수 있다** — 이때는 명확한 오류(`-32010 app offline`, 마지막 연결 시각 · 재연결 안내 포함)를 바로 돌려준다. Agent가 무한정 기다리지 않는다.
- **클라이언트는 시작 실패를 다시 시도하지 않는다** — Claude Desktop은 `initialize` 가 실패한 서버를 `failed` 로 두고 다시 연결하지 않는다. 그래서 앱이 없을 때도 `initialize` · 목록 요청은 앱이 마지막으로 보낸 값으로 답하고(`listChanged: true`), 앱이 돌아오거나 목록이 바뀌면 `notifications/tools/list_changed` 로 알린다. stdio 브리지도 Gateway가 잠시 안 보이면 로컬 캐시로 시작하고 뒤에서 다시 붙는다.

## 2. 구성 요소

```
src/
  index.ts              부팅, 초기 관리자 생성, 종료 처리
  app.ts                Fastify 앱 구성(공개/관리 포트), 보안 헤더, 정적 UI
  config.ts             환경 변수
  db.ts / store.ts      SQLite 스키마·마이그레이션, 데이터 접근
  logging.ts            트래픽·이벤트 기록(일괄 쓰기), 실시간 버스
  gateway/
    protocol.ts         터널 프레임 정의, JSON-RPC 판별, 오류 코드
    tunnel.ts           /tunnel WebSocket 업그레이드 + 앱 토큰 인증
    deviceConnection.ts 앱 연결 하나(프레임 검증, 하트비트)
    mcpHttp.ts          /mcp/:slug  Agent 인증·범위·속도 제한·세션 라우팅
    agentSession.ts     Agent 세션 하나: 중계, 시간 한도, 취소, 재개
    gateway.ts          연결·세션 레지스트리, 로깅, 상태 스냅샷
  files/
    fileRelay.ts        파일 중계 슬롯(생성·상태·삭제, 스트리밍 저장, SHA-256, 만료·총량)
    routes.ts           /files/app/:id (앱 토큰), /files/:cap (능력 URL) HTTP 엔드포인트
  admin/
    auth.ts             로그인, 세션 쿠키, CSRF, 비밀번호 정책
    routes.ts           관리 REST API, 지표, 로그 조회·내보내기, SSE
web/                    관리 UI (React + Vite, 외부 CDN 없음)
sdk/swift/              Swift 참고 구현(MCPGatewayKit) + 데모 실행 파일 — 앱 쪽 SDK는 공식 제공하지 않음
```

## 3. 터널 프로토콜 (`mcp-gateway.v1`)

> 앱 구현의 기준 문서는 [PROTOCOL.md](PROTOCOL.md) 입니다. 이 절은 요약입니다.

WebSocket 텍스트 프레임이고 JSON이다. 인증은 업그레이드 요청의 `Authorization: Bearer mgw_app_…` 로 한다(실패 시 HTTP 401, 업그레이드 안 됨).

| 방향 | 프레임 | 의미 |
|---|---|---|
| G→A | `{type:"welcome", protocol:1, connectionId, server:{id,slug,name}, heartbeatSec}` | 연결 수립 |
| A→G | `{type:"hello", app:{name,version,bundleId}, device:{model,system}}` | (선택) UI 표시용 |
| G→A | `{type:"open", session, agent:{label}}` | Agent 세션이 이 연결에서 시작/재개됨 |
| G↔A | `{type:"message", session, message, relatedRequestId?}` | JSON-RPC 메시지 그대로 |
| G→A | `{type:"close", session, reason}` | 세션 종료 |
| A→G | `{type:"close", session}` | 앱이 세션 종료 → Agent 세션도 종료 |
| G→A | `{type:"error", code, message}` | 프레임 오류 알림 |

- `relatedRequestId` 를 붙이면 앱→Agent 요청·알림(예: sampling)이 그 요청의 SSE 스트림으로 간다. `notifications/progress` 는 `progressToken` 으로 자동 연결한다.
- Gateway는 20초마다 WebSocket ping을 보내고, 응답이 없으면 연결을 끊는다(iOS `URLSessionWebSocketTask` 는 ping에 자동으로 응답한다).
- 연결 종료 코드: `4401` 토큰 폐기(재접속 금지), `4403` 서버 비활성/삭제, `4000` 관리자가 끊음, `1001` Gateway 종료.

## 4. 세션 수명과 재개

```
Agent ─initialize─▶ Gateway ─open + initialize─▶ App(conn#1)
                     (initialize 요청 보관)
App(conn#1) 끊김 ──▶ 처리 중 요청은 -32012 로 실패, 세션은 유지
Agent ─tools/call─▶ Gateway ─(15초 안에 끊겼으면 재접속 대기 ≤ waitForDeviceMs, 아니면 바로 -32010)─▶ App(conn#2)
                     open → initialize 재생(응답은 삼킴) → notifications/initialized → tools/call
```

- 한 서버에 앱 연결이 여러 개면 **가장 최근에 연결된** 것을 고른다.
- 새 세션은 그 연결에 고정된다. 고정된 연결이 끊기면 다음 요청 때 다른 연결로 옮긴다.
- 앱 쪽 세션 상태(구독 등)는 재개 때 사라진다. 재개되는 것은 `initialize` 협상뿐이다.
- Agent 세션은 `DELETE`, 유휴 만료(기본 1시간), 키 폐기·범위 축소, 서버 비활성화, 관리자 종료로 닫힌다.

### 오류 코드 (JSON-RPC)

| 코드 | 의미 |
|---|---|
| -32010 | 앱이 연결되어 있지 않음 (바로 반환, `data` 에 마지막 연결 시각 · 안내) |
| -32011 | 앱 응답 시간 초과 (앱에는 `notifications/cancelled` 전송) |
| -32012 | 응답 전에 앱 연결이 끊김 |
| -32013 | Gateway가 세션을 닫음 |
| -32014 | 재접속한 앱에서 세션 재개(initialize 재생) 실패 |

HTTP 수준: 401(키 없음·잘못됨·범위 밖·없는 서버), 403(허용되지 않은 Origin), 404(세션 없음 → 재initialize), 429(속도 제한·인증 실패 과다·세션 수 초과), 503(서버 비활성).

## 5. 로그와 지표

- `traffic` 테이블: 요청/응답 한 쌍당 한 행. 컬럼은 방향, 종류, 메서드, 도구명, 상태, 오류 코드·메시지, 소요 시간, 바이트, 본문이다.
  - 상태 값: `ok`, `error`(JSON-RPC 오류 또는 `isError: true` 도구 결과), `timeout`, `offline`, `cancelled`, `disconnected`, `sent`(알림)
- 본문은 마스킹한 뒤 서버별 최대 크기(기본 64KB)로 자른다. `logPayloads=false` 면 본문 없이 메타데이터만 남긴다.
- 기록은 250ms 단위로 묶어 한 트랜잭션에 쓴다. 매시간 보존 기간·최대 행 수를 넘은 행을 지운다.
- `events` 테이블: 앱 연결·해제, 세션 열림·닫힘·재개, 인증 실패, 관리 작업 감사(`audit.*`)를 기록한다.
- 지표는 `traffic` 을 시간 구간별로 집계한다(1h/6h/24h/7d). p50/p95/p99는 최근 2만 건 표본으로 계산한다.

## 6. 범위와 확장성 메모

이 프로젝트는 개인·소규모 자가 운영을 대상으로 합니다. 다음 기능은 범위 밖입니다.

- OAuth: Agent 인증은 API 키로 합니다.
- 오프라인 앱 깨우기(푸시): 앱은 사용 중 화면을 켜 두는 것을 전제로 합니다.
- 여러 인스턴스 확장

- 상태(세션·연결)는 메모리에 있으므로 **단일 인스턴스** 전제다. 수평 확장이 필요하면 slug 기준 고정 라우팅(sticky)이나 세션 레지스트리 공유(Redis)와 노드 간 전달이 필요하다.
- 로그가 아주 많으면 SQLite 대신 외부 저장소(ClickHouse·Loki 등)로 보내도록 `LogWriter` 를 바꾸면 된다.

## 7. 보안 위협과 대응

| 위협 | 대응 |
|---|---|
| 키·토큰 유출 | 256비트 난수, 해시만 저장, 발급 시 1회 표시, 즉시 폐기, 만료일, 마지막 사용 시각·IP 표시 |
| 무차별 대입 | 키 공간이 커서 사실상 불가능. IP당 실패 20회/분이면 차단. 관리자 로그인은 계정 10회·IP 30회/15분 잠금 |
| 서버 열거 | 없는 slug와 잘못된 키에 같은 401 |
| 세션 탈취 | 세션 ID(UUID)는 생성한 키·서버에만 유효 |
| 앱이 다른 앱 세션 조작 | 터널 세션 ID는 연결마다 따로 관리하고, 열지 않은 세션으로 보낸 메시지는 거부 |
| 브라우저 경유 공격(DNS 리바인딩, CSRF) | `/mcp` 는 허용 목록 밖의 Origin을 거부. 관리 API는 SameSite=Strict 쿠키 + CSRF 헤더 + Origin 검사 |
| XSS | React 이스케이프, 엄격한 CSP, 인라인 스크립트 없음, 외부 리소스 없음 |
| 관리 UI 노출 | 관리 전용 포트(localhost 바인딩), Caddy는 공개 경로만 프록시 |
| 로그 속 개인정보 | 키 기반 마스킹, 서버별 본문 기록 끄기, 보존 기간 자동 삭제, 내보내기 감사 |
| 자원 고갈 | 본문·프레임 크기 제한, 키별 속도 제한·세션 수 제한, 유휴 세션 정리, 응답 시간 한도, 컨테이너 메모리 제한 |
| 컨테이너 탈출·변조 | non-root, read-only rootfs, cap_drop ALL, no-new-privileges, 런타임 이미지에서 npm 제거 |
