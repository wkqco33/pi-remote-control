# Changelog

## Unreleased

## 0.10.0 - 2026-12-07

- `remoteToolApproval: "both"`로 원격 도구 승인 요청에 웹이나 터미널에서 응답할 수 있습니다. 웹 승인 배너에서 Bash 명령도 확인할 수 있습니다.

## 0.9.0 - 2026-12-07

- 웹 대화의 도구 묶음을 펼치면 Bash 호출의 명령문을 확인할 수 있습니다. 명령문의 비밀값 패턴은 전송 전에 마스킹합니다.

## 0.8.1 - 2026-12-07

- 세션 목록이나 상태가 바뀌어도 웹 런처 목록, 시작 대화상자, 시작 결과가 유지됩니다. 웹과 런처는 실행 경로를 UTF-8 1,024바이트까지 허용합니다.
- 같은 세션의 에이전트가 새 연결로 교체되면 이전 연결의 이벤트를 무시해 웹 세션 상태와 재생 기록을 보호합니다.
- 좁은 화면과 중간 너비에서 웹 상단 컨트롤이 화면 안에 배치되도록 개선했습니다.
- `task launcher:real-e2e`로 Chrome에서 실제 `pi`의 기동, 세션 등록, 종료를 검증할 수 있습니다.

## 0.8.0 - 2026-12-05

- 웹에서 새 `pi` 세션을 시작하는 런처를 추가했습니다. 확장 패키지의 `pi-remote-launcher` 데몬이 릴레이의 `/ws/launcher`에 접속해 있다가 `session.spawn` 요청이 오면 허용 루트 아래 폴더에서 `pi --mode rpc`를 실행합니다. 웹 사이드바에 `New pi session` 버튼이 생기고, 경로는 런처가 `realpath` 기준으로 허용 루트 안인지 검사합니다. `autoPair`를 켠 런처가 띄운 세션은 페어링을 건너뜁니다(`PI_REMOTE_LAUNCHED=1`). 새 메시지 `launcher.hello`, `launchers.update`, `session.spawn`, `spawn.result`와 `client.welcome.launchers`, `pi_remote_launchers` 지표가 추가됩니다.
- 토큰 교체를 위한 이전 토큰 설정(`PI_REMOTE_PREVIOUS_SERVER_TOKENS`, `--previous-tokens`)을 추가했습니다. 이전 토큰은 에이전트, 클라이언트, `/api/sessions`, 브라우저 로그인에서 계속 허용되고, 이전 토큰으로 서명된 쿠키도 같은 클라이언트 ID로 유지됩니다.
- 클라이언트가 보낼 수 있는 명령을 허용 목록(`prompt.send`, `turn.abort`, `approval.response`, `approval.mode`, `pair.submit`, `commands.request`, `digest.request`)으로 제한합니다. 그 외 타입은 `unsupported_type` 오류로 거절합니다.
- 허용된 클라이언트 명령마다 감사 로그(`client command`)를 남깁니다. 프롬프트 본문, 첨부, 페어링 코드는 기록하지 않습니다.
- Prometheus 형식의 `GET /metrics`를 추가했습니다(Bearer 토큰 필요).

## 0.7.0 - 2026-12-05

- 신뢰 프록시 설정(`PI_REMOTE_TRUSTED_PROXIES`, `--trusted-proxies`)을 추가했습니다. 프록시 뒤에서도 `X-Forwarded-For`로 실제 클라이언트 IP별 인증 실패 제한을 적용하며, 기본값(비어 있음)에서는 기존처럼 무시합니다.
- WebSocket 업그레이드 전에 레이트 리미트를 검사해 429로 거절하고, 인증 전 연결 수를 전체 64개·IP당 8개로 제한합니다. `/healthz`에 `rejectedConnections` 메트릭이 추가됩니다.
- 세션 링 버퍼에 바이트 예산(`PI_REMOTE_RING_BUFFER_BYTES`, 기본 16 MiB)을 추가하고 원형 버퍼로 재구현했습니다.
- 종료 시 연결된 WebSocket에 close 1001을 보내 정리하고, 종료 중에는 `/readyz`가 503을 반환합니다.

