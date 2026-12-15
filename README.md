# herdr-statusboard

[Herdr](https://github.com/herdrdev/herdr) 앱에 상황판 전용 공간(space)을 만듭니다. 위쪽에는 계속 갱신되는 상태판이, 아래쪽에는 작업 중인 에이전트들을 한눈에 보고 바로 이동·제어하는 에이전트 관제 표가 들어갑니다.

[상황판과 Snippets 데모](https://cskwork.github.io/herdr-statusboard-public/) · [최신 릴리스](https://github.com/cskwork/herdr-statusboard-public/releases/latest)

```
┌ 공장 상황판 (메인, 15초마다) ─┬ 환경 상태판 (60초마다) ─┬ 구독 한도 (30분마다) ─┐
│ 공장 상태·경보                │ 명령 점검 (VPN, DB …)   │ Claude Code · Codex   │
│ 내 차례 / 에이전트 작업 중 /   │ HTTP 헬스 · Jenkins     │ AGY · Kiro            │
│ 답 대기 / 최근 실행 / 예약 문제│ 포트                    │ 계정별 사용률         │
├───────────────────────────────┴─────────────────────────┴───────────────────────┤
│ 에이전트 관제 표 (실시간 동작 · 클릭 즉시 이동 · 즉석 제어)                      │
└──────────────────────────────────────────────────────────────────────────────────┘
```

공장 피드(`FACTORY_FEED`)를 설정하지 않으면 환경 상태판이 메인 창이 되고, 그 오른쪽에 구독 한도 칸만 둡니다. 구독 한도는 `QUOTA_PANE="inline"`으로 환경 상태판 안에 합칠 수 있습니다.

## 필요한 것

- macOS의 Herdr 앱. `/Applications/Herdr.app`에 없거나 `herdr-app`이 PATH에 없으면 설정에 `HERDR_APP`을 지정합니다. Windows는 [Windows](#windows) 절을 보세요.
- 소스에서 설치하려면 Python 3.9 이상, Rust 1.88 이상과 Cargo, macOS Command Line Tools가 필요합니다. 설정과 사용자 점검 명령은 macOS 기본 bash 3.2에서 실행합니다. 포트를 확인하려면 `lsof`가 필요합니다.
- 선택: Jenkins 잡을 보려면 `jk` CLI가 필요하고, 예약을 보려면 `herdr-sched`가 필요합니다. 개인 구독 한도는 모두 **읽기 전용**으로 조회합니다. Claude Code는 `claude-swap` 로컬 캐시(`~/.claude-swap-backup/cache/usage.json`) 또는 `~/.claude/.credentials.json`(macOS 키체인 포함)의 읽기 전용 usage GET을 사용하고, Codex는 `$CODEX_HOME`의 계정·인증 파일로 읽기 전용 usage GET을 호출하거나 `$CODEX_HOME/sessions`의 최근 한도 기록을 읽습니다. AGY는 공식 `agy` CLI의 `/usage` 패널을 PTY로 열어 한도만 읽고 바로 닫습니다(대화 파일·설정 변경 없음). Kiro는 `kiro-cli` SQLite DB에서 저장된 토큰·프로필을 읽기 전용으로 읽어 AWS Q `getUsageLimits` GET을 호출합니다. 모든 공급자에서 현재 활성화된 계정은 `*`와 `[활성]` 배지로 표시하며, 토큰 갱신이나 계정 전환은 수행하지 않습니다.

## 설치

```sh
git clone https://github.com/cskwork/herdr-statusboard-public.git
cd herdr-statusboard-public
./install.sh                       # 상황판과 Snippets를 함께 설치
herdr-statusboard init
$EDITOR ~/.config/herdr-statusboard/config
herdr-statusboard up
```

처음 설치하기 전에 Herdr 앱을 한 번 열어 기본 레이아웃을 준비하세요. 설치 후 탭 표시줄에서 **Snippets**를 열고 **+ Add**로 자주 쓰는 문구를 저장할 수 있습니다. **Paste**는 현재 터미널에 문구를 입력하고, **Send**는 Enter까지 입력합니다.

업데이트하려면 이 저장소에서 `git pull --ff-only && ./install.sh`를 실행하세요. 단독 설치본에서 예약 분석을 사용했다면 기존 패널의 **Auto**를 끄고 업데이트한 뒤 다시 켜세요. 분석 모델과 저장 방식은 [Snippets 사용법](snippets/README.md)에 나와 있습니다.

`up`은 공간이 이미 있으면 새로 만들지 않고, 그 공간을 보여 주기만 합니다. Herdr 앱이 연결된 다른 컴퓨터의 공간(목록에서 `<컴퓨터>/` 접두어가 붙은 공간)도 보여 줘도, `up`·`restore`·`replace-bottom`은 이 컴퓨터의 공간만 찾고 건드립니다. 새 공간도 이 컴퓨터에 만듭니다. 지울 때는 `./install.sh --uninstall`을 실행합니다. 이때 설정 파일은 지우지 않습니다.

릴리스 첨부 파일(macOS 실행 파일 tar.gz, Windows zip, `SHA256SUMS`)은 macOS에서 `scripts/release-assets.sh [출력 폴더]`로 만듭니다(기본 `/tmp/sb-release-assets`). Windows용은 `cargo-xwin`으로 교차 빌드합니다(`rustup target add x86_64-pc-windows-msvc`, `cargo install --locked cargo-xwin`, `lld-link` 필요).

`src/`에 CLI와 세 상태판의 Rust 코드가 있습니다. 설치 링크는 `target/release/herdr-statusboard`를 가리킵니다. 실행 파일에 `examples/`의 설정 예시와 `mods/statusboard-agents/`의 Herdr 패널을 포함합니다. `scripts/parity.sh`는 기존 구현과 새 실행 파일을 격리된 설정에서 비교합니다.

## 명령

| 명령 | 하는 일 |
|------|---------|
| `herdr-statusboard up` | Herdr에 상황판 공간을 만든다 |
| `herdr-statusboard restore [--wait 초]` | 꺼진 상황판 칸을 다시 켠다. 다른 탭을 보고 있었으면 그 화면으로 돌아간다 |
| `herdr-statusboard replace-bottom [--no-focus]` | 이미 열려 있는 상황판의 하단 셸 칸을 에이전트 관제 표로 교체한다 |
| `herdr-statusboard env [--once]` | 환경 상태판 (`QUOTA_PANE="inline"`이면 구독 한도 섹션 포함) |
| `herdr-statusboard factory [--once]` | 공장 상황판 |
| `herdr-statusboard quota [--once\|--json]` | 개인 구독 한도만 단독으로 표시한다 (기본 30분 주기) |
| `herdr-statusboard init [EXAMPLE]` | 예시 설정을 복사한다 (기본: macOS `minimal`, Windows `windows`). 이미 있으면 덮어쓰지 않는다 |
| `herdr-statusboard version` | 버전 |

설정 파일 위치는 `HERDR_STATUSBOARD_CONFIG`로 바꿀 수 있습니다. 기본값은 `~/.config/herdr-statusboard/config`입니다. 명령 앞에 `--config <경로>`를 붙여도 됩니다(`herdr-statusboard --config D:\sb.conf env --once`). Windows에서 Herdr 칸에 띄우는 상황판은 이 방식으로 설정 파일을 넘겨받습니다.

재부팅 뒤 Herdr가 빈 셸로 복원한 상황판 칸은 `restore`로 다시 켤 수 있습니다. macOS에서 `scripts/login-restore.sh`를 실행하면 로그인할 때마다 `restore --wait 600`을 실행하는 LaunchAgent를 등록하며, 제거는 `scripts/login-restore.sh --uninstall`입니다.

## Windows

Windows의 Herdr 앱(`%LOCALAPPDATA%\Programs\herdr-app\herdr-app.exe`)과 Herdr Core(`hc`)에서도 씁니다. [최신 릴리스](https://github.com/cskwork/herdr-statusboard-public/releases/latest)의 `herdr-statusboard-v<버전>-windows-x64.zip`을 풀고 그 폴더의 PowerShell에서 실행합니다.

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1      # %USERPROFILE%\.local\bin\herdr-statusboard.exe + Herdr 패널
herdr-statusboard init                                      # Windows 예시(examples\windows.conf)를 복사
notepad $env:USERPROFILE\.config\herdr-statusboard\config
herdr-statusboard up
```

업데이트는 새 zip을 풀고 `install.ps1`을 다시 실행합니다. 상황판이 켜져 있어도 됩니다(새 실행 파일은 다음에 켤 때부터 씁니다). 지울 때는 `install.ps1 -Uninstall`입니다. 예전 Python 상황판을 실행하던 `%USERPROFILE%\.local\bin\herdr-statusboard.cmd`는 설치할 때 `herdr-statusboard.cmd.bak`으로 옮깁니다. Windows에서 소스로 빌드하려면 Rust(MSVC 도구 모음)로 `cargo build --release --locked` 후 `install.ps1`을 실행합니다.

Windows에서 다른 점:

- **설정 파일:** bash 없이 읽으므로 변수 대입(`NAME=값`, `export NAME=값`, `'…'`·`"…"`, `$NAME`·`${NAME}`·`${NAME:-기본값}`, 맨 앞 `~`)과 `NAME=$(cat <<'EOF'` … `EOF` `)` 묶음만 씁니다. `if`·함수·다른 명령은 줄 번호와 함께 오류로 알려 줍니다. `$HOME`은 `%USERPROFILE%`입니다.
- **명령 점검:** `COMMAND_CHECKS`의 명령은 Windows PowerShell(`powershell -NoProfile -Command`)로 실행합니다. 실패로 표시하려면 `exit 1`처럼 끝냅니다. 시간 초과 때는 점검이 띄운 프로그램까지 함께 끝냅니다.
- **포트:** `PORTS`는 `netstat -ano`로 확인합니다. `LOCAL_SERVICES`는 지원하지 않는다고 표시합니다.
- **구독 한도:** Claude Code·Codex는 같은 방식으로 읽습니다. AGY는 PTY가 필요해 읽지 못한다고 표시합니다.
- **재부팅 뒤 다시 켜기:** `restore`는 쓸 수 있지만 `scripts/login-restore.sh`(로그인 예약)는 macOS 전용입니다. Snippets 설치기(bash)도 Windows에서는 설치하지 않습니다.
- **창 크기:** Windows에는 크기 변경 신호가 없어, 칸 크기를 바꾸면 다음 갱신 때 다시 그립니다.

## 설정

설정 파일은 bash 문법입니다(Windows는 위의 제한이 있습니다). 점검 항목은 한 줄에 하나씩 `|`로 나눠 적습니다. 전체 예시는 [`examples/minimal.conf`](examples/minimal.conf)와 Windows용 [`examples/windows.conf`](examples/windows.conf)에 있습니다.

| 변수 | 형식 | 판정 |
|------|------|------|
| `COMMAND_CHECKS` | `섹션\|이름\|주기(초)\|셸 명령` | 종료 코드 0이면 초록입니다. 출력의 마지막 줄을 보여 줍니다 |
| `HTTP_CHECKS` | `그룹\|이름\|URL\|기대 문자열` | HTTP 200이고 본문에 문자열이 있으면 초록입니다. 문자열을 비우면 200만 봅니다 |
| `JENKINS_JOBS` | `jk 컨텍스트\|잡 이름` | 최근 실행이 SUCCESS면 초록, 진행 중이면 노랑입니다 |
| `PORTS` | `"3000 8080"` | 열린 포트를 초록으로 표시합니다 |
| `LOCAL_SERVICES` | `auto` 또는 빈 값 | `auto`면 **로컬 서비스** 섹션에 지금 켜져 있는 내 서비스(TCP 대기 포트)를 포트마다 한 줄로 보여 줍니다. HTTP에 응답하면 `http://localhost:<포트>` 주소를 청록으로, 응답하지 않으면 포트만 흐리게 표시합니다. 주소 뒤에는 서비스 이름을 씁니다. 이름은 페이지 `<title>`, 없으면 jar 이름(버전 제외)·git 저장소·`python -m` 모듈·프로젝트 폴더·작업 폴더·스크립트·실행 파일 순서로 정합니다. 그 뒤에 작업 폴더를 흐리게 덧붙이고, 칸이 남으면 실행 파일 이름도 앞에 씁니다. 비우면 숨깁니다 |
| `LOCAL_SERVICES_IGNORE` | 공백으로 구분한 항목 | 로컬 서비스에서 뺄 실행 파일입니다. `/`나 `~/`로 시작하면 실행 파일 경로 앞부분, 그 밖에는 실행 파일 이름이고 끝의 `*`는 앞부분 일치입니다. 기본값은 `/System/ /Applications/ /usr/libexec/ /usr/sbin/ /sbin/ /Library/Apple/ /Library/Application /Library/PrivilegedHelperTools/ ~/Applications/ ~/Library/Application claude codex agy opencode* agent-browser* cloudflared`(앱·OS 데몬·에이전트 CLI·터널)입니다. `/Library/Java`의 JDK처럼 개발 도구가 있는 경로는 빼지 않습니다. 항목에는 공백을 쓸 수 없습니다. 값을 지정하면 기본값 전체를 바꾸므로 필요한 기본 항목도 함께 적고, 빈 값(`""`)이면 아무것도 빼지 않습니다 |
| `QUOTA_PROVIDERS` | `"auto"` 또는 `"claude,codex,agy,kiro"` | 비우면 숨깁니다. `auto`는 설치된 Claude Code·Codex·AGY·Kiro를 자동 감지해 5시간·주간·월간 한도(%)를 표시합니다. 사용률 70% 이상 노랑, 90% 이상 빨강입니다 |
| `QUOTA_INTERVAL` | 정수(초, 기본 `1800`) | 구독 한도 갱신 주기입니다. 환경 상태판이 60초마다 화면을 다시 그려도 구독 조회는 이 주기(기본 30분)마다만 실행됩니다 |
| `QUOTA_ACCOUNTS` | `ok` \| `active` \| `all` | 기본 `ok`는 활성 계정과 정상 계정을 모두 보여 주고 오류 계정은 개수만 요약합니다 |
| `QUOTA_METRIC` | `used` \| `remaining` | 기본 `used`는 사용률(%)을, `remaining`은 남은 한도(%)를 표시합니다 |
| `QUOTA_SHOW_UNSUPPORTED` | `0` 또는 `1` (기본 `0`) | `1`이면 설치됐지만 로그인 정보나 CLI가 없어 자동 한도 조회가 안 되는 도구도 안내 줄을 함께 표시합니다 |
| `FACTORY_FEED` | JSON 파일 경로 | sdlc 보드 피드 v1. 설정하면 공장 창이 메인이 됩니다 |
| `FACTORY_HEALTH_TITLE` | 문자열 (기본 `감시`) | 피드 `health[]` 중 한 줄로 보여 줄 섹션입니다 |
| `SCHED_CMD` | herdr-sched 경로 | herdr-sched의 `ls --json` 출력 형식을 읽습니다. 실패하거나 멈춘 예약만 보여 줍니다 |
| `BOTTOM_PANE` | `agents` \| `shell` \| `none` | 기본 `agents`는 하단 칸에 실시간 에이전트 관제 표(`statusboard-agents`)를 띄웁니다. `shell`은 기존 빈 셸, `none`은 하단 분할 없음 |
| `QUOTA_PANE` | `side` \| `inline` | 기본 `side`는 구독 한도를 위쪽 줄 맨 오른쪽 별도 칸에 띄우고 환경 상태판에서는 뺍니다. `inline`은 예전처럼 환경 상태판 안 섹션으로 보여 줍니다. `QUOTA_PROVIDERS`가 비어 있으면 둘 다 숨깁니다 |

`COMMAND_CHECKS`의 명령은 `bash -c`(Windows는 PowerShell)로 실행되고, 설정 파일의 변수를 그대로 쓸 수 있습니다(설정은 모두 환경 변수로 넘어갑니다). `#`으로 시작하는 줄과 빈 줄은 건너뜁니다. 점검 하나는 `CHECK_TIMEOUT`초(기본 15초)가 지나면 자식 프로세스까지 함께 종료되고, "시간 초과"로 표시됩니다.

`INTERVAL`, `TOP_PX`, `MAIN_PX`, `ENV_PX`(구독 한도 칸이 옆에 있을 때 가운데 환경 칸을 넓히는 픽셀, 기본 `0`), `FACTORY_INTERVAL`, `FACTORY_STALE_MIN`처럼 주기와 창 크기를 정하는 값도 설정에서 바꿀 수 있습니다. 창 크기는 픽셀 단위라서 모니터마다 맞춰야 할 수 있습니다. 구분선을 직접 끌어서 조정해도 됩니다.

## 안전

- **읽기 전용 및 명시적 제어:** 상단 상태판(`factory`, `env`, `quota`)은 읽기 전용입니다. 하단 에이전트 관제 표(`statusboard-agents`)도 평소에는 에이전트 화면(`hc read`)을 읽기만 하며, 사용자가 직접 행이나 제어 버튼을 눌렀을 때만 이동(`pane.focus`)·겹쳐 보기(`terminal.peek`)·메시지 전송(`hc send`)·2단계 확인 후 중단(`hc interrupt`)을 실행합니다.
- **비밀값:** 비밀번호와 토큰은 설정 파일에 적지 않습니다. 각 도구가 쓰는 자격증명 파일이나 키체인을 그대로 쓰게 하세요.
- **포트:** sudo 없이 `lsof`를 쓰므로 다른 사용자(예: root)가 연 포트는 닫힌 것으로 보입니다.
- **로컬 서비스:** `lsof`·`ps`로 대기 포트, 실행 파일, 작업 폴더, 명령줄을 읽습니다. 명령줄은 인자에 비밀값이 있을 수 있어 화면에 그대로 쓰지 않습니다. 주소와 제목 확인은 새로 보인 포트에 `GET /` 요청(1.5초 제한, 본문은 앞 64KB만 읽음)을 보냅니다. 서비스 이름으로는 명령줄에서 스크립트 파일 이름, `-jar` 뒤의 jar 이름, `-m` 모듈 이름만 씁니다. 옵션, 옵션 값, `이름=값` 인자는 쓰지 않습니다. 모든 주소에서 듣는 포트(`*`)는 IPv4·IPv6 루프백에 한 번씩, 최대 두 번 보냅니다. 응답이 없거나 5xx로 응답한 포트는 5분마다 다시 확인합니다. 제목과 폴더 이름의 제어 문자는 지우고 화면에 씁니다. 폴더로 이름을 정하는 일은 프로세스마다 한 번, 최대 2초만 합니다.
