#!/usr/bin/env python3
"""공장 상황판: sdlc 보드 피드(v1)와 herdr-sched 예약을 주기적으로 다시 그린다.

읽기 전용이다. 공장 상태나 예약을 바꾸지 않는다. Python 3.9 이상, 표준 라이브러리만 쓴다.
  factoryboard.py          반복 갱신 (Ctrl-C로 종료)
  factoryboard.py --once   한 번만 출력
"""
import json
import os
import shlex
import signal
import subprocess
import sys
import time
import unicodedata
from datetime import datetime, timezone, timedelta
from pathlib import Path

FEED = Path(os.path.expanduser(os.environ.get("FACTORY_FEED", "~/.sdlc/todo-feed.json")))
TITLE = os.environ.get("FACTORY_TITLE", "공장")
SCHED = os.environ.get("SCHED_CMD", "")  # herdr-sched 경로. 비우면 예약 줄을 숨긴다
HEALTH_TITLE = os.environ.get("FACTORY_HEALTH_TITLE", "감시")  # 피드 health[] 중 한 줄로 보여 줄 섹션


def setting_int(name, default, minimum):
    """정수 설정을 읽는다. 잘못된 값이면 쉬지 않고 다시 그리지 않도록 바로 끝낸다."""
    raw = os.environ.get(name) or default
    try:
        value = int(raw)
    except ValueError:
        value = minimum - 1
    if value < minimum:
        sys.exit(f"설정 오류: {name} 값은 {minimum} 이상의 정수여야 합니다: {raw!r}")
    return value


INTERVAL = setting_int("FACTORY_INTERVAL", "15", 1)
STALE_MIN = setting_int("FACTORY_STALE_MIN", "40", 1)  # 피드가 이보다 오래되면 경고
RUNS = setting_int("FACTORY_RUNS", "5", 0)
LOCAL = datetime.now().astimezone().tzinfo  # 이 컴퓨터 시간대
LAST = ""  # 마지막으로 그린 화면 (창 크기가 바뀌면 다시 그린다)

TTY = sys.stdout.isatty()
def c(code, text):
    return f"\033[{code}m{text}\033[0m" if TTY else text
G = lambda t: c("32", t)
R = lambda t: c("31", t)
Y = lambda t: c("33", t)
DIM = lambda t: c("2", t)
BOLD = lambda t: c("1", t)

# 피드의 상태·수준·결과 값 → 점 색. 모든 칸이 이 표 하나를 쓴다.
COLORS = {
    "ok": G, "running": G, "succeeded": G,
    "idle": DIM, "held": Y, "warn": Y,
    "off": R, "bad": R, "error": R, "fail": R, "failed": R,
}


def mark(value, default=None):
    color = COLORS.get(value)
    if color:
        return color("●")
    return default if default is not None else DIM("·")

TURNS = [  # 피드의 turn 값 → 묶음 제목
    ("you", "내 차례", Y),
    ("blocked", "막힘", R),
    ("agent", "에이전트 작업 중", G),
    ("others", "기획·QA 답 대기", DIM),
]


def width(s):
    return sum(2 if unicodedata.east_asian_width(ch) in "WF" else 1 for ch in s)


def pad(s, n):
    s = "" if s is None else str(s)
    while width(s) > n:
        s = s[:-1]
    return s + " " * (n - width(s))


def parse(ts):
    if not ts:
        return None
    try:
        return datetime.fromisoformat(ts.replace("Z", "+00:00")).astimezone(LOCAL)
    except ValueError:
        return None


def hm(ts, fmt="%m-%d %H:%M"):
    t = parse(ts)
    return t.strftime(fmt) if t else "-"


