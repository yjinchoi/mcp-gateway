# 작업 인계 (2026-12-04)

새 개발 환경(맥)에서 이 저장소 작업을 이어 가기 위한 메모입니다. 공개 저장소이므로 서버 주소 · 토큰 · 개인 환경 정보는 적지 않습니다. 그런 값은 운영자의 로컬 메모(Claude 메모리 등)나 관리 UI에서 확인합니다.

## 현재 상태

| 항목 | 상태 |
|---|---|
| main | `e1a3ddf` 시험 콘솔(#2) 위에 이 문서 커밋. origin/main 과 같음 |
| 이슈 #1 (앱 미연결 즉시 `-32010` · 캐시 initialize · list_changed) | 완료, 닫힘. 태그 `v0.4.0` |
| 이슈 #2 (App Review용 시험 콘솔 `/console/<slug>`) | 완료, 닫힘. 버전 태그는 아직 없음 |
| 테스트 | vitest 52/52 통과 (`test/console.test.ts` 9개 포함) |
| CI 이미지 | main 푸시마다 `yjinchoi/mcp-gateway:latest`(Docker Hub)와 `ghcr.io/yjinchoi/mcp-gateway:latest` 발행. 현재 `latest` = `sha-e1a3ddf` |
| 운영 게이트웨이 (운영자 NAS, Container Manager) | **재배포 전.** 컨테이너가 아직 `sha-225fbac`(이슈 #1 이전) 이미지로 실행 중 |
| 원격 브랜치 | `feature/test-console`, `fix/offline-connection` 은 main에 모두 들어감(삭제해도 됨) |

## 다음에 할 일

1. **운영 게이트웨이 재배포** (사용자 승인 받음, 진행 중 중단)
   - Synology Container Manager(DSM 7.4) > 이미지 `yjinchoi/mcp-gateway:latest` 를 새로 받습니다.
   - 컨테이너 `mcp-gateway` 를 정지 → 새 이미지로 재생성(설정 유지) → 시작합니다.
   - DB 마이그레이션 3·4는 시작할 때 자동으로 적용됩니다.
   - 데이터는 호스트 폴더를 `/data` 에 마운트하고 있으므로 재생성해도 유지됩니다.
   - 환경 변수 `PUBLIC_URL` 은 이미 외부 https 주소로 맞춰져 있습니다. 시험 콘솔의 Origin 검사와 파일 중계가 이 값에 의존하므로 바꾸지 않습니다.
   - 확인: `/healthz` 200, `/console-assets/console.js` 200(새 버전 표시), 관리 UI 서버 설정에 「시험 콘솔」 토글이 보이는지.
   - DSM 로그인은 운영자가 직접 합니다(에이전트는 비밀번호를 다루지 않음).
2. **App Review 시험 서버 준비** — [`docs/APP_REVIEW.md`](APP_REVIEW.md) 절차대로 합니다(flex-trip-plan 이슈 #98, 사람 작업).
   - 심사관이 접속할 공개 https 주소가 필요합니다. 운영 NAS는 사설망(Tailscale) 전용이라 Funnel · VPS · Cloudflare Tunnel 등이 필요합니다.
3. **선택**
   - 버전 태그 `v0.5.0`(package.json · 확장 manifest 버전 올림)을 붙이면 `:0.5.0` 이미지와 `.mcpb` GitHub 릴리스가 생깁니다.
   - 쓰지 않는 원격 브랜치를 정리합니다.
4. **앱 저장소(flex-trip-plan) 쪽** — 심사 메모 초안 §3을 시험 콘솔 기준으로 고칩니다.
   - 버튼 이름 · 순서를 콘솔에 맞춥니다.
   - 시험 여행을 지우려면 Undo를 두 번 눌러야 한다는 점을 적습니다(첫 번째는 여행, 두 번째는 장소).

## 새 맥에서 개발 환경

```bash
git clone https://github.com/yjinchoi/mcp-gateway.git && cd mcp-gateway
# Node 22 이상 필요(CI는 24). nvm 사용 시:
nvm install 24 && nvm use 24
npm ci && npm --prefix web ci
npm run typecheck && npm test            # 52개 통과해야 함
npm run build && npm run build:web
docs/pdf/build.sh                         # PROTOCOL.md 를 고쳤을 때(pandoc + Chrome)
```

- 기본 `node` 가 16 같은 옛 버전이면 `tsc` · `vitest` 가 이상한 오류로 실패합니다. 먼저 `node -v` 를 확인하세요.
- 시험 콘솔을 손으로 볼 때:
  - `test/helpers.ts` 의 `startGateway` + `FakeApp`(`extraTools` 로 FlexTrip 비슷한 도구를 붙임)으로 로컬 게이트웨이를 띄웁니다.
  - `http://127.0.0.1:<port>/console/<slug>` 를 엽니다.
  - 구성 예는 `test/console.test.ts` 의 `flexTrip()` 에 있습니다.
- 이미지 빌드는 CI가 합니다(`.github/workflows/ci.yml`). Docker Hub 발행은 저장소 시크릿 `DOCKERHUB_USERNAME` · `DOCKERHUB_TOKEN` 으로 합니다(설정되어 있음).

## 코드 위치 (이번 작업분)

| 파일 | 역할 |
|---|---|
| `src/console/routes.ts` | `/console/:slug`(페이지, 켠 서버만), `/console-assets/*`, `/console/:slug/status`(키 인증) |
| `console/` | 정적 페이지: `index.html`, `console.css`, `console.js`(DOM), `mcp-client.js`(MCP 클라이언트 · 버튼 동작, Node에서도 import 가능) |
| `src/gateway/mcpHttp.ts` | `createAgentAuth`(키 범위 · 실패 차단 · 속도 제한 공용), `isTestConsoleOrigin`(같은 출처 + 콘솔 켬일 때만 Origin 허용), 콘솔 세션 라벨 `Test console` |
| `src/db.ts` · `src/store.ts` | 마이그레이션 4 `servers.test_console` |
| `web/src/pages/ServerDetail.tsx` | 설정 토글 · 콘솔 URL 표시 |
| `Dockerfile` | 런타임 이미지에 `console/` 복사 |

## 작업 규칙 (이 저장소)

- 커밋 메시지는 한국어 conventional commit(`feat:` · `fix:` …)으로 쓰고, 이슈를 끝내면 `Fixes #n` 을 붙입니다.
- push · 배포는 사용자 승인 뒤에만 합니다.
- 외부 PR은 받지 않습니다(`CONTRIBUTING.md`, 자동 닫힘 워크플로).