## 0.6.0 - 2026-12-05

- 웹 UI에 색상 테마 선택을 추가했습니다(사이드바 하단 `Theme`). System(기본, OS 설정 따름)·Light·Dark·Slate·Ocean·Sepia·GitHub Dark·High contrast를 고를 수 있고 선택은 브라우저 `localStorage`에 저장됩니다. 모든 테마는 WCAG AA 명암비(High contrast는 본문 7:1)를 테스트로 확인합니다.

## 0.5.0 - 2026-12-05

- 웹 상단에 사고 수준(thinking) 드롭다운을 추가했습니다. `/thinking <level>` 경로를 그대로 사용하며, `agent.hello`와 `session.state`에 `thinkingLevel`이 추가되고 로컬에서 바뀌면 상태를 다시 보냅니다.
- 웹 상단에 컨텍스트 사용량 배지(`ctx 30%`)를 추가했습니다. `session.state`의 `contextUsage`를 쓰며 80% 이상이면 경고 색으로 표시합니다.
- 로컬 `/resume`, `/fork`로 세션이 교체되어도 웹이 따라갑니다. `agent.hello`에 `replaceReason`, `session.replaced`에 `reason`이 추가됩니다.
- 모델 드롭다운을 제공자(provider)별 그룹으로 나눕니다.
- 웹에서 새 세션을 시작할 수 있습니다. `/new` 명령과 상단 `New session` 버튼(두 번 눌러 확인)을 추가했고, 웹은 `session.replaced`로 교체된 세션을 따라가며 페어링은 새 세션으로 이어집니다. `agent.hello`에 `previousSessionId`가 추가됩니다.
- 웹 상단에 모델 드롭다운을 추가했습니다. 기존 `/model provider/id` 경로를 그대로 사용하며, `agent.hello`와 `session.state`에 `modelRef`(`provider/id`)를 더하고 로컬에서 모델이 바뀌면 상태를 다시 보냅니다.
- 에이전트가 다시 연결되면 웹이 명령·모델 카탈로그를 새로 받습니다.
- 릴레이가 세션 ID를 검증합니다(1~128자, 영숫자와 `._:-`). 형식이 잘못된 `previousSessionId`는 무시합니다.

## 0.4.1 - 2026-12-01

- 릴레이 서버 CLI를 `wcli` 기반으로 개편하고 `token`, `health`, `completion` 서브커맨드와 `--log-level` 옵션을 추가했습니다.
- IP 기반 인증 실패 레이트 리미터, 프로토콜 버전 검증, `slog` 감사/오류 로깅, `/healthz` 메트릭을 추가했습니다.
- `pi` 확장에 인메모리 진단 로거(`/remote logs`), 비동기 메시지·다이제스트 예외 처리, WS 종료 상세 사유 및 이미지 필터 안내를 추가했습니다.
- 웹 UI에서 세션에 묶이지 않은 전역 `error` 프레임도 표시되도록 개선했습니다.

## 0.4.0 - 2026-11-25

- 웹 대화창의 마크다운 렌더링을 개선했습니다. 표, 번호 목록, 중첩 목록, 작업 목록, 인용, 구분선, 링크, 취소선, 들여쓴 코드 블록을 지원합니다.
- 코드 블록의 구문 강조와 각주를 추가했습니다. `$$` 수식은 조판하지 않고 TeX 원문을 그대로 표시합니다.

## 0.3.0 - 2026-11-25

- 웹의 `/update`, `/reload`로 확장을 원격 갱신합니다. `remoteUpdate` 설정(`off`|`self`|`all`, 기본 `off`)이 필요하며, 실행 전에 확인을 받습니다.
- 웹 상단에 실행 중인 확장 버전을 표시합니다.
- 업데이트 후 브라우저나 CDN에 남은 이전 스크립트가 새 스크립트와 섞여 웹 UI가 멈출 수 있던 문제를 고쳤습니다.

