# AGENTS.md — pi-remote-control 개발 가이드

글로벌 지침이나 루트 `AGENTS.md`보다 이 문서가 우선합니다(현재 세션의 사용자 직접 지시는 최우선). 확장(`extension/`)의 패키지 매니저는 `npm`을 사용합니다.

## 적용 범위

`pi-remote-control`은 Go 릴레이 서버와 TypeScript pi 확장으로 여러 pi 세션을 브라우저에서 원격 제어·승인하는 프로젝트입니다.

## 구조

- `server/` — Go `1.26.1+` 릴레이 서버 및 웹 UI 테스트(`server/webtest/`)
- `extension/` — Node `22.19+` pi 확장 (`src/core/`, `src/client/`, `src/launcher/`, `src/index.ts`)
- `scripts/` — Cross-language E2E 및 브라우저 smoke 스크립트
- `Taskfile.yml` — 전체 빌드·테스트·E2E 오케스트레이션

## 반드시 지킬 계약

1. **계층 분리**: `extension/src/core/`는 순수 TypeScript로 유지하며 `node:*`나 `@earendil-works/pi-coding-agent`를 직접 import하지 않습니다.
2. **런타임 의존성 제로**: `extension/`은 런타임 npm 의존성을 추가하지 않습니다(Node 내장 `WebSocket` 사용).
3. **보안 불변식**: 쿼리스트링 토큰 전달, 페어링 코드 원격 전송, 설정 파일 내 원문 비밀값 저장을 금지합니다.

## 검증 및 커밋

```bash
task check         # Go test/vet/build + web test + extension check + E2E + smoke
```

`extension/`만 수정해 단독 검증할 때:

```bash
cd extension && npm run check && npm run pack:check
```

- 커밋 전 변경 범위에 맞는 게이트(`task check` 또는 `extension`의 `npm run check`)를 통과해야 합니다.
- 커밋 메시지는 영어 Conventional Commits 접두사(`feat:`, `fix:`, `test:`, `docs:`, `chore:`) + 한국어 설명을 사용합니다(예: `feat(server): 세션 목록 필터 추가`).
- 자세한 수동 명령과 PR 기준은 `CONTRIBUTING.md`를 참고하세요.
