# App Review용 시험 서버 만들기

App Store 심사관은 AI 에이전트 계정이 없습니다. 그래서 심사관에게 아래 세 가지만 주고, 이것만으로 MCP 기능을 시험하게 합니다.

- iPhone 앱에 넣을 **앱 토큰**(`mgw_app_…`)과 **게이트웨이 주소**
- 브라우저에서 쓸 **시험 콘솔 주소**(`https://<host>/console/<slug>`)
- 콘솔에 로그인할 **API 키**(`mgw_key_…`)

게이트웨이 관리자 계정은 주지 않습니다. 관리 UI는 계속 별도 포트에 두고 공개하지 않습니다.

심사관이 하는 일은 다음과 같습니다. iPhone에서 앱을 열어 앱 토큰을 넣고 연결합니다. 그다음 아무 브라우저에서 콘솔에 API 키로 로그인합니다. 콘솔에서 여행 목록을 보고, **Create a sample 3-day trip** 으로 시험 여행을 만든 뒤 앱 화면에 나타나는지 확인합니다. 마지막으로 **Undo last change** 로 되돌립니다.

## 시험 콘솔이란

- 서버마다 따로 켜는 공개 페이지 `/console/<slug>` 입니다. 기본값은 꺼짐이고, 끈 서버에서는 404를 돌려줍니다.
- **그 서버의 API 키로만** 로그인합니다. 관리자 계정이나 쿠키로는 로그인할 수 없습니다.
  - 키는 브라우저 탭의 sessionStorage 에만 둡니다. 탭을 닫으면 사라지고, localStorage 에는 저장하지 않습니다.
  - 키는 `Authorization: Bearer` 헤더로만 보내고, URL에는 넣지 않습니다.
- 콘솔은 따로 만든 우회 경로가 아닙니다. 일반 AI 에이전트와 똑같이 `/mcp/<slug>` 에 Streamable HTTP MCP 세션을 엽니다. 그래서 키 범위 · 분당 요청 한도 · 트래픽 로그 · 감사 로그가 그대로 적용되고, 심사관이 보는 동작이 실제 에이전트 경로와 같습니다.
  - 앱에는 이 세션의 `agent.label` 이 `Test console` 로 전달되어, 앱의 최근 요청 목록에 그 이름으로 보입니다.
  - 콘솔이 쓰는 게이트웨이 전용 경로는 `GET /console/<slug>/status` 하나입니다. 같은 API 키로 로그인을 확인하고 앱 연결 상태를 보여 줄 뿐, 도구는 호출하지 않습니다.
- 화면은 영어가 기본이고 오른쪽 위 버튼으로 한국어로 바꿀 수 있습니다. 모바일 Safari에서도 쓸 수 있습니다.

| 버튼 | 호출 |
|---|---|
| Tools | `tools/list` (도구 이름 요약) |
| App info | `tools/call app_info` |
| List trips | `tools/call trips_list` |
| Show first trip | `trips_list` → 첫 여행 `trip_get` |
| Create a sample 3-day trip | `places_edit create`(Paris, 같은 장소가 있으면 재사용) → `trip_edit create`(제목 "Review sample trip", 오늘+30일 출발, 3일, 2명) |
| Undo last change | `undo {"action":"undo"}` |
| Advanced | 앱이 `tools/list` 로 노출한 도구 이름 + JSON 인자로 `tools/call` |

결과 패널에는 요청 JSON, 응답 JSON, 걸린 시간이 나옵니다. 아래 두 오류는 안내 문구를 함께 보여 줍니다.

- 앱이 연결되어 있지 않으면 `-32010` 과 함께 「iPhone에서 FlexTrip을 열어 화면에 띄워 두세요」를 보여 줍니다.
- 앱이 읽기 전용이면 `ERR_READ_ONLY` 와 함께 「설정 > AI 에이전트 연결에서 읽기 전용을 끄세요」를 보여 줍니다.

시험 여행을 만들면 장소(Paris)와 여행이 따로 바뀝니다. 그래서 Undo 를 한 번 누르면 여행만 되돌아가고 장소는 남습니다. 장소까지 지우려면 Undo 를 한 번 더 누릅니다.

## 준비 절차 (관리자)

