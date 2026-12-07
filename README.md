# MCP Gateway

아이폰 앱 안에서 돌아가는 MCP 서버를 외부 AI Agent가 쓸 수 있게 해 주는 중계 서버입니다.

iOS 앱은 보안 정책 때문에 다른 앱이나 외부 AI Agent가 들어오는 연결을 받을 수 없습니다. 그래서 방향을 바꿉니다.
앱이 Gateway로 **나가는** 연결(WebSocket 터널)을 열고, Agent는 Gateway를 보통의 MCP 서버(Streamable HTTP)로 보고 접속합니다.
Gateway는 Agent의 요청을 터널로 앱에 넘기고 앱의 응답을 Agent에 돌려줍니다.

```
 AI Agent ──HTTPS (MCP Streamable HTTP, Bearer 키)──▶ ┌──────────────┐ ◀──WSS 터널 (앱 토큰)── iPhone 앱
 (Claude 등)   POST/GET/DELETE /mcp/{slug}           │  MCP Gateway  │      /tunnel              (MCPGatewayKit)
                                                      │  로그·모니터링 │
 관리자 ──────────── Web UI (별도 포트) ────────────▶ └──────────────┘
```

## 주요 기능

- **여러 MCP 서버** — 앱(또는 앱의 기능)마다 서버를 등록하고 각각 `/mcp/{slug}` 로 노출합니다.
- **투명한 MCP 중계** — 요청, 응답, 알림을 모두 양방향으로 그대로 전달합니다. progress 알림, 취소, 앱→Agent 요청(sampling·elicitation 등)도 포함합니다.
- **파일 중계** — KML·CSV·백업 같은 파일을 MCP 메시지에 싣지 않고, 1회용 URL로 앱과 Agent가 HTTPS로 직접 주고받습니다(만료·횟수·용량 제한, 서버별 격리).
- **세션 유지** — 앱이 백그라운드로 가거나 네트워크가 바뀌어 터널이 끊겨도 Agent 세션은 살아 있습니다. 앱이 다시 접속하면 Gateway가 `initialize` 를 재생해 세션을 이어 줍니다.
- **앱 재접속 대기** — 앱이 방금(15초 안에) 끊겨 재접속 중일 때만 요청이 설정한 시간(기본·최대 10초)만큼 기다립니다.
- **앱이 꺼져 있어도 연결 유지** — 앱이 연결되어 있지 않으면 `initialize` · `tools/list`(prompts·resources 목록 포함)는 앱이 마지막으로 보낸 값으로 답하고(`listChanged: true`), 도구 호출은 기다리지 않고 바로 `-32010` 에 마지막 연결 시각과 재연결 안내를 담아 돌려줍니다. 앱이 다시 붙으면 앱의 도구 목록을 직접 받아 저장하고, 열린 Agent 세션에 `notifications/tools/list_changed` 를 보냅니다. 도구 이름이 같아도 스키마(`inputSchema` 등)가 바뀌면 바뀐 것으로 봅니다(정규화 JSON 해시).
- **시험 콘솔(App Review)** — 서버별로 켜는 `/console/{slug}` 페이지에서 그 서버의 API 키로 로그인해, AI 에이전트 없이 버튼으로 도구를 호출합니다(도구 목록 · 앱 정보 · 여행 목록 · 시험 여행 만들기 · 되돌리기 · 고급 `tools/call`). 일반 MCP 세션을 그대로 쓰고, 앱에는 `Test console` 로 보입니다. 절차는 [App Review용 시험 서버 만들기](docs/APP_REVIEW.md).
- **시간 한도와 취소** — 앱이 응답하지 않으면 Agent에 오류를 돌려주고, 앱에는 `notifications/cancelled` 를 보냅니다.
- **Web UI 관리**
  - 서버 등록·설정, 앱 토큰과 Agent API 키 발급·폐기
  - 관리자 계정 관리
  - 실시간 연결·세션 현황, 강제 연결 끊기와 세션 종료
