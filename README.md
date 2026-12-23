# pi-remote-control

Go 릴레이 서버(내장 웹 UI 포함)와 TypeScript `pi` 확장을 통해 여러 `pi` 코딩 에이전트 세션을 웹/모바일 브라우저에서 원격 제어할 수 있는 프로젝트입니다.

## 아키텍처

```text
[로컬/원격 머신들]                    [Go 릴레이 서버]                  [브라우저 / 모바일]
pi 세션 A (+ 확장) ──(아웃바운드 WSS)──▶ Hub / RingBuffer               ◀──(WSS + REST)── 내장 Web UI
pi 세션 B (+ 확장) ──(아웃바운드 WSS)──▶ (첫 프레임 인증, 리플레이)                        (세션 목록, 스트리밍,
                                                                                         웹 도구 승인, 다이제스트)
```

- **`server/`**: 내장 웹 UI를 포함한 Go 단일 바이너리. UI는 Bootstrap Grid와 프로젝트 CSS를 함께 사용합니다.
- **`extension/`**: 런타임 npm 의존성 제로의 TypeScript `pi` 확장 (`pi` 1.6.0 이상, Node 22.19 이상 내장 `WebSocket`, `WsClient` + `RemoteBridge` + `/remote` 명령).

## 빠른 시작

### 1. 릴레이 서버 실행

```bash
export PI_REMOTE_SERVER_TOKEN="$(openssl rand -hex 32)"
cd server
go run ./cmd/pi-remote-server
```

기본 수신 주소는 `127.0.0.1:8787`입니다. 루프백 개발 환경에서 토큰 없이 테스트할 때만 `--dev-no-auth` 플래그를 사용하세요.

서버 옵션(환경변수 / 플래그, 플래그가 우선):

| 환경변수 | 플래그 | 기본값 | 설명 |
| --- | --- | --- | --- |
| `PI_REMOTE_TRUSTED_PROXIES` | `--trusted-proxies` | 없음 | 신뢰할 리버스 프록시 CIDR/IP(쉼표 구분). 프록시에서 온 요청에 한해 `X-Forwarded-For`로 실제 클라이언트 IP를 구해 인증 실패 제한에 사용합니다. 비어 있으면 `X-Forwarded-For`를 무시합니다. 프록시 뒤에서 설정하지 않으면 모든 접속이 프록시 IP 하나로 묶여, 인증 실패 제한과 IP당 인증 대기 연결 상한(8개)을 함께 씁니다. |
| `PI_REMOTE_RING_BUFFER_SIZE` | `--ring-buffer-size` | `512` | 세션당 이벤트 링 버퍼 개수 |
| `PI_REMOTE_RING_BUFFER_BYTES` | `--ring-buffer-bytes` | `16777216` | 세션당 링 버퍼 바이트 예산(1024 이상). 초과하면 오래된 이벤트부터 버립니다. |
| `PI_REMOTE_PREVIOUS_SERVER_TOKENS` | `--previous-tokens` | 없음 | 토큰 교체 중 계속 허용할 이전 토큰(쉼표 구분). 주 토큰이 있어야 하며 주 토큰과 같거나 중복되면 시작하지 않습니다. 쿠키는 로그인에 쓴 토큰으로 서명하므로, 이전 토큰을 제거하면 그 토큰으로 받은 쿠키도 함께 무효가 됩니다. |

`GET /metrics`는 Prometheus 텍스트 형식(0.0.4)으로 세션/클라이언트 수, 인증 실패, 속도 제한, 드롭 프레임, 거절된 연결, 에이전트 교체, 명령 종류별 수를 제공합니다. `/api/sessions`와 같은 Bearer 토큰이 필요하며 같은 인증 실패 제한을 받습니다.

#### 웹에서 새 pi 세션 시작