1. **게이트웨이 주소 확인** — 심사관은 tailnet · 사내망에 들어올 수 없으므로 게이트웨이가 **인터넷에서 열리는 https 주소**를 가져야 합니다. Tailscale로만 열어 둔 게이트웨이는 아래 「공개 https 주소 만들기」를 먼저 합니다.
   - `PUBLIC_URL` 이 심사관이 여는 주소(예: `https://gw.example.com`)와 정확히 같아야 합니다.
   - 콘솔 요청의 브라우저 Origin을 이 값과 비교하기 때문입니다. 비워 두면 리버스 프록시가 넘긴 Host/X-Forwarded-* 로 판단합니다.
   - 리버스 프록시(Tailscale Funnel 포함) 뒤에 있으면 `TRUST_PROXY=true` 로 둡니다. 그래야 분당 한도 · 실패 차단이 실제 클라이언트 IP 기준으로 동작합니다.
2. **새 서버** — 관리 UI > 서버 > 새 서버. 예: 이름 `FlexTrip (App Review)`, slug `flextrip-review`. 심사용 데이터만 쓰는 별도 서버로 만듭니다.
3. **앱 토큰 발급** — 서버 상세 > 앱 토큰 > 발급(라벨 예: `App Review iPhone`). 원문은 발급할 때 한 번만 보이니 바로 심사 메모에 옮깁니다.
4. **API 키 발급** — API 키 > 새 키. 라벨 예: `App Review`. **이 서버만** 허용하고, 만료일(예: 심사 예상 기간 + 2주)과 분당 요청 한도(예: 60)를 둡니다.
5. **시험 콘솔 켬** — 서버 상세 > 설정 > 「시험 콘솔(Test console) 공개」를 켜고 저장합니다. 개요 탭에 「시험 콘솔 URL」이 나타납니다.
6. **기록 최소화** — 같은 설정 화면에서 아래 두 가지를 맞춥니다.
   - 「요청·응답 본문 기록」을 끕니다. 메서드 · 상태 · 시간만 남습니다.
   - 게이트웨이의 `LOG_RETENTION_DAYS` 는 짧게(예: 3) 둡니다.
7. **직접 확인** — 심사관과 같은 순서로 한 번 해 봅니다.
   - 실기기에서 앱에 토큰을 넣고 연결합니다.
   - 콘솔에서 로그인 → List trips → Create a sample 3-day trip(앱 화면에 나타나는지 확인) → Undo 를 해 봅니다.
   - 앱의 「최근 요청」에 `Test console` 로 보이는지도 봅니다.
8. **심사 메모** — App Review Information 에 다음을 영문으로 적습니다.
   - 게이트웨이 주소, 앱 토큰, 콘솔 주소, API 키
   - 위 순서를 단계별로
   - 「앱을 화면에 띄워 둔 채로 콘솔을 쓰세요」라는 안내

## 심사가 끝나면

1. API 키를 **폐기**합니다(API 키 > 폐기). 열린 콘솔 세션도 바로 끊깁니다.
2. 앱 토큰을 **폐기**합니다(서버 상세 > 앱 토큰 > 폐기). 앱의 터널도 바로 끊깁니다.
3. 서버 설정에서 시험 콘솔을 **끕니다**. 서버를 다시 쓰지 않으면 서버를 **비활성화**하거나 삭제합니다.
4. 더 이상 인터넷에 열어 둘 필요가 없으면 공개를 닫습니다. Tailscale Funnel이면 `sudo tailscale funnel --https=443 off` 입니다(tailnet 안 접속은 그대로 남습니다).

## 공개 https 주소 만들기 (Tailscale Funnel)

게이트웨이를 `tailscale serve` 로 tailnet 안에만 열어 두었다면, 같은 `https://<기기>.<tailnet>.ts.net` 주소에 Funnel을 켜서 인터넷에 공개할 수 있습니다. 주소가 그대로이므로 `PUBLIC_URL` 과 앱 설정을 바꿀 필요가 없고, 인증서는 Tailscale이 발급합니다. 공유기 포트포워딩이나 도메인도 필요 없습니다.

