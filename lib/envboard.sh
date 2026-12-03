#!/bin/bash
# 환경 상태판: 설정에 적은 명령·HTTP·Jenkins·포트 점검을 주기적으로 다시 그린다.
# macOS 기본 bash 3.2에서 돈다. 점검은 읽기 전용 명령만 쓰도록 설정하는 것을 전제로 한다.
# 설정은 herdr-statusboard가 환경 변수로 넘긴다.
#   envboard.sh          반복 갱신 (Ctrl-C로 종료)
#   envboard.sh --once   한 번만 출력
set -u

: "${TITLE:=상태판}"
: "${INTERVAL:=60}"          # 화면 갱신 주기(초)
: "${CHECK_TIMEOUT:=15}"     # 점검 하나의 최대 시간(초)
: "${COMMAND_CHECKS:=}"      # 섹션|이름|주기(초)|셸 명령   (종료 코드 0이면 정상, 마지막 출력 줄을 보여 준다)
: "${HTTP_TITLE:=서비스 헬스}"
: "${HTTP_CHECKS:=}"         # 그룹|이름|URL|기대 문자열    (200이고 본문에 문자열이 있으면 정상)
: "${JENKINS_TITLE:=배포 현황}"
: "${JENKINS_JOBS:=}"        # jk 컨텍스트|잡 이름            (jk CLI로 최근 실행 1건)
: "${JK_BIN:=jk}"
: "${PORTS:=}"               # 열려 있는지 볼 로컬 포트 (공백 구분)
: "${QUOTA_TITLE:=구독 한도}"
: "${QUOTA_PROVIDERS:=}"     # 비우면 숨김. "auto" 또는 "claude,codex,agy,kiro"
: "${QUOTA_INTERVAL:=1800}"  # 구독 한도 갱신 주기(초, 기본 1800 = 30분)
: "${QUOTA_TIMEOUT:=20}"     # 구독 한도 항목별 조회 최대 시간(초)

SCRIPT_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# 주기·시간 제한은 1 이상의 정수(초)여야 한다. 잘못된 값으로 쉬지 않고 점검을 반복하지 않도록 바로 끝낸다.
positive_int() {
  # 숫자로만 되어 있고 0이 아닌 숫자가 하나라도 있어야 한다 ("00"도 0이므로 거른다).
  case "$2" in ''|*[!0-9]*) ;; *[1-9]*) return 0 ;; esac
  echo "설정 오류: $1 값은 1 이상의 정수(초)여야 합니다: '$2'" >&2
  exit 2
}
positive_int INTERVAL "$INTERVAL"
positive_int CHECK_TIMEOUT "$CHECK_TIMEOUT"
positive_int QUOTA_INTERVAL "$QUOTA_INTERVAL"
positive_int QUOTA_TIMEOUT "$QUOTA_TIMEOUT"
export QUOTA_TITLE QUOTA_PROVIDERS QUOTA_INTERVAL QUOTA_TIMEOUT

# 한글 열 맞춤(pad)은 UTF-8 로캘에서 글자 수를 센다. 로캘이 없으면 UTF-8로 맞춘다.
case "${LC_ALL:-${LC_CTYPE:-${LANG:-}}}" in *UTF-8*|*utf8*|*UTF8*) ;; *) export LC_CTYPE=UTF-8 ;; esac

WORK="$(mktemp -d "${TMPDIR:-/tmp}/herdr-statusboard.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
trap 'exit 129' HUP; trap 'exit 143' TERM; trap 'exit 130' INT   # 창이 닫혀도 EXIT 정리가 돌게 한다

exec 3>&1   # 화면 출력용 원래 stdout. 다시 그리기 처리기가 frame 파일에 쓰지 않도록 따로 잡아 둔다.
if [ -t 3 ]; then
  G=$'\e[32m'; R=$'\e[31m'; Y=$'\e[33m'; D=$'\e[2m'; B=$'\e[1m'; N=$'\e[0m'
else
  G=; R=; Y=; D=; B=; N=
fi
# bash 3.2는 "$D·"처럼 변수 뒤에 붙은 멀티바이트 문자를 이름으로 읽는다. 항상 ${D}로 쓴다.
OK="${G}●${N}"; BAD="${R}●${N}"; WARN="${Y}●${N}"; DOT="${D}·${N}"
section() { printf '\n%s%s%s\n' "${B}" "$1" "${N}"; }