## 0.2.1 - 2026-11-25

- **보안:** 저장소의 `.pi/remote-control.json`이 신뢰 확인 없이 릴레이 주소, 토큰 위치, 도구 정책을 바꿀 수 있던 문제를 고쳤습니다. 0.2.0 이하 사용자는 업데이트하세요.
- **호환성 변경:** 프로젝트 설정은 신뢰한 프로젝트에서 보안을 강화하는 값만 적용합니다. `serverUrl`, `tokenEnv`, `tokenFile`은 사용자 설정이나 환경변수로 옮기세요.

## 0.2.0 - 2026-11-25

- 웹에서 프롬프트 템플릿, 스킬, `/compact`, `/model`, `/thinking` 명령과 `/` 자동완성을 지원합니다. 확장 명령은 실행하지 않습니다.
- **호환성 변경:** 확장에 `pi` 1.6.0 이상과 Node.js 22.19.0 이상이 필요합니다.
- 다시 접속해도 도구 호출과 상태가 대화에 복원됩니다.
- 탭이 가려진 상태의 승인 요청을 탭 제목과 선택적 브라우저 알림으로 알립니다.
- 스트림 조각을 약 50ms 단위로 묶어 보내 재접속 복구 범위를 넓혔습니다.
- Web UI 스크립트 테스트(`task web:test`)를 추가했습니다.
- 웹 자동 승인 모드를 `pi` 확장으로 옮겨, 브라우저를 닫거나 최소화해도 작업이 계속됩니다. `/remote auto on|off`를 추가했습니다.
- 승인 처리 결과를 모든 탭에 알리고, 다시 접속한 브라우저에 대기 중인 승인 요청을 보냅니다. 거절·시간 초과·취소 사유를 구분합니다.
- 도구 호출 뒤의 답변이 도구 카드 위에 표시되거나 중간 답변이 지워지던 문제를 고쳤습니다. 연속된 도구 호출은 접어서 표시하고, `Jump to latest` 버튼을 추가했습니다.
- 수신이 밀린 웹 클라이언트는 이벤트를 버리는 대신 연결을 끊어 다시 받게 하고, 탭이나 네트워크가 돌아오면 바로 재접속합니다.
- 웹 로그인에 30일 서명 쿠키를 적용했습니다.
- 확장의 `requirePairing` 기본값을 `false`로 변경했습니다. 기존 설정에서 명시한 `true`는 계속 적용됩니다.
- 기본 릴레이 포트를 루프백으로 제한하고, 외부 웹 로그인에 HTTPS를 요구합니다.
- 세션별 대화와 초안, 첨부를 유지하고, 현재 클라이언트의 페어링 상태를 표시합니다.
- Bootstrap Grid를 내장하고 세션 검색, 모바일 사이드바, 라이트·다크 테마를 추가했습니다.

## 0.1.2 - 2026-11-23
- `pi` 확장 설정에 `tokenFile` 및 `PI_REMOTE_SERVER_TOKEN_FILE` 지원 추가 (환경변수 우선, 평문 및 `{"token": "..."}` JSON 지원, `0600` 권한 점검)

## 0.1.1 - 2026-11-23
- npm 스코프 패키지명(`@wkqco33/pi-remote-control`) 적용 및 CI/Trusted Publishing 배포 파이프라인 정비

## 0.1.0 - 2026-11-23
- Go 릴레이 서버 (`pi-remote-server`) 및 내장 웹 UI (`go:embed`) 초기 구현
- TypeScript `pi` 확장 (`pi-remote-control`) 초기 구현: 6자리 터미널 페어링, 실시간 토큰 스트리밍, 웹 도구 승인, 이미지 첨부, 작업 다이제스트, 재접속 시퀀스 리플레이