각 머신에서 `pi-remote-launcher`(확장 패키지에 포함)를 실행해 두면, 웹 사이드바의 **New pi session** 버튼으로 그 머신의 허용 폴더에서 새 `pi`를 띄울 수 있습니다. 허용 루트와 `autoPair` 같은 설정, 보안 참고는 [확장 README의 런처 절](extension/README.md#런처-pi-remote-launcher)을 보세요. 프로토콜은 [docs/protocol.md](docs/protocol.md)에 있습니다.

#### 토큰 교체 절차

1. 새 토큰을 만들고 서버에 `PI_REMOTE_SERVER_TOKEN=<새 토큰>`, `PI_REMOTE_PREVIOUS_SERVER_TOKENS=<기존 토큰>`으로 재시작합니다. 기존 확장과 브라우저 쿠키는 그대로 동작합니다.
2. 확장(에이전트)에 새 토큰을 배포하고 각 `pi` 세션을 다시 연결합니다. 웹은 새 토큰으로 다시 로그인하면 새 토큰으로 서명된 쿠키를 받습니다(그 전까지는 기존 쿠키와 클라이언트 ID가 유지됩니다). 이전 토큰으로 로그인한 브라우저는 3단계 이후 다시 로그인해야 합니다.
3. 모든 에이전트가 옮겨 갔으면 `PI_REMOTE_PREVIOUS_SERVER_TOKENS`를 제거하고 다시 시작해 이전 토큰을 폐기합니다.

#### Docker Compose로 실행

```bash
docker compose up -d --build
```

### 2. `pi` 확장 설치 및 연결

```bash
export PI_REMOTE_SERVER_URL="ws://127.0.0.1:8787/ws/agent"
pi install ./extension
```

다른 머신에서 확장을 실행할 때는 서버와 동일한 토큰을 안전한 방법으로 전달하고 `PI_REMOTE_SERVER_URL`에 공개 `wss://` 주소를 지정하세요. npm / GitHub 저장소에서도 설치할 수 있습니다.

```bash
pi install npm:@wkqco33/pi-remote-control
# 또는
pi install git:github.com/wkqco33/pi-remote-control
```

설정 파일에는 비밀값 대신 환경변수 이름(`tokenEnv`)만 지정합니다. 설정은 `~/.pi/agent/remote-control.json`에 작성합니다.

프로젝트 설정(`<project>/.pi/remote-control.json`)은 `pi`가 신뢰한 프로젝트에서만 읽으며, **보안을 강화하는 값만** 적용합니다.

| 프로젝트 설정에서 가능한 값 | 조건 |
| --- | --- |
| `requirePairing` | `true`로 켜기 |
| `remoteToolPolicy` | 같거나 더 엄격한 값 (`unrestricted` < `read-only` < `no-tools`) |
| `remoteToolApproval` | 같거나 더 엄격한 값 (`off` < `both` < `web` < `local`). `both`를 켜려면 사용자 설정에서 지정 |
| `remoteUiPrompt` | 같거나 더 엄격한 값 (`web` < `both` < `off`). 프로젝트에서 `web`만 켜는 것은 불가 |
| `approvalTimeoutMs`, `uiPromptTimeoutMs`, `pairingTtlMs` | 같거나 더 짧은 값 |

`serverUrl`, `tokenEnv`, `tokenFile` 등 나머지 값은 프로젝트 설정에서 무시하고 경고합니다. `PI_REMOTE_CONFIG`를 지정하면 그 파일만 읽으며 모든 값을 적용합니다.

```json
{
  "serverUrl": "wss://remote.example.com/ws/agent",
  "tokenEnv": "PI_REMOTE_SERVER_TOKEN",
  "requirePairing": false,
  "remoteToolPolicy": "unrestricted",
  "remoteToolApproval": "web"
}
```

| 설정 키 | 기본값 | 설명 |
| --- | --- | --- |
| `serverUrl` | `ws://127.0.0.1:8787/ws/agent` | 릴레이 서버 Agent WebSocket URL (`PI_REMOTE_SERVER_URL`로 덮어쓰기 가능) |
| `tokenEnv` | `PI_REMOTE_SERVER_TOKEN` | 서버 인증 토큰을 읽을 환경변수 이름 |
| `tokenFile` | 없음 | 환경변수가 없을 때 읽을 토큰 파일 경로 (평문 또는 `{"token":"..."}` JSON, `0600` 권장, `PI_REMOTE_SERVER_TOKEN_FILE`로 덮어쓰기 가능) |
| `requirePairing` | `false` | `true`이면 웹 클라이언트별 6자리 터미널 페어링 필요 |
| `remoteToolPolicy` | `unrestricted` | 원격 턴 도구 제한 (`unrestricted` \| `read-only` \| `no-tools`) |
| `remoteToolApproval` | `off` | 원격 턴 비읽기전용 도구 승인. `local`은 터미널, `web`은 웹, `both`는 웹과 터미널에서 응답 |
| `approvalTimeoutMs` | `60000` | `web`, `both` 도구 승인 대기 제한 시간 (ms) |
| `remoteUiPrompt` | `both` | 확장 대화상자(`ctx.ui.confirm/select/input/editor`)를 웹으로 전달 (`off` \| `web` \| `both`). `both`는 로컬 터미널에서도 같이 표시하고 먼저 응답한 쪽을 사용 |
| `uiPromptTimeoutMs` | `300000` | 웹으로 전달한 대화상자 대기 제한 시간 (ms). 만료되면 안전한 기본값(거부/취소)으로 진행 |
| `remoteUpdate` | `off` | 웹의 `/update`, `/reload` 허용 (`off` \| `self` \| `all`). 프로젝트 설정에서는 지정 불가 |

### 3. 웹에서 세션 작업하기

브라우저에서 `http://127.0.0.1:8787`에 접속해 서버 토큰을 입력합니다. 브라우저는 30일 동안 로그인을 기억하며, `Connection → Sign out`에서 로그아웃할 수 있습니다.

기본 설정에서는 릴레이에 토큰으로 인증한 모든 클라이언트가 세션을 제어할 수 있습니다. 터미널 코드도 요구하려면 `~/.pi/agent/remote-control.json`(신뢰한 프로젝트는 `<project>/.pi/remote-control.json`도 가능)에 `"requirePairing": true`를 지정하고 `pi` 세션을 다시 시작한 뒤, 로컬 터미널에 표시된 코드를 웹에 입력하세요. 기존 설정에서 `true`를 지정했다면 페어링이 계속 적용됩니다. 로그인은 브라우저 프로필에서 공유되며, 페어링은 현재 로그인 쿠키와 탭, 실행 중인 `pi` 세션 단위로 유지됩니다. 페어링을 사용하는 배포는 릴레이와 `pi` 확장을 함께 업데이트하세요.

사용자 설정에 `"remoteToolApproval": "both"`를 지정하면 원격 턴의 도구 승인 요청이 웹과 `pi` 터미널에 함께 표시됩니다. 먼저 선택한 승인이나 거절이 적용되고 양쪽 요청이 닫힙니다. 웹 런처로 시작한 세션에서는 웹에서 응답할 수 있습니다.

`remoteToolApproval`이 `web` 또는 `both`일 때 `Auto-approve`를 켜면, 브라우저를 닫아도 `pi` 확장이 `remoteToolPolicy`가 허용하는 원격 도구를 자동 승인합니다. 모드는 `/remote auto off`, `/remote disconnect`, `pi` 세션 종료로 해제됩니다.

확장이 `ctx.ui.confirm/select/input/editor`로 사용자 확인을 요청하면(예: 파괴적 명령 가드) 그 대화상자도 웹 배너로 표시됩니다. 기본값 `remoteUiPrompt: "both"`에서는 로컬 `pi` 터미널에도 함께 표시되고 먼저 응답한 쪽이 적용됩니다. 웹 런처로 시작한 `--mode rpc` 세션은 터미널 대화상자가 없으므로 웹에서만 응답합니다. `Auto-approve`는 이 대화상자를 자동 승인하지 않으며, 응답이 없으면 `uiPromptTimeoutMs` 후 거부/취소로 진행합니다.

승인이 필요한데 탭이 가려져 있으면 탭 제목에 대기 건수를 표시합니다. 승인 배너의 `Enable alerts`를 누르면 브라우저 알림도 받습니다. 알림은 HTTPS나 `localhost`에서 동작하며, 해당 탭에서 열어 본 세션에만 적용됩니다.

### 슬래시 명령

입력창에 `/`를 입력하면 사용할 수 있는 명령이 표시됩니다. 방향키로 고르고 `Tab`이나 `Enter`로 완성하며, `Esc`로 닫습니다.

| 명령 | 설명 |
| --- | --- |
| 프롬프트 템플릿, `/skill:<이름>` | `pi`에서 확장해 프롬프트로 실행합니다. 원격 도구 정책과 승인이 적용됩니다. |
| `/compact [지시]` | 세션 컨텍스트를 압축합니다. 작업 중에는 실행하지 않습니다. |
| `/model [provider/id]` | 현재 모델과 사용 가능한 모델을 보거나 모델을 바꿉니다. 웹 상단의 모델 드롭다운(제공자별 그룹)도 같은 명령을 보냅니다. |
| `/thinking [단계]` | 사고 수준을 보거나 바꿉니다. 웹 상단의 thinking 드롭다운도 같은 명령을 보내며, 모델이 지원하지 않는 단계는 pi가 조정합니다. |
| `/new` | 새 세션을 시작합니다(`pi`의 `/new`와 같음). 작업 중에는 실행하지 않습니다. 웹 상단의 `New session` 버튼은 한 번 더 눌러 확인한 뒤 같은 명령을 보냅니다. |

`/new`는 물론 터미널에서 실행한 `/resume`, `/fork` 후에도 웹은 새 세션으로 자동 전환하고, 이미 페어링한 브라우저는 다시 페어링하지 않아도 됩니다. 자동 승인은 새 세션에서 꺼진 상태로 시작합니다. 상단의 `ctx 30%` 배지는 컨텍스트 창 사용량이며(마우스를 올리면 토큰 수), 80% 이상이면 경고 색으로 바뀝니다.

#### 원격 업데이트 (`/update`, `/reload`)

사용자 설정에 `"remoteUpdate": "all"` 또는 `"self"`를 지정하면 사용할 수 있습니다. 기본값은 `off`입니다.

| 명령 | `all` | `self` |
| --- | --- | --- |
| `/update` | 전체 확장 갱신 (`pi update --extensions`) | 이 확장만 갱신 |
| `/update self` | 이 확장만 갱신 | 이 확장만 갱신 |
| `/reload` | 확장, 스킬, 프롬프트 다시 불러오기 | 동일 |

1. `/update`를 보내면 실행할 명령을 보여 줍니다. 같은 브라우저에서 60초 안에 `/update confirm`(`/update self`였다면 `/update self confirm`)을 보내야 실행합니다.
2. 완료 후 `/reload`를 보냅니다. 잠시 연결이 끊겼다가 다시 접속하며, 자동 승인과 페어링은 해제됩니다. 상단의 `ext <버전>`으로 실행 중인 확장 버전을 확인할 수 있습니다.

- 작업 중이거나 `remoteToolPolicy`가 `read-only`, `no-tools`이면 실행하지 않습니다. 셸은 사용하지 않고 정해진 인자만 전달합니다.
- 프로젝트에 선언된 패키지는 갱신하지 않습니다(`--no-approve`). 버전을 고정한 npm 패키지도 갱신되지 않습니다. `self`는 `npm:@wkqco33/pi-remote-control`로 설치한 경우에 동작합니다.
- `pi` 본체와 릴레이 서버는 갱신하지 않습니다.
- **주의:** 갱신된 확장은 `pi` 사용자 권한으로 실행됩니다. `all`은 설치한 모든 서드파티 확장의 새 버전을 받으므로, 릴레이 토큰을 관리할 수 있는 환경에서만 켜세요. 새 버전을 불러오지 못하면 원격 접속이 끊겨 PC에서 직접 복구해야 할 수 있습니다.

확장이 등록한 명령은 원격 도구 정책을 적용할 수 없어 웹에서 실행하지 않습니다. `/tree` 같은 그 밖의 `pi` 명령도 지원하지 않습니다. `/`로 시작하는 문장을 그대로 보내려면 `//`로 입력하세요. 웹에 다시 접속하면 템플릿과 스킬은 확장된 내용으로 대화에 표시됩니다.

 전환할 수 있습니다. 같은 페이지에서 열어 본 세션은 대화 수신을 계속하고, 작성 중인 메시지와 첨부는 세션별로 유지됩니다. 바쁜 세션에는 `Follow up`이나 `Steer`로 메시지를 보낼 수 있습니다.

## 보안 모델

- **외부 접속:** 리버스 프록시에서 HTTPS/WSS를 제공하고, 브라우저가 보낸 공개 `Host`를 업스트림에 전달하세요. 원본 릴레이 포트는 루프백이나 프록시 전용 네트워크에서만 접근할 수 있게 구성하세요.
- **릴레이 인증:** 웹은 서명된 HttpOnly 쿠키로 접속하고, 에이전트와 기타 클라이언트는 첫 프레임으로 릴레이 토큰을 전달합니다. `requirePairing: true`인 세션은 터미널 페어링도 요구합니다.
- **프롬프트 인젝션 방어:** 원격 턴에 `remoteToolPolicy` 및 `remoteToolApproval` 적용.
- **시크릿 보호:** 송신 스트림·히스토리·다이제스트에 `redactSecrets` 적용, 쿼리스트링 토큰 금지. 자세한 내용은 [SECURITY.md](SECURITY.md)를 참고하세요.

## 검증 및 문서

- 전체 검증: `task check`
- Linux 또는 macOS에서 `task launcher:real-e2e`를 실행하면 실제 `pi`의 웹 기동, 세션 등록, 런처 종료 시 자식 프로세스 정리를 검증합니다. Chrome 또는 Chromium과 확장의 개발 의존성이 필요합니다. 임시 설정과 로컬 릴레이를 사용하므로 모델 인증 정보가 필요하지 않습니다. 확장 개발 의존성의 `pi`를 기본으로 사용하며, 다른 설치본은 `PI_SMOKE_PI_COMMAND=/path/to/pi`로 지정할 수 있습니다.
- 와이어 프로토콜 명세: [docs/protocol.md](docs/protocol.md)
- 기여 안내: [CONTRIBUTING.md](CONTRIBUTING.md)
- 변경 이력: [CHANGELOG.md](CHANGELOG.md)