def ago(ts, now):
    t = parse(ts)
    if not t:
        return "-"
    m = int((now - t).total_seconds() // 60)
    if m < 60:
        return f"{m}분 전"
    if m < 60 * 24:
        return f"{m // 60}시간 전"
    return f"{m // 1440}일 전"


def factory(now):
    out = []
    try:
        feed = json.loads(FEED.read_text())
    except (OSError, ValueError) as e:
        return [R(f"● 공장 피드를 읽지 못함: {FEED} ({e})")]

    st = feed.get("status") or {}
    state = st.get("state")
    lanes = st.get("lanes") or {}
    gen = parse(feed.get("generatedAt"))
    stale = gen is None or (now - gen) > timedelta(minutes=STALE_MIN)
    gen_text = f"피드 {hm(feed.get('generatedAt'), '%H:%M')}"
    out.append(
        f"{mark(state, Y('●'))} {BOLD(st.get('text') or state or '알 수 없음')}"
        f"  레인 {lanes.get('busy', '?')}/{lanes.get('total', '?')}"
        f"  ·  다음 tick {hm(st.get('nextRunAt'), '%H:%M')}"
        f"  ·  {R(gen_text + ' (오래됨)') if stale else DIM(gen_text)}"
    )

    alerts = feed.get("alerts") or []
    for a in alerts:
        color = R if a.get("level") in ("bad", "error") else Y
        out.append(f"  {color('!')} {a.get('text')} {DIM('· ' + ago(a.get('since'), now))}")

    items = feed.get("items") or {}
    for turn, title, color in TURNS:
        rows = sorted(
            ((k, v) for k, v in items.items() if v.get("turn") == turn),
            key=lambda kv: kv[1].get("updatedAt") or "",
            reverse=True,
        )
        if not rows:
            continue
        out.append("")
        out.append(BOLD(color(f"{title} {len(rows)}")))
        for key, v in rows:
            detail = v.get("waitingText") or ""
            if v.get("nextStep"):
                detail = f"{detail} → {v['nextStep']}" if detail else f"→ {v['nextStep']}"
            out.append(
                f"  {pad(key, 9)} {pad(v.get('chip'), 6)} {pad(v.get('service'), 17)}"
                f" {pad(detail, 24)} {DIM(ago(v.get('updatedAt'), now))}"
            )
    other = [k for k, v in items.items() if v.get("turn") not in {t for t, _, _ in TURNS}]
    if other:
        out.append(DIM(f"  기타 {len(other)}: {', '.join(other)}"))

    health = feed.get("health") or []
    watch = next((h for h in health if h.get("title") == HEALTH_TITLE), None)
    if watch:
        parts = []
        for r in watch.get("rows") or []:
            lv = r.get("level")
            parts.append(f"{mark(lv, Y('●') if lv else None)} {r.get('label')} {DIM(r.get('value') or '')}")
        out.append("")
        out.append(BOLD(f"{HEALTH_TITLE}  ") + "   ".join(parts))

    runs = (feed.get("runs") or [])[-RUNS:] if RUNS > 0 else []
    if runs:
        out.append("")
        out.append(BOLD(f"최근 실행 {len(runs)}건"))
        for r in reversed(runs):
            oc = r.get("outcome")
            cost = f"${r['costUsd']:.2f}" if isinstance(r.get("costUsd"), (int, float)) else ""
            out.append(
                f"  {mark(oc)} {pad(hm(r.get('startedAt')), 11)} {pad(r.get('key') or '-', 10)}"
                f" {pad(r.get('label'), 13)} {pad(oc, 8)} {DIM(cost)}"
            )
    return out


def schedules():
    """사이드바 '예약'이 이미 전체 목록을 보여 주므로, 여기서는 문제 있는 예약과 실패 사유만 보인다."""
    try:
        p = subprocess.run([os.path.expanduser(a) for a in shlex.split(SCHED)] + ["ls", "--json"], capture_output=True, text=True, timeout=20)
        jobs = json.loads(p.stdout)
    except (OSError, ValueError, subprocess.TimeoutExpired) as e:
        return [R(f"● 예약 목록을 읽지 못함 ({e})")]
    problems, bad = [], 0
    for j in jobs:
        last = j.get("last") or {}
        name = j.get("name") or j.get("id")
        if j.get("paused"):
            problems.append(f"  {Y('●')} {name} 일시정지")
        elif not j.get("loaded"):
            problems.append(f"  {R('●')} {name} launchd 미등록")
        elif last.get("status") == "failed":
            problems.append(f"  {R('●')} {name} 실패 {DIM(hm(last.get('endedAt') or last.get('startedAt')))}")
            if last.get("lastLine"):
                problems.append(f"      {DIM(last['lastLine'][:70])}")
        else:
            continue
        bad += 1
    head = f"예약 {len(jobs)}개"
    if not problems:
        return [f"{BOLD(head)}  {G('●')} 모두 정상"]
    return [f"{BOLD(head)}  {R(f'문제 {bad}건')}"] + problems


def draw():
    global LAST
    now = datetime.now(LOCAL)
    lines = [f"{BOLD(TITLE)}  {DIM(now.strftime('%Y-%m-%d %H:%M:%S') + f' 갱신 · {INTERVAL}초마다')}", ""]
    lines += factory(now)
    if SCHED:
        lines += [""] + schedules()
    LAST = "\n".join(lines) + "\n"
    show(LAST)


def show(frame):
    if TTY:
        sys.stdout.write("\033[H\033[2J\033[3J")  # 다 모은 뒤 한 번에 다시 그린다
    sys.stdout.write(frame)
    sys.stdout.flush()


def main():
    if "--once" in sys.argv[1:]:
        draw()
        return
    # 창 크기가 바뀌면 다음 갱신을 기다리지 않고 마지막 화면을 다시 그린다.
    # 처리기는 표시만 하고, 출력은 주 루프가 한다 (출력 도중 같은 출력을 다시 부르지 않도록).
    resized = []
    signal.signal(signal.SIGWINCH, lambda *_: resized.append(1))
    try:
        while True:
            draw()
            deadline = time.monotonic() + INTERVAL
            while time.monotonic() < deadline:
                time.sleep(min(0.2, max(0.0, deadline - time.monotonic())))
                if resized:
                    resized.clear()
                    show(LAST)
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
