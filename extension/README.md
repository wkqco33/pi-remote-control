# @wkqco33/pi-remote-control (pi extension)

`pi` 코딩 에이전트 세션을 Go 릴레이 서버(`pi-remote-server`)와 연결해 웹/모바일 브라우저에서 원격 제어할 수 있도록 해주는 `pi` 확장 패키지입니다.

```bash
pi install npm:@wkqco33/pi-remote-control
```

- 런타임 npm 의존성 제로 (Node 22.19+ 내장 `WebSocket` 사용)
- `pi` 1.6.0 이상 필요
- 기본 릴레이 토큰 인증 및 선택 가능한 로컬 터미널 6자리 페어링(`requirePairing: true`)
- 실시간 `text` / `thinking` 델타 스트리밍 및 `steer` / `followUp` / `abort`
- 원격 턴 도구 정책(`unrestricted` / `read-only` / `no-tools`) 및 웹/로컬 도구 승인
- 시크릿 리댁션, 이미지 첨부, 작업 다이제스트(`/remote digest`)

자세한 서버 설정과 아키텍처는 [루트 README](../README.md)를 참고하세요.

## 런처 (`pi-remote-launcher`)

웹 UI의 "New pi session" 버튼으로 이 머신에서 새 `pi` 세션을 시작하게 해주는 데몬입니다. 릴레이의 `/ws/launcher`에 접속해 있다가 `session.spawn` 요청이 오면 `pi --mode rpc`를 실행합니다. 패키지 설치 후 `pi-remote-launcher` 명령이 생깁니다 (`--help`, `--version` 지원).

설정 파일 `~/.pi/agent/remote-launcher.json` (`PI_REMOTE_LAUNCHER_CONFIG`로 경로 변경):

```json
{
  "serverUrl": "ws://127.0.0.1:8787/ws/launcher",
  "tokenEnv": "PI_REMOTE_SERVER_TOKEN",
  "tokenFile": "~/.pi/agent/remote-token",
  "launcherId": "dev-box",
  "roots": ["~/work", "/srv/projects"],
  "piCommand": "pi",
  "autoPair": false,
  "maxSessions": 8,
  "reconnectBaseMs": 1000,
  "reconnectMaxMs": 30000
}
```

- `roots`만 필수입니다(비어 있으면 거부). 절대 경로(`~` 허용)여야 하며, 요청한 폴더는 `realpath` 기준으로 이 루트 안에 있어야 합니다. 그 외 필드는 위 값이 기본값입니다(`launcherId` 기본값은 호스트명, `tokenFile`은 선택).
- 토큰은 설정 파일에 직접 쓰지 않습니다(`token`/`serverToken` 키는 경고 후 무시). `tokenEnv` 환경변수를 먼저, 없으면 `tokenFile`을 읽습니다.
- 실행 명령은 항상 `piCommand --mode rpc`이고 셸을 쓰지 않으며 요청에서 인자/환경변수를 받지 않습니다. 동시 세션은 `maxSessions`개까지, 동시에 진행되는 시작 요청은 1개입니다.
- 자식 stderr는 `~/.pi/agent/remote-launcher/logs/` (디렉터리 0700, 파일 0600)에 기록됩니다. 런처 로그는 stderr로 나가며 토큰/환경변수는 기록하지 않습니다.
- `autoPair: true`이면 자식에 `PI_REMOTE_LAUNCHED=1`을 설정하고, 확장은 이 값이 `1`일 때 `requirePairing`을 `false`로 취급해 페어링을 건너뜁니다. 기본값은 `false`(옵트인)입니다.
- SIGINT/SIGTERM 시 자식에게 SIGTERM을 보내고 3초 후 SIGKILL합니다. 같은 `launcherId`의 다른 런처가 접속해 교체되면 종료 코드 1로 끝납니다.
- `piCommand`는 `pi` 같은 명령 이름이거나 절대 경로여야 합니다. 자식이 웹에서 고른 폴더에서 시작하므로 상대 경로(`./pi`)는 거부합니다.

**보안 참고**

- 이 기능은 릴레이 토큰을 가진 사람에게 허용 루트 아래에서 `pi`를 실행할 권한을 줍니다. `roots`를 필요한 프로젝트 폴더로 좁게 잡으세요(`/`는 경고만 하고 허용됩니다).
- 자식은 터미널이 없는 `--mode rpc`라 페어링 코드나 `remoteToolApproval: "local"` 승인 창을 터미널에서 볼 수 없습니다. `autoPair: false`인데 `requirePairing: true`이면 페어링할 수 없는 세션이 생깁니다. `autoPair: true`이면 프로젝트 설정이 페어링을 다시 켜도 `PI_REMOTE_LAUNCHED=1`이 우선합니다.
- `--mode rpc` 세션의 확장 대화상자(`ctx.ui.confirm/select/input/editor`)는 터미널 대신 웹 배너로 전달됩니다(`remoteUiPrompt` 기본값 `both`). 응답이 없으면 `uiPromptTimeoutMs` 후 안전한 기본값으로 진행합니다.
- `PI_REMOTE_LAUNCHED=1`은 자식이 띄우는 하위 프로세스(예: 에이전트가 실행한 `pi`)에도 상속됩니다.
- `launcherId`는 기본값이 호스트명이라 컨테이너처럼 호스트명이 겹치는 머신이 있으면 서로 쫓아냅니다(나중에 접속한 쪽이 이깁니다). 머신마다 고유한 `launcherId`를 지정하세요. 릴레이 토큰이 있으면 누구나 같은 ID로 접속해 런처를 교체할 수 있습니다.
- 런처를 종료하면 직접 자식에게만 신호를 보냅니다. 자식이 시작한 하위 프로세스는 남을 수 있습니다.
- 자식 stderr 로그는 자동으로 지우지 않습니다.

```bash
export PI_REMOTE_SERVER_TOKEN=...   # 릴레이 토큰
pi-remote-launcher
```

저장소에서 직접 쓰려면 `npm run build`로 `dist/`를 만든 뒤 `node bin/pi-remote-launcher.mjs`를 실행합니다.