- **로깅·모니터링**
  - 모든 요청·응답 기록: 메서드, 도구, 상태, 소요 시간, 크기, 본문
  - 민감한 키는 자동 마스킹하고, 서버별로 본문 기록을 끌 수 있습니다.
  - 필터 검색, 실시간 보기, NDJSON 내보내기
  - 요청 수·오류율·지연(p50/p95/p99) 지표, 메서드·도구별 통계
  - 연결·인증 이벤트와 관리 작업 감사 로그
- **앱 연동 명세** — 앱 개발자와 AI Agent가 참조할 수 있는 상세 [프로토콜 명세](docs/PROTOCOL.md) (+ PDF)와 Swift 참고 구현을 제공합니다.

## 설치

공개 Docker 이미지를 씁니다. linux/amd64·arm64를 지원하고, 소스를 빌드할 필요가 없습니다.
같은 이미지를 두 레지스트리에 올리므로 편한 쪽을 쓰면 됩니다.

| 레지스트리 | 이미지 |
|---|---|
| GitHub Container Registry (compose 기본값) | `ghcr.io/yjinchoi/mcp-gateway` |
| Docker Hub | `yjinchoi/mcp-gateway` (<https://hub.docker.com/r/yjinchoi/mcp-gateway>) |

Docker Hub는 로그인하지 않은 다운로드에 횟수 제한이 있습니다. 자주 받는 환경이라면 GHCR을 권장합니다.

| 태그 | 내용 |
|---|---|
| `latest` | `main` 브랜치 최신 |
| `0.1.0` 등 | 릴리스 버전. 운영에는 버전 고정을 권장합니다 |

### 가장 간단한 실행 (한 줄)

```bash
docker run -d --name mcp-gateway --restart unless-stopped \
  -p 8080:8080 -p 127.0.0.1:8081:8081 \
  -e PUBLIC_URL=https://gw.example.com \
  -v mcp-gateway-data:/data \
  ghcr.io/yjinchoi/mcp-gateway:latest
docker logs mcp-gateway | grep -A3 "Initial admin"     # 1회용 관리자 비밀번호
```

- Docker Hub 이미지를 쓰려면 마지막 줄을 `yjinchoi/mcp-gateway:latest` 로 바꾸세요.
- 이미지에 기본값이 들어 있어 보통 **`PUBLIC_URL` 만 넣으면 됩니다**(0.3.0 이상). 기본값은 다음과 같습니다.
  - `ADMIN_PORT=8081`: 관리 UI 분리
  - `TRUST_PROXY=true`
  - `COOKIE_SECURE=auto`
  - `PUID`/`PGID=auto`: `/data` 소유자로 실행
  - `PUBLIC_URL`, `ADMIN_PASSWORD` 의 기본값 `auto` 는 「설정 안 함」이라는 뜻입니다. Synology Container Manager가 빈 값을 허용하지 않아 빈 값 대신 넣었습니다.
- 이 방식은 HTTPS를 직접 제공하지 않습니다. 앞단에 리버스 프록시(TLS)를 두세요.
- 프록시가 없다면 아래 「운영 배포」의 compose 구성을 쓰세요. Caddy가 인증서를 자동으로 발급합니다.

### 로컬 체험 (HTTP)

```bash
curl -O https://raw.githubusercontent.com/yjinchoi/mcp-gateway/main/docker-compose.local.yml
docker compose -f docker-compose.local.yml up -d
docker compose -f docker-compose.local.yml logs gateway | grep -A3 "Initial admin"
```

- 관리 UI: http://localhost:8081 (첫 로그인 때 비밀번호를 바꿉니다)
- Agent / 앱 접속: http://localhost:8080

1. UI에서 **MCP 서버 추가** → **앱 토큰 발급**. 앱 토큰은 발급 화면에서 한 번만 보입니다.
2. **Agent API 키 발급**. 접근할 서버를 고르면 Claude Code·JSON 설정 예시가 함께 나옵니다.
3. 앱을 연결하고 Agent에서 도구를 호출합니다.

앱 없이 시험하려면 저장소의 가짜 앱이나 Swift 데모(macOS)를 쓰세요.

```bash
npx tsx tools/fake-app.ts ws://localhost:8080 mgw_app_…
# 또는: cd sdk/swift && swift run mcp-gateway-demo ws://localhost:8080/tunnel mgw_app_…
claude mcp add --transport http demo http://localhost:8080/mcp/<slug> --header "Authorization: Bearer mgw_key_…"
```

### 데이터 폴더와 실행 사용자 (NAS 포함)

- 데이터는 컨테이너의 `/data` 에 저장됩니다. Docker 볼륨이나 호스트 폴더를 연결하세요.
  - **컨테이너를 다시 만들 때도 같은 폴더를 연결해야** 설정과 토큰이 유지됩니다.
- **Gateway는 root로 실행되지 않습니다.** 컨테이너는 root로 시작해 실행 사용자를 정하고 `/data` 권한을 맞춘 뒤, 그 사용자로 내려가 실행됩니다.
  - `PUID`/`PGID` 가 `auto`(기본)이거나 비어 있으면 **`/data` 폴더의 소유자로 실행** 합니다. NAS 공유 폴더는 소유자를 바꾸지 않고 그대로 씁니다.
  - 폴더 소유자가 root이면 `1000:1000` 으로 실행하고 폴더 소유자를 그쪽으로 맞춥니다.
  - `PUID`/`PGID` 에 값을 넣으면 그 uid/gid로 실행합니다.
  - `--user`(compose의 `user:`)로 직접 사용자를 지정하면 이 단계를 건너뜁니다. 이때는 그 사용자가 `/data` 에 쓸 수 있어야 합니다.
- **보안 옵션을 쓸 때**: `cap_drop: [ALL]` 로 권한을 모두 뺀다면, 시작 단계에 필요한 `cap_add: [CHOWN, DAC_OVERRIDE, FOWNER, SETUID, SETGID]` 를 함께 주세요. 저장소의 compose 파일에는 들어 있습니다.
  - 이 권한은 시작 스크립트만 씁니다. Gateway 프로세스는 일반 사용자라 권한이 없습니다.

#### Synology NAS (Container Manager)

1. **폴더 만들기**: File Station에서 데이터 폴더를 만듭니다. 예: `docker/mcp-gateway`
2. **이미지 받기**: Container Manager → 레지스트리에서 `yjinchoi/mcp-gateway` 를 받습니다. 또는 이미지 → 추가 → URL에서 `ghcr.io/yjinchoi/mcp-gateway` 를 입력합니다.
3. **컨테이너 만들기**:
   - **포트**: 로컬 포트 `8080` → 컨테이너 `8080`, 로컬 포트 `8081` → 컨테이너 `8081`
     - 8081(관리 UI)은 공유기에서 포트 포워딩하지 마세요.
   - **볼륨**: `docker/mcp-gateway` → `/data`
   - **환경 변수**: 이미지 기본값이 미리 채워져 있습니다(0.3.2 이상). **`PUBLIC_URL` 의 `auto` 를 실제 주소로 바꾸기만** 하면 됩니다. 나머지 `auto` 값은 그대로 둡니다.
     - 예: `https://gw.내도메인` 또는 `https://<NAS>.<tailnet>.ts.net`
     - 끝에 `/` 를 붙이지 않습니다.
     - 처음 관리자 계정은 `ADMIN_USERNAME`(기본 `admin`)과 `ADMIN_PASSWORD`(12자 이상)로 정할 수 있습니다. 둘 다 생성 화면에 나옵니다.
       - `ADMIN_PASSWORD` 를 `auto` 로 두면 로그에 1회용 비밀번호가 출력됩니다.
       - 이 값은 **데이터가 비어 있을 때(처음 시작할 때)만** 쓰입니다.
       - 계정이 만들어진 뒤에는 컨테이너 설정에서 지워도 됩니다. 이미 계정이 있으면 무시하고 로그에 알려 줍니다.
4. **관리 UI 열기**
   - 같은 네트워크에서 `http://NAS주소:8081` 로 접속합니다.
   - `COOKIE_SECURE=auto` 라 HTTP 내부망 접속에서도 로그인됩니다.
   - HTTPS로 접속하면 HTTPS 전용 쿠키를 씁니다.
5. **외부(HTTPS) 공개**: 둘 중 하나를 씁니다.
   - **Tailscale Serve**: `tailscale serve --bg http://127.0.0.1:8080`. 관리 UI까지 HTTPS로 쓰려면 `--https=8443 http://127.0.0.1:8081` 도 엽니다.
     - tailnet 밖(예: App Store 심사관)에서도 접속해야 하면 같은 주소에 **Tailscale Funnel** 을 켭니다. 관리 UI 포트는 공개하지 않습니다. 절차는 [`docs/APP_REVIEW.md`](docs/APP_REVIEW.md#공개-https-주소-만들기-tailscale-funnel)를 보세요.
   - **DSM 역방향 프록시**: HTTPS → `localhost:8080` 으로 연결하고, 사용자 지정 헤더에서 **WebSocket** 을 추가합니다.

## 운영 배포 (HTTPS)

`docker-compose.yml` 은 Gateway와 Caddy(Let's Encrypt 인증서 자동 발급)를 함께 띄웁니다.

```bash
mkdir mcp-gateway && cd mcp-gateway
for f in docker-compose.yml .env.example deploy/Caddyfile; do
  curl -fsSL --create-dirs -o "$f" "https://raw.githubusercontent.com/yjinchoi/mcp-gateway/main/$f"
done
cp .env.example .env        # GATEWAY_DOMAIN, PUBLIC_URL, ADMIN_PASSWORD 등 설정
docker compose up -d
```

업데이트는 `docker compose pull && docker compose up -d` 로 합니다. 데이터는 볼륨에 남습니다.

- 인터넷에는 `/mcp/*`, `/tunnel`, `/files/*`, `/healthz` 만 공개됩니다(Caddy에서 나머지는 404).
- 관리 UI는 `127.0.0.1:8081` 에만 열립니다. 원격에서는 SSH 터널로 접속하세요.
  `ssh -L 8081:127.0.0.1:8081 server` 후 http://localhost:8081 로 엽니다.
  인터넷에 열어야 한다면 `deploy/Caddyfile` 의 IP 허용 목록 예시를 쓰세요.
- 데이터(SQLite)는 `gateway-data` 볼륨에 저장됩니다. 백업은 볼륨의 `gateway.db*` 파일을 복사하면 됩니다.
- 관리자 비밀번호를 잊었다면 `docker compose exec gateway node dist/cli/resetPassword.js admin` 을 실행하세요. 데이터 폴더 소유자 권한으로 실행되므로 파일 권한이 꼬이지 않습니다.

### 환경 변수

| 변수 | 기본값 | 설명 |
|---|---|---|
| `PORT` | 8080 | 공개 포트 (MCP·터널) |
| `PUID` / `PGID` | auto | Gateway를 실행할 uid/gid. `auto` 면 `/data` 소유자(root면 1000:1000) |
| `ADMIN_PORT` | 8081 (이미지) | 관리 UI·API 전용 포트. `PORT` 와 같은 값을 주면 공개 포트에서 함께 제공 |
| `PUBLIC_URL` | auto | **외부 접속 주소**(예: `https://gw.example.com`). 앱 터널·MCP·파일 중계 URL의 기준. 비우면 요청 주소로 추측하고 관리 UI에 경고 |
| `TRUST_PROXY` | true (이미지) | 리버스 프록시 한 단계를 신뢰해 실제 클라이언트 IP를 기록. 프록시 없이 인터넷에 직접 노출할 때는 `false` |
| `COOKIE_SECURE` | auto | 관리 쿠키. `auto` 는 HTTPS 페이지에서 Secure 쿠키, HTTP 페이지에서 일반 쿠키. `true` 는 HTTPS 전용 |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | admin / auto | 빈 DB에서 처음 만드는 관리자. 비밀번호는 12자 이상, `auto` 면 1회용 비밀번호를 로그에 출력. 계정이 이미 있으면 무시 |
| `ADMIN_SESSION_TTL_HOURS` | 12 | 관리자 로그인 최대 유지 시간 (2시간 미사용 시 만료) |
| `REQUEST_TIMEOUT_MS` | 60000 | 앱 응답 시간 한도 기본값 (서버별로 변경 가능) |
| `WAIT_FOR_DEVICE_MS` | 10000 | 재접속 중인 앱을 기다리는 시간 기본값, 최대 10000 (서버별로 변경 가능) |
| `RECONNECT_GRACE_MS` | 15000 | 앱이 끊긴 뒤(또는 Gateway 시작 뒤) 이 시간 안이면 「재접속 중」으로 보고 기다림. 그 밖에는 바로 `-32010` |
| `SESSION_IDLE_TIMEOUT_MS` | 3600000 | Agent 세션 유휴 만료 |
| `DEFAULT_RATE_LIMIT_PER_MIN` | 600 | API 키별 분당 요청 한도 기본값 (0 = 무제한) |
| `LOG_RETENTION_DAYS` / `LOG_MAX_ROWS` | 14 / 500000 | 로그 보존 기간과 최대 행 수 |
| `LOG_REDACT_KEYS` | | 추가로 마스킹할 JSON 키 (쉼표 구분) |
| `MCP_ALLOWED_ORIGINS` | | `/mcp` 를 부를 수 있는 브라우저 Origin. 비우면 Origin 헤더가 있는 요청을 모두 거부 |
| `MCP_BODY_LIMIT_BYTES` / `TUNNEL_MAX_PAYLOAD_BYTES` | 4 MiB / 16 MiB | 요청 본문·터널 메시지 최대 크기 |
| `FILES_ENABLED` | true | 파일 중계(앱↔Agent 직접 업로드·다운로드) 사용 |
| `FILES_MAX_BYTES` | 52428800 | 중계 파일 하나 최대 크기 (50 MiB) |
| `FILES_DEFAULT_TTL_SEC` / `FILES_MAX_TTL_SEC` | 900 / 3600 | 파일 슬롯 기본·최대 유효 시간 |
| `FILES_SERVER_QUOTA_BYTES` / `FILES_GLOBAL_QUOTA_BYTES` | 200 MiB / 1 GiB | 서버별·전체 파일 총량 |

## AI Agent 연결

### Claude Code

```bash
claude mcp add --transport http <이름> https://<gateway>/mcp/<slug> --header "Authorization: Bearer mgw_key_…"
```

### Claude Desktop — 확장 프로그램(.mcpb)으로 설치 (권장)

Claude Desktop의 「커넥터 → 사용자 지정 커넥터」는 Anthropic 서버를 거쳐 연결하고 API 키 헤더를 넣을 수 없습니다. 그래서 다음 두 경우에는 쓸 수 없습니다.
- tailnet·내부망 전용 Gateway
- API 키 인증

대신 **Claude Desktop 확장 프로그램** 을 씁니다.
- 확장은 사용자 컴퓨터에서 실행되므로 Tailscale 안의 Gateway에도 연결됩니다.
- API 키는 Claude Desktop이 비밀 값으로 보관합니다.
- 개발자 모드나 설정 파일 편집이 필요 없습니다.

1. **받기**: [최신 릴리스](https://github.com/yjinchoi/mcp-gateway/releases/latest)에서 **`mcp-gateway.mcpb`** 를 받습니다.
   - 직접 링크: https://github.com/yjinchoi/mcp-gateway/releases/latest/download/mcp-gateway.mcpb
2. **설치 화면 열기**: 파일을 더블클릭하거나 Claude Desktop 창에 끌어다 놓으면 설치 화면이 열립니다.
3. **값 입력**
   - **MCP 서버 URL**: 관리 UI의 「Agent용 MCP URL」. 예: `https://gw.example.com/mcp/my-app`
   - **API 키**: 관리 UI의 「Agent API 키」에서 발급한 `mgw_key_…`
4. **설치 확인**: **설치** 를 누르면 끝입니다. 설정 → 확장 프로그램에서 켜고 끄거나 값을 바꿀 수 있습니다.
5. **업데이트**: 새 `.mcpb` 를 받아 같은 방법으로 열면 기존 확장을 덮어씁니다. URL·키는 유지됩니다. 설치 뒤 Claude Desktop을 한 번 다시 시작하세요.

조직에서 관리하는 Claude Desktop은 관리자 정책으로 직접 만든 확장 설치를 막을 수 있습니다.

**앱 개발자용: 앱 이름을 넣은 확장 만들기**: 앱 이름, 아이콘, 기본 URL을 넣은 확장을 만들어 앱 사용자에게 나눠 줄 수 있습니다.
```bash
npm ci
node desktop-extension/build.mjs --name flextrip --display-name "FlexTrip" \
  --description "FlexTrip 여행 앱을 Claude에서 사용" --icon path/to/icon-512.png \
  --default-url https://gw.example.com/mcp/flextrip --out dist/flextrip.mcpb
```

### Claude Desktop — 설정 파일로 직접 등록 (개발자용)

확장 없이 `claude_desktop_config.json` 에 [`tools/mcp-stdio-bridge.mjs`](tools/mcp-stdio-bridge.mjs)(의존성 없음, Node.js 18 이상)를 등록해도 됩니다. 설정 파일은 Claude Desktop의 개발자 모드 → Edit Config로 엽니다.
```json
{
  "mcpServers": {
    "my-app": {
      "command": "/절대/경로/node",
      "args": ["/절대/경로/mcp-stdio-bridge.mjs", "https://<gateway>/mcp/<slug>"],
      "env": { "MCP_GATEWAY_KEY": "mgw_key_…" }
    }
  }
}
```
- `command` 에는 `which node` 로 확인한 절대 경로를 씁니다. Claude Desktop은 셸 PATH(nvm 등)를 읽지 않습니다.
- 로그는 `~/Library/Logs/Claude/mcp-server-<이름>.log` 에 남습니다. `Unauthorized (HTTP 401)` 이 나오면 키, slug, 키의 접근 서버를 확인하세요.
- 브리지(확장 포함)는 Gateway에 잠시 닿지 않아도 시작에 실패하지 않습니다. `initialize` 를 몇 번 다시 시도한 뒤, 마지막으로 받은 응답(`~/.cache/mcp-gateway-bridge/`)이나 최소 응답으로 답하고 뒤에서 계속 다시 붙습니다. 다시 붙으면 Claude Desktop에 `notifications/tools/list_changed` 를 보내 도구 목록을 새로 받게 합니다. 앱 미연결 오류(`-32010`)에는 한국어 재연결 안내를 덧붙입니다.
- `mcp-remote` 는 이 Gateway에서 쓸 수 없습니다. 연결 전에 헤더 없이 확인 요청을 보내 401을 받고, OAuth 등록을 시도하다가 실패합니다.

## 앱에 붙이기

앱 쪽 SDK는 제공하지 않습니다. 앱은 **[프로토콜 명세](docs/PROTOCOL.md)** ([PDF](docs/PROTOCOL.pdf)) 를 보고 터널 클라이언트를 직접 구현합니다.
명세에는 다음 내용이 들어 있습니다.

- 프레임 형식, 세션 수명과 재개 규칙, 오류 코드
- Swift·React Native 예제 코드
- iOS 생명주기 가이드(자동 잠금 끄기 등), 보안 요구사항, 구현 점검표

`sdk/swift` 는 참고 구현(예제)이며, 핵심은 아래와 같습니다.

```swift
import MCPGatewayKit

let server = MCPServer(name: "Notes", version: "1.0")
server.addTool(name: "search_notes", description: "노트 검색",
               inputSchema: ["type": "object", "properties": ["query": ["type": "string"]], "required": ["query"]]) { ctx in
    let q = ctx.arguments["query"]?.stringValue ?? ""
    return try .json(NoteStore.shared.search(q))
}
let gateway = GatewayClient(url: URL(string: "wss://gw.example.com/tunnel")!, token: keychainToken, server: server)
gateway.start()   // scene active 때 start(), background 때 stop()
```

## 보안 설계

- **비밀 값 저장** — 앱 토큰과 API 키는 256비트 난수이고, DB에는 SHA-256 해시만 저장합니다. 원문은 발급 때 한 번만 보입니다.
- **토큰 범위**
  - 앱 토큰은 한 서버에만 쓸 수 있습니다.
  - API 키는 허용한 서버에만 쓸 수 있고, 만료일과 분당 요청 한도를 둘 수 있습니다.
  - 폐기하면 연결과 세션이 즉시 끊깁니다.
- **세션 격리** — Agent 세션은 만든 키와 서버에 묶여, 다른 키로 세션 ID를 재사용할 수 없습니다. 앱은 자기에게 열린 세션에만 메시지를 보낼 수 있습니다.
- **열거 방지** — 없는 서버와 잘못된 키에 같은 401을 돌려줍니다. 인증에 반복 실패한 IP는 1분간 차단합니다.
- **관리자 인증**
  - 비밀번호는 scrypt로 저장하고 12자 이상이어야 합니다. 첫 로그인 때 변경을 강제합니다.
  - 로그인 실패가 반복되면 계정과 IP를 잠급니다.
  - 세션 쿠키는 `__Host-` 접두어에 HttpOnly·Secure·SameSite=Strict를 씁니다.
  - 변경 요청에는 CSRF 토큰과 Origin 검사를 적용하고, 비밀번호를 바꾸면 다른 세션을 끊습니다.
- **웹 보안** — 엄격한 CSP(`script-src 'self'`, 인라인 스크립트 없음), `frame-ancestors 'none'`, HSTS, `nosniff`, `no-referrer` 헤더를 붙이고, API 응답은 `no-store` 로 둡니다.
- **MCP 엔드포인트** — DNS 리바인딩을 막기 위해 허용하지 않은 브라우저 Origin은 거부합니다(시험 콘솔을 켠 서버에 Gateway 자신의 주소에서 온 요청만 예외 — 그때도 API 키는 필요합니다). 요청 본문 크기를 제한하고, 키마다 동시 세션을 100개로 제한합니다.
- **로그 개인정보** — `password`, `token`, `secret`, `authorization`, `api_key` 등의 값은 마스킹합니다. 서버별로 본문 기록을 끌 수 있고, 보존 기간이 지나면 자동 삭제됩니다.
- **컨테이너**
  - non-root 사용자로 읽기 전용 파일시스템에서 돌고, 모든 capability를 제거하고 `no-new-privileges` 를 켭니다.
  - 런타임 이미지에서 npm을 뺐습니다.
  - 관리 포트는 localhost에만 바인딩합니다.
- **시험 콘솔** — 기본은 꺼짐이고 관리 UI에서 서버별로만 켭니다(끈 서버는 404). API 키로만 로그인하며 키는 브라우저 탭의 sessionStorage 에만 두고 `Authorization` 헤더로만 보냅니다(URL 금지). 페이지는 인라인 스크립트 없는 CSP · `frame-ancestors 'none'` 이고, 키 범위 · 속도 제한 · 감사 로그는 일반 Agent와 같습니다.
- **감사 로그** — 서버, 토큰, 키, 사용자 변경과 로그 내보내기, 강제 연결 해제를 누가 언제 했는지 기록합니다.

앱 연동 규격은 [`docs/PROTOCOL.md`](docs/PROTOCOL.md), 내부 설계는 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) 에 있습니다.

## 개발

```bash
npm install && npm --prefix web install
npm test                      # 게이트웨이 통합 테스트 (vitest)
npm run build && npm run build:web
COOKIE_SECURE=false ADMIN_PASSWORD=dev-password-123 npm run dev   # http://localhost:8080
npm --prefix web run dev      # UI 개발 서버 (Vite, /api 프록시)
docs/pdf/build.sh             # docs/PROTOCOL.md → docs/PROTOCOL.pdf (pandoc + Chrome 필요)
docker build -t ghcr.io/yjinchoi/mcp-gateway:latest .   # 이미지 직접 빌드
npx tsx tools/fake-app.ts ws://localhost:8080 mgw_app_…   # 가짜 앱
cd sdk/swift && swift test    # Swift SDK 테스트
```

Node.js 22 이상이 필요합니다(이미지에는 Node 24가 들어 있습니다).

## 라이선스와 기여

[MIT License](LICENSE). 이 저장소는 앱 사용자가 Gateway를 직접 운영할 수 있도록 공개했습니다.
포크와 자체 수정은 자유롭지만 **외부 코드 기여(Pull Request)는 받지 않습니다**([CONTRIBUTING.md](CONTRIBUTING.md)).
버그는 Issue로, 보안 취약점은 [SECURITY.md](SECURITY.md) 의 비공개 신고로 알려 주세요.