# 앞뒤 공백을 지워 변수 TRIMMED에 둔다 (서브셸 없이).
trim() { TRIMMED="${1#"${1%%[![:space:]]*}"}"; TRIMMED="${TRIMMED%"${TRIMMED##*[![:space:]]}"}"; }

# 화면 칸 수로 오른쪽을 채워 출력한다. 한글(3바이트)은 2칸, 그 밖의 문자는 1칸으로 센다.
pad() {
  local s="$1" chars bytes gap
  chars=${#s}
  local LC_ALL=C   # 이 함수 안에서만 바이트 단위로 센다
  bytes=${#s}
  gap=$(($2 - chars - (bytes - chars) / 2))
  [ "$gap" -gt 0 ] || gap=0
  printf '%s%*s' "$s" "$gap" ''
}

# 시간 제한을 걸고 명령을 실행한다 (macOS에는 timeout이 없어 perl을 쓴다).
# 명령을 새 프로세스 그룹에서 돌리고, 시간이 지나면 그 그룹 전체(자식 포함)를 끝낸 뒤 142로 끝난다.
# 상황판이 꺼져 HUP·TERM·INT를 받아도 그 그룹을 함께 끝낸다.
limited_with() {
  local limit="$1"; shift
  perl -e '
    my $t = shift; my $pid = fork; die "fork: $!" unless defined $pid;
    if (!$pid) { setpgrp(0, 0); exec @ARGV or exit 127 }
    $SIG{$_} = sub { kill "TERM", -$pid; exit 143 } for qw(HUP TERM INT);
    $SIG{ALRM} = sub { kill "TERM", -$pid; sleep 1; kill "KILL", -$pid; waitpid($pid, 0); exit 142 };
    alarm $t; waitpid($pid, 0);
    exit($? & 127 ? 128 + ($? & 127) : $? >> 8);
  ' "$limit" "$@"
}

limited() { limited_with "$CHECK_TIMEOUT" "$@"; }

# ── 설정 읽기: 빈 줄과 # 주석을 건너뛰고 필드를 배열에 담는다 (설정은 실행 중 바뀌지 않는다) ──
CMD_N=0; HTTP_N=0; JOB_N=0; QUOTA_AT=0
parse_config() {
  local a b c d
  while IFS='|' read -r a b c d; do
    trim "$a"; a="$TRIMMED"
    case "$a" in ''|\#*) continue ;; esac
    CMD_SEC[$CMD_N]="$a"
    trim "$b"; CMD_NAME[$CMD_N]="$TRIMMED"
    trim "$c"; CMD_EVERY[$CMD_N]="${TRIMMED:-$INTERVAL}"
    positive_int "COMMAND_CHECKS '$a|$b'의 주기" "${CMD_EVERY[$CMD_N]}"
    CMD_RUN[$CMD_N]="$d"; CMD_AT[$CMD_N]=0
    CMD_N=$((CMD_N + 1))
  done <<<"$COMMAND_CHECKS"
  while IFS='|' read -r a b c d; do
    trim "$a"; a="$TRIMMED"
    case "$a" in ''|\#*) continue ;; esac
    HTTP_GROUP[$HTTP_N]="$a"
    trim "$b"; HTTP_NAME[$HTTP_N]="$TRIMMED"
    trim "$c"; HTTP_URL[$HTTP_N]="$TRIMMED"
    trim "$d"; HTTP_WANT[$HTTP_N]="$TRIMMED"
    HTTP_N=$((HTTP_N + 1))
  done <<<"$HTTP_CHECKS"
  while IFS='|' read -r a b; do
    trim "$a"; a="$TRIMMED"
    case "$a" in ''|\#*) continue ;; esac
    JOB_CTX[$JOB_N]="$a"
    trim "$b"; JOB_NAME[$JOB_N]="$TRIMMED"
    JOB_N=$((JOB_N + 1))
  done <<<"$JENKINS_JOBS"
  trim "$QUOTA_PROVIDERS"; QUOTA_PROVIDERS="$TRIMMED"
}

# ── 점검 실행: 모든 점검을 동시에 띄우고 한 번만 기다린다 ──
run_command() {  # $WORK/cmd.<번호>에 "종료코드<TAB>시각<TAB>마지막 줄"
  local i="$1" out rc line
  out="$(limited /bin/bash -c "${CMD_RUN[$i]}" 2>&1)"; rc=$?
  line="$(printf '%s\n' "$out" | grep -v '^[[:space:]]*$' | tail -1 | cut -c1-70)"
  [ "$rc" -eq 142 ] && line="시간 초과 (${CHECK_TIMEOUT}초)"
  printf '%s\t%s\t%s\n' "$rc" "$(date '+%H:%M')" "$line" >"$WORK/cmd.$i.new"
  mv "$WORK/cmd.$i.new" "$WORK/cmd.$i"
}

run_http() {  # $WORK/http.<번호>에 "OK|코드" 또는 "FAIL|사유"
  local i="$1" body="$WORK/http.$1.body" code
  code="$(curl -s -o "$body" -m "$CHECK_TIMEOUT" -w '%{http_code}' "${HTTP_URL[$i]}" 2>/dev/null)" || code="000"
  if [ "$code" = "200" ] && { [ -z "${HTTP_WANT[$i]}" ] || grep -qF -- "${HTTP_WANT[$i]}" "$body" 2>/dev/null; }; then
    echo "OK|$code"
  elif [ "$code" = "000" ]; then echo "FAIL|연결 실패"
  elif [ "$code" = "200" ]; then echo "FAIL|본문 불일치"
  else echo "FAIL|$code"
  fi >"$WORK/http.$i"
  rm -f "$body"
}

run_quota() {  # $WORK/quota에 섹션 출력 저장 (QUOTA_INTERVAL마다만 실행)
  local color="never" rc msg outer_timeout=$((10#$QUOTA_TIMEOUT + 10))
  [ -t 3 ] && color="always"
  # 바깥 시간 제한에 여유를 두어, 한 공급자가 시간 초과되어도 다른 공급자 결과를 출력하고 끝날 수 있게 한다.
  limited_with "$outer_timeout" python3 "$SCRIPT_DIR/quotaboard.py" --section --color="$color" >"$WORK/quota.new" 2>"$WORK/quota.err"
  rc=$?
  if [ "$rc" -eq 0 ]; then
    mv "$WORK/quota.new" "$WORK/quota"
  else
    if [ "$rc" -eq 142 ]; then
      msg="시간 초과 (${outer_timeout}초)"
    else
      msg="$(grep -v '^[[:space:]]*$' "$WORK/quota.err" 2>/dev/null | tail -1 | cut -c1-70)"
      [ -n "$msg" ] || msg="종료 코드 $rc"
    fi
    {
      section "$QUOTA_TITLE"
      printf '  %s 조회 실패: %s\n' "$BAD" "$msg"
    } >"$WORK/quota.new"
    mv "$WORK/quota.new" "$WORK/quota"
  fi
  rm -f "$WORK/quota.err"
}

run_all() {
  local i now
  now="$(date +%s)"
  for ((i = 0; i < CMD_N; i++)); do  # 명령 점검은 각자의 주기가 지난 것만 다시 돈다
    if [ $((now - CMD_AT[i])) -ge $((10#${CMD_EVERY[$i]})) ]; then
      CMD_AT[$i]="$now"
      run_command "$i" &
    fi
  done
  for ((i = 0; i < HTTP_N; i++)); do run_http "$i" & done
  if [ "$JOB_N" -gt 0 ] && command -v "$JK_BIN" >/dev/null 2>&1; then
    for ((i = 0; i < JOB_N; i++)); do
      limited "$JK_BIN" -c "${JOB_CTX[$i]}" run ls "${JOB_NAME[$i]}" --limit 1 --json >"$WORK/job.$i" 2>&1 &
    done
  fi
  if [ -n "$PORTS" ]; then lsof -nP -iTCP -sTCP:LISTEN -Fn >"$WORK/ports" 2>/dev/null & fi
  if [ -n "$QUOTA_PROVIDERS" ] && [ $((now - QUOTA_AT)) -ge $((10#$QUOTA_INTERVAL)) ]; then
    QUOTA_AT="$now"
    run_quota &
  fi
  # WINCH 같은 신호가 오면 wait가 일찍 깨어난다. 모든 점검이 끝날 때까지 다시 기다린다.
  while [ -n "$(jobs -pr)" ]; do wait; done
}

# ── 그리기 ──
show_commands() {
  local i current="" rc at line
  for ((i = 0; i < CMD_N; i++)); do
    if [ "${CMD_SEC[$i]}" != "$current" ]; then current="${CMD_SEC[$i]}"; section "$current"; fi
    rc=""; at=""; line="확인 중"
    [ -f "$WORK/cmd.$i" ] && IFS=$'\t' read -r rc at line <"$WORK/cmd.$i"
    if [ "$rc" = "" ]; then printf '  %s ' "$DOT"
    elif [ "$rc" -eq 0 ]; then printf '  %s ' "$OK"; else printf '  %s ' "$BAD"; fi
    pad "${CMD_NAME[$i]}" 10
    printf ' %s' "$line"
    [ -n "$at" ] && [ "${CMD_EVERY[$i]}" -gt "$INTERVAL" ] && printf '  %s(%s 확인)%s' "${D}" "$at" "${N}"
    printf '\n'
  done
}

show_ports() {
  [ -n "$PORTS" ] || return 0
  local listening="" p open
  open="$(cat "$WORK/ports" 2>/dev/null)"$'\n'
  for p in $PORTS; do   # lsof -Fn 줄은 "n*:8080" 또는 "n127.0.0.1:8080" 모양이다
    case "$open" in *":$p"$'\n'*) listening="$listening ${G}$p${N}" ;; *) listening="$listening ${D}$p${N}" ;; esac
  done
  printf '\n  %s 포트 %s   %s(초록=열림)%s\n' "$DOT" "$listening" "${D}" "${N}"
}

show_http() {
  [ "$HTTP_N" -gt 0 ] || return 0
  section "$HTTP_TITLE"
  # 그룹마다 한 줄. 실패하면 이름 뒤에 사유를 붙인다.
  local i st why
  for ((i = 0; i < HTTP_N; i++)); do
    if [ "$i" -eq 0 ] || [ "${HTTP_GROUP[$i]}" != "${HTTP_GROUP[$((i - 1))]}" ]; then
      [ "$i" -gt 0 ] && printf '\n'
      printf '  '; pad "${HTTP_GROUP[$i]}" 8
    fi
    IFS='|' read -r st why <"$WORK/http.$i"
    if [ "$st" = OK ]; then printf '  %s %s' "$OK" "${HTTP_NAME[$i]}"
    else printf '  %s %s %s%s%s' "$BAD" "${HTTP_NAME[$i]}" "${R}" "$why" "${N}"; fi
  done
  printf '\n'
}

show_jenkins() {
  [ "$JOB_N" -gt 0 ] || return 0
  section "$JENKINS_TITLE ${D}(Jenkins 최근 실행 1건)${N}"
  if ! command -v "$JK_BIN" >/dev/null 2>&1; then printf '  %s jk 명령 없음 (%s)\n' "$BAD" "$JK_BIN"; return; fi
  local i row num status result start mark
  for ((i = 0; i < JOB_N; i++)); do
    # 시작 시각(ISO UTC)은 jq 안에서 이 컴퓨터 시간대로 바꾼다.
    # 실행 기록이 없으면 빈 줄이 되어 조회 실패로 보인다. 시각을 못 읽으면 원래 값을 그대로 보여 준다.
    row="$(jq -r '.items[0] // empty | "\(.number)|\(.status)|\(.result // "-")|\(.startTime as $t | try ($t | fromdateiso8601 | strflocaltime("%m-%d %H:%M")) catch ($t // "-"))"' "$WORK/job.$i" 2>/dev/null)" || row=""
    if [ -z "$row" ]; then
      printf '  %s ' "$BAD"; pad "${JOB_NAME[$i]}" 20
      printf ' 조회 실패: %s\n' "$(head -c 40 "$WORK/job.$i" | tr '\n' ' ')"
      continue
    fi
    IFS='|' read -r num status result start <<<"$row"
    if [ "$status" != completed ]; then mark="$WARN"; result="진행 중"
    elif [ "$result" = SUCCESS ]; then mark="$OK"
    else mark="$BAD"; fi
    printf '  %s ' "$mark"; pad "${JOB_NAME[$i]}" 20
    printf ' #%-4s %-7s %s\n' "$num" "$result" "$start"
  done
}

show_quota() {
  [ -n "$QUOTA_PROVIDERS" ] || return 0
  if [ -f "$WORK/quota" ]; then
    cat "$WORK/quota"
  else
    section "$QUOTA_TITLE"
    printf '  %s 확인 중\n' "$DOT"
  fi
}

draw() {
  # 새 화면을 frame.new에 다 모은 뒤 frame으로 바꾼다. 창 크기 신호가 중간에 와도 완성된 화면만 그린다.
  run_all
  {
    printf '%s%s%s  %s%s 갱신 · %s초마다%s\n' "${B}" "$TITLE" "${N}" "${D}" "$(date '+%Y-%m-%d %H:%M:%S')" "$INTERVAL" "${N}"
    show_commands
    show_ports
    show_http
    show_jenkins
    show_quota
  } >"$WORK/frame.new" 2>&1
  mv "$WORK/frame.new" "$WORK/frame"
  show
}

show() {
  [ -s "$WORK/frame" ] || return 0
  [ -t 3 ] && printf '\e[H\e[2J\e[3J' >&3
  cat "$WORK/frame" >&3
}

parse_config
if [ "${1:-}" = "--once" ]; then draw; exit 0; fi
trap show WINCH   # 창 크기가 바뀌면 다음 갱신을 기다리지 않고 마지막 화면을 다시 그린다.
while true; do
  draw
  sleep "$INTERVAL" &
  wait $!
  while kill -0 $! 2>/dev/null; do wait $!; done   # WINCH가 wait를 깨워도 sleep이 끝날 때까지 다시 기다린다
done