Funnel은 **포트 단위**로 켜고, 쓸 수 있는 포트는 443 · 8443 · 10000 뿐입니다. 게이트웨이(8080)를 연 포트만 켜고, 관리 UI(8081) 포트는 tailnet 안에만 둡니다.

1. **tailnet 정책에 funnel 권한 추가** — Tailscale 관리 콘솔 > Access controls > JSON editor에서 최상위에 아래 블록을 넣고 저장합니다(이미 `nodeAttrs` 가 있으면 항목만 추가).

   ```jsonc
   "nodeAttrs": [
     {
       "target": ["autogroup:member"],
       "attr":   ["funnel"],
     },
   ],
   ```

   권한만으로는 아무것도 공개되지 않습니다. 실제로 열리는 것은 다음 단계에서 Funnel을 켠 포트뿐입니다. 이 단계를 건너뛰면 다음 명령이 「Funnel is not enabled」와 함께 켜는 링크를 출력하므로, 그 링크로 켜도 됩니다.
2. **게이트웨이 포트에 Funnel 켜기** — 게이트웨이가 도는 기기(예: NAS에 SSH)에서 실행합니다. Synology 패키지에서 `tailscale` 이 PATH에 없으면 `/var/packages/Tailscale/target/bin/tailscale` 을 씁니다.

   ```bash
   sudo tailscale funnel --bg --https=443 http://127.0.0.1:8080
   sudo tailscale funnel status
   ```

   status가 아래처럼 게이트웨이 포트만 `Funnel on`, 관리 UI 포트는 `tailnet only` 이면 됩니다. `--bg` 설정은 재부팅 · 패키지 재시작 뒤에도 유지됩니다.

   ```
   https://<기기>.<tailnet>.ts.net (Funnel on)
   |-- / proxy http://127.0.0.1:8080

   https://<기기>.<tailnet>.ts.net:8443 (tailnet only)
   |-- / proxy http://127.0.0.1:8081
   ```
3. **밖에서 확인** — Tailscale을 끈 휴대폰(LTE)에서 `https://<기기>.<tailnet>.ts.net/healthz` 가 `{"ok":true}` 인지 봅니다. 같은 주소의 `:8443` 은 열리지 않아야 합니다. tailnet 안의 컴퓨터로 확인할 때는 공용 DNS로 찾은 주소로 직접 붙어 봅니다.

   ```bash
   H=<기기>.<tailnet>.ts.net
   IP=$(dig +short @8.8.8.8 "$H" A | head -1)
   curl -s --resolve "$H:443:$IP" "https://$H/healthz"        # {"ok":true}
   curl -s -m 10 --resolve "$H:8443:$IP" "https://$H:8443/"   # 연결 실패여야 함
   ```
4. **`TRUST_PROXY=true` 확인** — Funnel을 거친 요청은 모두 Tailscale 프록시에서 들어오므로, 이 값이 꺼져 있으면 모든 사용자가 같은 IP로 보여 한도 · 차단이 함께 걸립니다.

Funnel을 켜면 그 게이트웨이의 모든 서버 slug의 MCP · 앱 엔드포인트가 인터넷에서 보입니다. 모두 API 키 · 앱 토큰이 있어야 쓸 수 있지만, 쓰지 않는 서버는 비활성화하고 키에는 만료일과 한도를 둡니다.

## 보안 메모

- 콘솔은 서버별로 기본 꺼짐입니다. 심사할 때만 켜고, 심사가 끝나면 끄세요.
- 콘솔 페이지는 인라인 스크립트가 없는 엄격한 CSP(`script-src 'self'`, `connect-src 'self'`)를 씁니다. 다른 사이트의 프레임 안에서는 열리지 않습니다(`frame-ancestors 'none'`, `X-Frame-Options: DENY`). 응답은 캐시하지 않습니다(`no-store`).
- MCP 엔드포인트는 원래 브라우저 Origin을 거부합니다. 예외는 콘솔을 켠 서버에 **게이트웨이 자신의 주소**에서 온 요청 하나뿐이고, 이때도 API 키가 있어야 합니다.
- 키 인증에 반복해서 실패한 IP는 1분 동안 차단합니다. 없는 서버 · 콘솔을 끈 서버 · 비활성 서버는 모두 같은 404를 돌려줍니다.
