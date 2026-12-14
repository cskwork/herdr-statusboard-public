#!/bin/bash
# 로그인할 때 꺼진 상황판 칸을 다시 켠다 (macOS launchd).
# 재부팅하면 Herdr는 칸의 프로그램을 다시 실행하지 않고 빈 셸로 되살린다.
# 이 예약이 로그인 때 'herdr-statusboard restore --wait'를 한 번 실행한다.
#   scripts/login-restore.sh                설치 (바로 한 번 실행된다)
#   scripts/login-restore.sh --uninstall    제거
#   HSB_RESTORE_WAIT=600                    Herdr 앱이 뜰 때까지 기다리는 최대 초
set -euo pipefail

LABEL="dev.herdr-statusboard.restore"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$HOME/Library/Logs/herdr-statusboard-restore.log"
WAIT="${HSB_RESTORE_WAIT:-600}"
DOMAIN="gui/$(id -u)"

die() { printf '[login-restore] 오류: %s\n' "$*" >&2; exit 1; }

[ "$(uname)" = Darwin ] || die "macOS에서만 쓸 수 있습니다."

if [ "${1:-}" = "--uninstall" ]; then
  launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
  rm -f "$PLIST"
  echo "지웠습니다: $PLIST"
  exit 0
fi
[ $# -eq 0 ] || die "알 수 없는 옵션: $1"
# herdr-statusboard restore는 --wait를 0~86400초만 받는다.
case "$WAIT" in '' | *[!0-9]*) die "HSB_RESTORE_WAIT는 초 단위 숫자여야 합니다: $WAIT" ;; esac
[ "${#WAIT}" -le 6 ] || die "HSB_RESTORE_WAIT는 86400초(하루) 이하여야 합니다: $WAIT"
WAIT=$((10#$WAIT))
[ "$WAIT" -le 86400 ] || die "HSB_RESTORE_WAIT는 86400초(하루) 이하여야 합니다: $WAIT"

LINK="$(command -v herdr-statusboard)" || die "herdr-statusboard가 PATH에 없습니다. 먼저 ./install.sh를 실행하세요."
# launchd 작업은 ~/Documents 같은 보호 폴더를 읽지 못할 수 있어(TCC) 링크 대신 실제 파일 경로를 적는다.
BIN="$(realpath "$LINK" 2>/dev/null || python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' "$LINK")" ||
  die "실제 경로를 찾지 못했습니다: $LINK"
case "$BIN" in
  "$HOME/Documents/"* | "$HOME/Desktop/"* | "$HOME/Downloads/"*)
    echo "주의: 실행 파일이 macOS 보호 폴더에 있어 로그인 때 실행되지 않을 수 있습니다: $BIN" ;;
esac

# launchd의 기본 PATH에는 ~/.local/bin이 없다. herdr-app과 hc가 있는 폴더를 앞에 둔다.
SEARCH="/usr/bin:/bin:/usr/sbin:/sbin"
# HERDR_APP·HERDR_CORE가 경로 없는 명령 이름이면 그 폴더도 둔다.
# 설정 파일에 적은 값도 본다(herdr-statusboard는 설정 파일을 source해서 읽는다).
CONF="${HERDR_STATUSBOARD_CONFIG:-${XDG_CONFIG_HOME:-$HOME/.config}/herdr-statusboard/config}"
tools="hc herdr-app"
for name in HERDR_APP HERDR_CORE; do
  value="${!name:-}"
  if [ -z "$value" ] && [ -f "$CONF" ]; then
    value="$(set +eu; . "$CONF" >/dev/null 2>&1; printf '%s' "${!name:-}")" || value=""
  fi
  case "$value" in '' | */*) ;; *) tools="$tools $value" ;; esac
done
for tool in $tools; do
  if dir="$(dirname "$(command -v "$tool" 2>/dev/null)" 2>/dev/null)" && [ "$dir" != . ]; then
    case ":$SEARCH:" in *":$dir:"*) ;; *) SEARCH="$dir:$SEARCH" ;; esac
  fi
done

xml() { sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' <<<"$1"; }
ENV_CONFIG=""
if [ -n "${HERDR_STATUSBOARD_CONFIG:-}" ]; then
  # launchd starts the job in /, so a relative path would point elsewhere.
  CONFIG="$(cd "$(dirname "$HERDR_STATUSBOARD_CONFIG")" 2>/dev/null && pwd -P)/$(basename "$HERDR_STATUSBOARD_CONFIG")"
  [ -f "$CONFIG" ] || die "설정 파일이 없습니다: $HERDR_STATUSBOARD_CONFIG"
  case "$CONFIG" in
    "$HOME/Documents/"* | "$HOME/Desktop/"* | "$HOME/Downloads/"*)
      echo "주의: 설정 파일이 macOS 보호 폴더에 있어 로그인 때 읽지 못할 수 있습니다: $CONFIG" ;;
  esac
  ENV_CONFIG="<key>HERDR_STATUSBOARD_CONFIG</key><string>$(xml "$CONFIG")</string>"
fi

# launchd does not see the shell's variables. Carry the ones herdr-statusboard reads.
for name in XDG_CONFIG_HOME HERDR_APP_HOME HERDR_APP HERDR_CORE; do
  value="${!name:-}"
  [ -n "$value" ] || continue
  # A bare command name (no /) is looked up in PATH; only relative paths need the folder.
  case "$value" in /* | '') ;; */*) value="$(pwd -P)/$value" ;; esac
  ENV_CONFIG="$ENV_CONFIG<key>$name</key><string>$(xml "$value")</string>"
done

mkdir -p "$(dirname "$PLIST")" "$(dirname "$LOG")"
cat >"$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key><string>$LABEL</string>
	<key>ProgramArguments</key>
	<array><string>$(xml "$BIN")</string><string>restore</string><string>--wait</string><string>$WAIT</string></array>
	<key>EnvironmentVariables</key>
	<dict>
		<key>HOME</key><string>$(xml "$HOME")</string>
		<key>PATH</key><string>$(xml "$SEARCH")</string>
		$ENV_CONFIG
	</dict>
	<key>RunAtLoad</key><true/>
	<key>StandardOutPath</key><string>$(xml "$LOG")</string>
	<key>StandardErrorPath</key><string>$(xml "$LOG")</string>
</dict>
</plist>
EOF
plutil -lint "$PLIST" >/dev/null || die "plist 형식이 잘못되었습니다: $PLIST"

launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
# bootout returns before launchd has fully removed the job; bootstrap may fail until then.
for attempt in 1 2 3 4 5 6 7 8 9 10; do
  if [ "$attempt" -lt 10 ]; then
    launchctl bootstrap "$DOMAIN" "$PLIST" 2>/dev/null && break
    sleep 1
  else
    launchctl bootstrap "$DOMAIN" "$PLIST" || die "launchd에 등록하지 못했습니다: launchctl bootstrap $DOMAIN $PLIST"
  fi
done
echo "설치했습니다: $PLIST"
echo "로그인할 때마다 '$BIN restore --wait $WAIT'를 실행합니다. 기록: $LOG"
