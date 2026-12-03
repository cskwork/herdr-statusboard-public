#!/usr/bin/env python3
"""개인 AI 구독 한도 상태판: 설치된 도구(Claude Code, Codex 등)의 5시간·주간 한도를 주기적으로 그린다.

읽기 전용이다. 계정을 전환하거나 토큰을 갱신·저장하지 않는다. Python 3.9 이상, 표준 라이브러리만 쓴다.
  quotaboard.py             반복 갱신 (Ctrl-C로 종료)
  quotaboard.py --once      한 번만 출력
  quotaboard.py --section   환경 상태판(envboard.sh) 안에 넣을 섹션만 출력
  quotaboard.py --json      수집 결과를 JSON으로 출력
"""
import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
import fcntl
import http.client
import json
import os
from pathlib import Path
import pty
import re
import select
import shutil
import signal
import sqlite3
import struct
import subprocess
import sys
import termios
import threading
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request

TITLE = os.environ.get("QUOTA_TITLE", "구독 한도")
LAST = ""
ACTIVE_PGIDS = set()
ACTIVE_PGIDS_LOCK = threading.RLock()
STOP_EVENT = threading.Event()
_CTTY_EXEC = (
    "import fcntl,os,sys,termios\n"
    "try:\n"
    " fcntl.ioctl(0,termios.TIOCSCTTY,0)\n"
    "except OSError:\n"
    " sys.exit(1)\n"
    "os.execv(sys.argv[1],sys.argv[1:])\n"
)

EXTRA_PATHS = [
    str(Path.home() / ".local/bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
]

CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage"
CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage"


def setting_int(name, default, minimum, maximum=None):
    """정수 설정을 읽는다. 잘못된 값이면 바로 오류로 끝낸다."""
    raw = os.environ.get(name)
    if raw is None or raw == "":
        raw = default
    try:
        value = int(raw, 10)
    except ValueError:
        value = minimum - 1
    if value < minimum or (maximum is not None and value > maximum):
        bound = f"{minimum}~{maximum}" if maximum is not None else f"{minimum} 이상"
        sys.exit(f"설정 오류: {name} 값은 {bound}의 정수여야 합니다: {raw!r}")
    return value


def setting_bool(name, default=False):
    raw = os.environ.get(name)
    if raw is None or raw == "":
        return default
    return raw.strip().lower() in ("1", "true", "yes", "on")


def setting_accounts():
    raw = (os.environ.get("QUOTA_ACCOUNTS") or "ok").strip().lower()
    if raw not in ("ok", "active", "all"):
        sys.exit(f"설정 오류: QUOTA_ACCOUNTS 값은 ok, active, all 중 하나여야 합니다: {raw!r}")
    return raw


def setting_metric():
    raw = (os.environ.get("QUOTA_METRIC") or "used").strip().lower()
    if raw not in ("used", "remaining"):
        sys.exit(f"설정 오류: QUOTA_METRIC 값은 used, remaining 중 하나여야 합니다: {raw!r}")
    return raw


INTERVAL = setting_int("QUOTA_INTERVAL", "1800", 1)
TIMEOUT = setting_int("QUOTA_TIMEOUT", "20", 1)
STALE_MIN = setting_int("QUOTA_STALE_MIN", str(max((INTERVAL * 2) // 60, 60)), 1)
WARN_PCT = setting_int("QUOTA_WARN_PCT", "70", 1, 100)
CRIT_PCT = setting_int("QUOTA_CRIT_PCT", "90", 1, 100)
ACCOUNT_MODE = setting_accounts()
METRIC = setting_metric()
SHOW_UNSUPPORTED = setting_bool("QUOTA_SHOW_UNSUPPORTED", False)

USE_COLOR = sys.stdout.isatty()


def _c(code, text):
    return f"\033[{code}m{text}\033[0m" if USE_COLOR else text


def G(t): return _c("32", t)
def R(t): return _c("31", t)
def Y(t): return _c("33", t)
def C(t): return _c("36", t)
def DIM(t): return _c("2", t)
def BOLD(t): return _c("1", t)


def local_now():
    return datetime.now().astimezone()


def augmented_path():
    parts = [p for p in os.environ.get("PATH", "").split(os.pathsep) if p]
    for extra in EXTRA_PATHS:
        if extra not in parts and Path(extra).is_dir():
            parts.append(extra)
    return os.pathsep.join(parts)


def find_bin(name, env_var=None):
    found = None
    if env_var:
        override = (os.environ.get(env_var) or "").strip()
        if override:
            expanded = os.path.expanduser(override)
            if os.path.isfile(expanded) and os.access(expanded, os.X_OK):
                return os.path.abspath(expanded)
            found = shutil.which(expanded, path=augmented_path())
            return os.path.abspath(found) if found else None
    found = shutil.which(name, path=augmented_path())
    return os.path.abspath(found) if found else None


def width(s):
    return sum(2 if unicodedata.east_asian_width(ch) in "WF" else 1 for ch in s)


def pad(s, n):
    s = "" if s is None else str(s)
    if width(s) > n:
        if n <= 1:
            return "…"[:n]
        while width(s) > n - 1:
            s = s[:-1]
        s += "…"
    return s + " " * (n - width(s))


def interval_label(seconds):
    if seconds >= 3600 and seconds % 3600 == 0:
        return f"{seconds // 3600}시간마다"
    if seconds >= 60 and seconds % 60 == 0:
        return f"{seconds // 60}분마다"
    return f"{seconds}초마다"


_ISO_FRAC_RE = re.compile(r"(\.\d+)")
_ISO_TZ_COMPACT_RE = re.compile(r"([+-]\d{2})(\d{2})$")


def parse_ts(value):
    """시각을 해당 시점의 시스템 로컬 시간대(서머타임 규칙 포함)로 바꾼다."""
    if value is None or value == "":
        return None
    if isinstance(value, (int, float)):
        try:
            return datetime.fromtimestamp(value, tz=timezone.utc).astimezone()
        except (OSError, OverflowError, ValueError):
            return None
    if isinstance(value, str):
        text = value.strip()
        if text.endswith(("Z", "z")):
            text = text[:-1] + "+00:00"
        else:
            text = _ISO_TZ_COMPACT_RE.sub(r"\1:\2", text)
        # Python 3.9/3.10 fromisoformat은 소수점 3자리·6자리만 허용하므로 6자리로 맞춘다.
        text = _ISO_FRAC_RE.sub(lambda m: "." + m.group(1)[1:7].ljust(6, "0"), text, count=1)
        try:
            return datetime.fromisoformat(text).astimezone()
        except ValueError:
            return None
    return None


def fmt_reset(iso_or_ts, now):
    dt = parse_ts(iso_or_ts)
    if not dt:
        return ""
    if dt.date() == now.date():
        return dt.strftime("%H:%M")
    return dt.strftime("%m/%d %H:%M")


def fmt_age(seconds):
    mins = max(1, int(seconds // 60))
    if mins < 60:
        return f"{mins}분 전"
    hours = mins // 60
    if hours < 24:
        return f"{hours}시간 전"
    return f"{hours // 24}일 전"


def fmt_pct(pct):
    if pct is None:
        return "-"
    val = float(pct)
    if abs(val - round(val)) < 0.05:
        return f"{int(round(val))}%"
    return f"{val:.1f}%"


def shorten_accounts(accounts):
    """이메일 도메인이 겹치지 않으면 @ 앞부분만 써서 칸을 아낀다."""
    locals_seen = {}
    for acct in accounts:
        if acct.get("alias"):
            continue
        email = acct.get("email") or ""
        if "@" in email:
            local, domain = email.split("@", 1)
            locals_seen.setdefault(local, set()).add(domain)
    for acct in accounts:
        if acct.get("alias"):
            acct["displayName"] = acct["alias"]
            continue
        email = acct.get("email") or ""
        if "@" in email:
            local = email.split("@", 1)[0]
            acct["displayName"] = local if len(locals_seen.get(local, ())) <= 1 else email
        else:
            acct["displayName"] = email or "default"


def normalize_window(pct, resets_at, now=None):
    if pct is None:
        return None
    dt = parse_ts(resets_at)
    expired = bool(dt is not None and now is not None and dt <= now)
    used = max(0.0, min(100.0, round(float(pct), 1)))
    remaining = max(0.0, min(100.0, round(100.0 - used, 1)))
    return {
        "usedPct": used,
        "remainingPct": remaining,
        "resetsAt": dt.isoformat() if dt else None,
        "expired": expired,
    }


def http_get_json(url, headers, timeout):
    """읽기 전용 HTTP GET 요청. 자격증명 파일을 쓰거나 토큰을 갱신하지 않는다."""
    req = urllib.request.Request(url, headers=headers, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=max(1.0, float(timeout))) as resp:
            return json.loads(resp.read().decode("utf-8")), None, resp.status
    except urllib.error.HTTPError as e:
        return None, f"HTTP {e.code}", e.code
    except (urllib.error.URLError, http.client.HTTPException, TimeoutError, OSError) as e:
        return None, str(e)[:60], None
    except ValueError as e:
        return None, f"JSON 파싱 실패 ({e})", None


def cswap_backup_dir():
    override = (os.environ.get("CSWAP_DIR") or "").strip()
    if override:
        p = Path(os.path.expanduser(override))
        return p if p.is_dir() else None
    candidates = [
        Path.home() / ".claude-swap-backup",
        Path(os.environ.get("XDG_DATA_HOME") or (Path.home() / ".local/share")) / "claude-swap",
    ]
    for path in candidates:
        if (path / "sequence.json").is_file():
            return path
    return None


def claude_plan_label(plan_obj):
    if not isinstance(plan_obj, dict):
        return ""
    if plan_obj.get("planDisplayName"):
        return str(plan_obj["planDisplayName"])
    org_type = (plan_obj.get("organizationType") or "").lower()
    mapping = {
        "claude_max": "Max",
        "claude_pro": "Pro",
        "claude_team": "Team",
        "claude_enterprise": "Enterprise",
        "claude_free": "Free",
    }
    return mapping.get(org_type, "")


def live_claude_profile():
    """~/.claude.json의 현재 로그인 계정(email, organizationUuid)을 읽기 전용으로 읽는다."""
    path = Path.home() / ".claude.json"
    if not path.is_file():
        return None, None
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
        acct = doc.get("oauthAccount") if isinstance(doc, dict) else None
        if not isinstance(acct, dict):
            return None, None
        email = (acct.get("emailAddress") or "").strip().lower() or None
        org = (acct.get("organizationUuid") or "").strip() or None
        return email, org
    except (OSError, ValueError):
        return None, None


def cswap_row_matches(row, email, org_uuid):
    """슬롯 번호가 재사용된 경우 이전 계정의 캐시를 섞지 않도록 email·orgUuid를 대조한다."""
    if not isinstance(row, dict) or not row:
        return False
    row_email = (row.get("email") or "").strip().lower()
    row_org = (row.get("organizationUuid") or "").strip()
    if email and row_email and row_email != email.strip().lower():
        return False
    if org_uuid and row_org and row_org != org_uuid.strip():
        return False
    if (email or org_uuid) and not (row_email or row_org):
        return False
    return True


def collect_claude_cswap_cache(backup_dir, now):
    """claude-swap의 로컬 캐시(sequence.json·cache/usage.json)만 읽기 전용으로 읽는다."""
    try:
        seq = json.loads((backup_dir / "sequence.json").read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        return {
            "provider": "claude",
            "label": "Claude Code",
            "status": "error",
            "source": "cswap-cache",
            "error": f"sequence.json 읽기 실패 ({e})",
            "accounts": [],
        }

    usage_table = {}
    usage_path = backup_dir / "cache" / "usage.json"
    if usage_path.is_file():
        try:
            usage_doc = json.loads(usage_path.read_text(encoding="utf-8"))
            if usage_doc.get("schemaVersion") == 2 and isinstance(usage_doc.get("accounts"), dict):
                usage_table = usage_doc["accounts"]
        except (OSError, ValueError):
            usage_table = {}

    plans_table = {}
    plans_path = backup_dir / "cache" / "subscription_plans.json"
    if plans_path.is_file():
        try:
            raw_plans = json.loads(plans_path.read_text(encoding="utf-8"))
            if isinstance(raw_plans, dict):
                plans_table = raw_plans
        except (OSError, ValueError):
            plans_table = {}

    aliases = seq.get("aliases") if isinstance(seq.get("aliases"), dict) else {}
    seq_accounts = seq.get("accounts") if isinstance(seq.get("accounts"), dict) else {}
    order = seq.get("sequence") if isinstance(seq.get("sequence"), list) else []
    seen_keys = []
    for num in order:
        key = str(num)
        if key in seq_accounts and key not in seen_keys:
            seen_keys.append(key)
    for key in seq_accounts:
        if key not in seen_keys:
            seen_keys.append(key)

    # ~/.claude.json의 실제 로그인 계정을 먼저 확인해 sequence.json과 어긋난 경우를 바로잡는다.
    live_email, live_org = live_claude_profile()
    active_key = None
    if live_email:
        for key in seen_keys:
            meta = seq_accounts.get(key) or {}
            m_email = (meta.get("email") or "").strip().lower()
            m_org = (meta.get("organizationUuid") or "").strip()
            if m_email == live_email and (not live_org or not m_org or m_org == live_org):
                active_key = key
                break
    if active_key is None and live_email is None and seq.get("activeAccountNumber") is not None:
        active_key = str(seq.get("activeAccountNumber"))

    stale_limit_s = STALE_MIN * 60
    accounts = []
    for key in seen_keys:
        meta = seq_accounts.get(key) or {}
        try:
            num = int(key)
        except ValueError:
            num = 0
        email = meta.get("email") or ""
        org_uuid = meta.get("organizationUuid") or ""
        alias = meta.get("alias") or aliases.get(key) or ""
        is_active = (key == active_key)
        plan_entry = plans_table.get(f"{email}\n{org_uuid}") or {}
        plan = claude_plan_label(plan_entry.get("plan"))

        raw_row = usage_table.get(key) or {}
        row = raw_row if cswap_row_matches(raw_row, email, org_uuid) else {}

        last_err = row.get("lastError")
        dead_strikes = row.get("authDeadStrikes") or 0
        last_good = row.get("lastGood") if isinstance(row.get("lastGood"), dict) else None
        is_auth_dead = dead_strikes > 0 or last_err in (
            "invalid_grant", "relogin_required", "http-401", "unauthorized", "token_expired",
        )

        if is_auth_dead:
            accounts.append({
                "number": num,
                "email": email,
                "alias": alias,
                "plan": plan,
                "active": is_active,
                "status": "auth_error",
                "error": "재로그인 필요",
                "fiveHour": None,
                "sevenDay": None,
                "scoped": [],
            })
            continue

        if not last_good:
            accounts.append({
                "number": num,
                "email": email,
                "alias": alias,
                "plan": plan,
                "active": is_active,
                "status": "stale" if not last_err else "error",
                "error": last_err or "캐시 없음 (cswap 갱신 대기)",
                "fiveHour": None,
                "sevenDay": None,
                "scoped": [],
            })
            continue

        fetched_dt = parse_ts(row.get("fetchedAt"))
        if fetched_dt is not None:
            age_s = (now - fetched_dt).total_seconds()
            if age_s > stale_limit_s:
                accounts.append({
                    "number": num,
                    "email": email,
                    "alias": alias,
                    "plan": plan,
                    "active": is_active,
                    "status": "stale",
                    "error": f"캐시 오래됨 ({fmt_age(age_s)})",
                    "fiveHour": None,
                    "sevenDay": None,
                    "scoped": [],
                })
                continue

        five_raw = last_good.get("five_hour") or last_good.get("fiveHour")
        seven_raw = last_good.get("seven_day") or last_good.get("sevenDay")
        five = normalize_window(five_raw.get("pct"), five_raw.get("resets_at") or five_raw.get("resetsAt"), now) if isinstance(five_raw, dict) else None
        seven = normalize_window(seven_raw.get("pct"), seven_raw.get("resets_at") or seven_raw.get("resetsAt"), now) if isinstance(seven_raw, dict) else None

        scoped = []
        for s in last_good.get("scoped") or []:
            if s.get("name") and s.get("pct") is not None:
                sc_dt = parse_ts(s.get("resets_at") or s.get("resetsAt"))
                if sc_dt is not None and sc_dt <= now:
                    continue
                sc_used = max(0.0, min(100.0, round(float(s["pct"]), 1)))
                scoped.append({
                    "name": s["name"],
                    "usedPct": sc_used,
                    "remainingPct": max(0.0, min(100.0, round(100.0 - sc_used, 1))),
                    "resetsAt": sc_dt.isoformat() if sc_dt else None,
                })

        active_windows = [w for w in (five, seven) if w and not w["expired"]]
        if not active_windows and (five or seven):
            accounts.append({
                "number": num,
                "email": email,
                "alias": alias,
                "plan": plan,
                "active": is_active,
                "status": "stale",
                "error": "리셋됨 (캐시 갱신 대기)",
                "fiveHour": None,
                "sevenDay": None,
                "scoped": [],
            })
            continue

        accounts.append({
            "number": num,
            "email": email,
            "alias": alias,
            "plan": plan,
            "active": is_active,
            "status": "ok",
            "error": None,
            "fiveHour": five if (five and not five["expired"]) else None,
            "sevenDay": seven if (seven and not seven["expired"]) else None,
            "scoped": scoped,
        })

    shorten_accounts(accounts)
    return {
        "provider": "claude",
        "label": "Claude Code",
        "status": "ok",
        "source": "cswap-cache",
        "error": None,
        "accounts": accounts,
    }


def read_claude_oauth_credentials():
    """~/.claude/.credentials.json 또는 macOS 키체인에서 Claude OAuth 토큰을 읽기 전용으로 읽는다."""
    creds_path = Path.home() / ".claude" / ".credentials.json"
    if creds_path.is_file():
        try:
            creds = json.loads(creds_path.read_text(encoding="utf-8"))
            oauth = creds.get("claudeAiOauth") or {}
            if oauth.get("accessToken"):
                return oauth
        except (OSError, ValueError):
            pass

    if sys.platform == "darwin":
        try:
            proc = subprocess.run(
                ["security", "find-generic-password", "-s", "Claude Code-credentials", "-w"],
                capture_output=True,
                text=True,
                timeout=min(TIMEOUT, 5),
            )
            if proc.returncode == 0 and proc.stdout.strip():
                creds = json.loads(proc.stdout.strip())
                oauth = creds.get("claudeAiOauth") or {}
                if oauth.get("accessToken"):
                    return oauth
        except (OSError, ValueError, subprocess.TimeoutExpired):
            pass
    return None


def collect_claude_oauth(now, timeout=None):
    """저장된 Claude OAuth 토큰으로 읽기 전용 usage GET만 호출한다 (갱신·저장 없음)."""
    oauth = read_claude_oauth_credentials()
    if not oauth:
        return None
    token = oauth.get("accessToken")
    live_email, _ = live_claude_profile()
    display = live_email.split("@", 1)[0] if (live_email and "@" in live_email) else (live_email or "현재 계정")

    payload, err, http_code = http_get_json(
        CLAUDE_USAGE_URL,
        headers={
            "Authorization": f"Bearer {token}",
            "anthropic-beta": "oauth-2025-04-20",
            "Accept": "application/json",
        },
        timeout=timeout if timeout is not None else TIMEOUT,
    )
    if err:
        if http_code == 401:
            return {
                "provider": "claude",
                "label": "Claude Code",
                "status": "ok",
                "source": "oauth",
                "error": None,
                "accounts": [{
                    "number": 1,
                    "email": live_email or "current",
                    "alias": "",
                    "displayName": display,
                    "plan": format_plan_name(oauth.get("subscriptionType")),
                    "active": True,
                    "status": "auth_error",
                    "error": "재로그인 필요 (401)",
                    "fiveHour": None,
                    "sevenDay": None,
                    "scoped": [],
                }],
            }
        return {
            "provider": "claude",
            "label": "Claude Code",
            "status": "error",
            "source": "oauth",
            "error": err,
            "accounts": [],
        }

    five = payload.get("five_hour")
    seven = payload.get("seven_day")
    return {
        "provider": "claude",
        "label": "Claude Code",
        "status": "ok",
        "source": "oauth",
        "error": None,
        "accounts": [{
            "number": 1,
            "email": live_email or "current",
            "alias": "",
            "displayName": display,
            "plan": format_plan_name(oauth.get("subscriptionType")),
            "active": True,
            "status": "ok",
            "error": None,
            "fiveHour": normalize_window(five.get("utilization"), five.get("resets_at"), now) if isinstance(five, dict) else None,
            "sevenDay": normalize_window(seven.get("utilization"), seven.get("resets_at"), now) if isinstance(seven, dict) else None,
            "scoped": [],
        }],
    }


def collect_claude(now, explicit=False):
    backup_dir = cswap_backup_dir()
    if backup_dir is not None:
        res = collect_claude_cswap_cache(backup_dir, now)
        if res["status"] == "ok":
            active_accts = [a for a in res["accounts"] if a.get("active")]
            # 활성 계정 캐시가 비어 있거나 오래된 경우 현재 OAuth 토큰으로 읽기 전용 GET을 한 번 시도한다.
            if active_accts and active_accts[0]["status"] == "stale":
                live_res = collect_claude_oauth(now)
                if live_res and live_res["status"] == "ok" and live_res["accounts"]:
                    live_acct = live_res["accounts"][0]
                    if live_acct["status"] == "ok":
                        target = active_accts[0]
                        target["status"] = "ok"
                        target["error"] = None
                        target["fiveHour"] = live_acct["fiveHour"]
                        target["sevenDay"] = live_acct["sevenDay"]
                        if not target.get("plan") and live_acct.get("plan"):
                            target["plan"] = live_acct["plan"]
            elif not active_accts:
                live_email, _ = live_claude_profile()
                if live_email:
                    live_res = collect_claude_oauth(now)
                    if live_res and live_res["status"] == "ok" and live_res["accounts"]:
                        res["accounts"].insert(0, live_res["accounts"][0])
                    else:
                        err_msg = (live_res.get("error") if live_res else None) or "로그인 정보 없음"
                        res["accounts"].insert(0, {
                            "number": 0,
                            "email": live_email,
                            "alias": "",
                            "plan": "",
                            "active": True,
                            "status": "error" if live_res else "stale",
                            "error": err_msg,
                            "fiveHour": None,
                            "sevenDay": None,
                            "scoped": [],
                        })
                    shorten_accounts(res["accounts"])
        return res

    oauth_res = collect_claude_oauth(now)
    if oauth_res is not None:
        return oauth_res
    claude_bin = find_bin("claude", "CLAUDE_BIN")
    if claude_bin and (explicit or SHOW_UNSUPPORTED):
        return {
            "provider": "claude",
            "label": "Claude Code",
            "status": "unsupported",
            "source": "cli",
            "error": "로그인 정보 없음 (claude /usage 또는 cswap 필요)",
            "accounts": [],
        }
    if explicit:
        return {
            "provider": "claude",
            "label": "Claude Code",
            "status": "missing",
            "source": "none",
            "error": "미설치",
            "accounts": [],
        }
    return None


def codex_home_dir():
    raw = (os.environ.get("CODEX_HOME") or "").strip()
    return Path(os.path.expanduser(raw)) if raw else (Path.home() / ".codex")


def format_plan_name(plan):
    if not plan:
        return ""
    mapping = {
        "pro": "Pro",
        "prolite": "Prolite",
        "plus": "Plus",
        "team": "Team",
        "enterprise": "Enterprise",
        "free": "Free",
        "max": "Max",
    }
    return mapping.get(str(plan).lower(), str(plan))


def decode_jwt_payload(jwt_token):
    if not isinstance(jwt_token, str) or jwt_token.count(".") < 2:
        return {}
    try:
        seg = jwt_token.split(".")[1]
        seg += "=" * (-len(seg) % 4)
        obj = json.loads(base64.urlsafe_b64decode(seg).decode("utf-8"))
        return obj if isinstance(obj, dict) else {}
    except (ValueError, UnicodeDecodeError):
        return {}


def read_codex_auth_tokens(path):
    """Codex auth.json에서 access_token과 account_id·chatgpt_user_id·email을 읽기 전용으로 꺼낸다."""
    try:
        auth = json.loads(path.read_text(encoding="utf-8"))
        tokens = auth.get("tokens") if isinstance(auth, dict) else None
        if not isinstance(tokens, dict):
            return None, None, None, ""
        claims = decode_jwt_payload(tokens.get("id_token"))
        auth_claim = claims.get("https://api.openai.com/auth") if isinstance(claims.get("https://api.openai.com/auth"), dict) else {}
        acct_id = tokens.get("account_id") or auth_claim.get("chatgpt_account_id")
        user_id = auth_claim.get("chatgpt_user_id")
        raw_email = claims.get("email")
        email = raw_email.strip() if isinstance(raw_email, str) else ""
        return tokens.get("access_token"), acct_id, user_id, email
    except (OSError, ValueError):
        return None, None, None, ""


def split_codex_wham_windows(rate_limit, now):
    """wham/usage 응답의 primary_window·secondary_window를 초 단위 창 길이로 분류한다."""
    if not isinstance(rate_limit, dict):
        return None, None
    five_hour = None
    seven_day = None
    for slot_name in ("primary_window", "secondary_window"):
        slot = rate_limit.get(slot_name)
        if not isinstance(slot, dict) or slot.get("used_percent") is None:
            continue
        secs = slot.get("limit_window_seconds")
        win = normalize_window(slot.get("used_percent"), slot.get("reset_at"), now)
        if isinstance(secs, (int, float)) and secs <= 21600:
            five_hour = win
        elif isinstance(secs, (int, float)) and secs >= 86400:
            seven_day = win
        elif slot_name == "primary_window" and five_hour is None:
            five_hour = win
        elif seven_day is None:
            seven_day = win
    return five_hour, seven_day


def split_codex_session_windows(rate_limit, now):
    """Codex 세션 JSONL의 primary·secondary 창을 분 단위 창 길이(300=5h, 10080=7d)로 분류한다."""
    if not isinstance(rate_limit, dict):
        return None, None
    five_hour = None
    seven_day = None
    for slot_name in ("primary", "secondary"):
        slot = rate_limit.get(slot_name)
        if not isinstance(slot, dict) or slot.get("used_percent") is None:
            continue
        mins = slot.get("window_minutes")
        win = normalize_window(slot.get("used_percent"), slot.get("resets_at"), now)
        if isinstance(mins, (int, float)) and mins <= 360:
            five_hour = win
        elif isinstance(mins, (int, float)) and mins >= 1440:
            seven_day = win
        elif slot_name == "primary" and five_hour is None:
            five_hour = win
        elif seven_day is None:
            seven_day = win
    return five_hour, seven_day


def fetch_codex_wham_account(num, email, alias, plan, active, auth_path, fallback_acct_id, now, deadline):
    """저장된 Codex auth.json을 읽기 전용으로 읽어 wham/usage GET을 호출한다."""
    access_token, token_acct_id, _, token_email = read_codex_auth_tokens(auth_path)
    account_id = token_acct_id or fallback_acct_id
    email = email or token_email

    if not access_token:
        return {
            "number": num,
            "email": email,
            "alias": alias,
            "plan": plan,
            "active": active,
            "status": "auth_error",
            "error": "토큰 없음",
            "fiveHour": None,
            "sevenDay": None,
            "scoped": [],
        }

    remaining = deadline - time.monotonic()
    if remaining <= 0.5:
        return {
            "number": num,
            "email": email,
            "alias": alias,
            "plan": plan,
            "active": active,
            "status": "error",
            "error": f"시간 초과 ({TIMEOUT}초)",
            "fiveHour": None,
            "sevenDay": None,
            "scoped": [],
        }

    headers = {
        "Authorization": f"Bearer {access_token}",
        "Accept": "application/json",
        "User-Agent": "codex-cli",
    }
    if account_id:
        headers["ChatGPT-Account-Id"] = str(account_id)

    payload, err, http_code = http_get_json(CODEX_USAGE_URL, headers=headers, timeout=remaining)
    if err:
        if http_code in (401, 403):
            return {
                "number": num,
                "email": email,
                "alias": alias,
                "plan": plan,
                "active": active,
                "status": "auth_error",
                "error": "토큰 만료",
                "fiveHour": None,
                "sevenDay": None,
                "scoped": [],
            }
        return {
            "number": num,
            "email": email,
            "alias": alias,
            "plan": plan,
            "active": active,
            "status": "error",
            "error": err,
            "fiveHour": None,
            "sevenDay": None,
            "scoped": [],
        }

    five_hour, seven_day = split_codex_wham_windows(payload.get("rate_limit"), now)
    resolved_plan = format_plan_name(payload.get("plan_type")) or plan
    resolved_email = payload.get("email") or email
    return {
        "number": num,
        "email": resolved_email,
        "alias": alias,
        "plan": resolved_plan,
        "active": active,
        "status": "ok",
        "error": None,
        "fiveHour": five_hour,
        "sevenDay": seven_day,
        "scoped": [],
    }


def codex_live_matches_entry(live_acct_id, live_owner_id, raw_entry):
    """라이브 auth.json이 레지스트리 항목과 같은 계정·워크스페이스인지 대조한다."""
    entry_acct_id = raw_entry.get("chatgpt_account_id")
    entry_user_id = raw_entry.get("chatgpt_user_id")
    if not live_acct_id or not entry_acct_id or live_acct_id != entry_acct_id:
        return False
    if live_owner_id and entry_user_id and live_owner_id != entry_user_id:
        return False
    return True


def collect_codex_registry(codex_home, now):
    """$CODEX_HOME/accounts/registry.json과 *.auth.json만 읽기 전용으로 사용해 조회한다."""
    reg_path = codex_home / "accounts" / "registry.json"
    if not reg_path.is_file():
        return None
    try:
        reg = json.loads(reg_path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        return {
            "provider": "codex",
            "label": "Codex",
            "status": "error",
            "source": "codex-wham",
            "error": f"registry.json 읽기 실패 ({e})",
            "accounts": [],
        }

    raw_accounts = reg.get("accounts") or []
    active_key = reg.get("active_account_key")
    live_auth = codex_home / "auth.json"
    live_token, live_acct_id, live_owner_id, _ = (
        read_codex_auth_tokens(live_auth) if live_auth.is_file() else (None, None, None, "")
    )

    # 라이브 auth.json이 있으면 신원이 일치하는 레지스트리 항목만 활성으로 보고, 다른 계정이면 섞지 않는다.
    matched_live_idx = None
    if live_token and live_acct_id:
        for idx, raw in enumerate(raw_accounts, 1):
            if codex_live_matches_entry(live_acct_id, live_owner_id, raw):
                matched_live_idx = idx
                break

    tasks = []
    for idx, raw in enumerate(raw_accounts, 1):
        ak = raw.get("account_key") or ""
        if live_token and live_acct_id:
            is_active = (idx == matched_live_idx)
        else:
            is_active = bool(ak and ak == active_key)
        if ACCOUNT_MODE == "active" and not is_active:
            continue

        enc = base64.urlsafe_b64encode(ak.encode("utf-8")).decode("ascii").rstrip("=")
        auth_path = codex_home / "accounts" / f"{enc}.auth.json"
        if idx == matched_live_idx and live_auth.is_file():
            if not auth_path.is_file():
                auth_path = live_auth
            else:
                try:
                    if live_auth.stat().st_mtime >= auth_path.stat().st_mtime:
                        auth_path = live_auth
                except OSError:
                    pass

        tasks.append((
            idx,
            raw.get("email") or "",
            raw.get("alias") or "",
            format_plan_name(raw.get("plan")),
            is_active,
            auth_path,
            raw.get("chatgpt_account_id"),
        ))

    # 라이브 auth.json이 레지스트리에 없는 새 계정으로 로그인된 경우 별도 활성 항목으로 조회한다.
    if live_token and live_acct_id and matched_live_idx is None:
        tasks.insert(0, (0, "", "", "", True, live_auth, live_acct_id))

    if not tasks:
        return {
            "provider": "codex",
            "label": "Codex",
            "status": "ok",
            "source": "codex-wham",
            "error": None,
            "accounts": [],
        }

    deadline = time.monotonic() + TIMEOUT
    accounts = []
    # 계정 수가 많아도 큐 대기로 전체 제한 시간을 넘기지 않도록 모두 동시에 요청한다.
    with ThreadPoolExecutor(max_workers=max(1, min(16, len(tasks)))) as pool:
        futs = [pool.submit(fetch_codex_wham_account, *t, now, deadline) for t in tasks]
        for fut in futs:
            accounts.append(fut.result())

    shorten_accounts(accounts)
    return {
        "provider": "codex",
        "label": "Codex",
        "status": "ok",
        "source": "codex-wham",
        "error": None,
        "accounts": accounts,
    }


def collect_codex_single_auth(codex_home, now):
    auth_path = codex_home / "auth.json"
    if not auth_path.is_file():
        return None
    deadline = time.monotonic() + TIMEOUT
    acct = fetch_codex_wham_account(1, "", "", "", True, auth_path, None, now, deadline)
    if acct["status"] == "auth_error" and acct["error"] == "토큰 없음":
        return None
    if not acct["email"]:
        acct["displayName"] = "현재 계정"
    else:
        shorten_accounts([acct])
    return {
        "provider": "codex",
        "label": "Codex",
        "status": "ok",
        "source": "codex-wham",
        "error": None,
        "accounts": [acct],
    }


def collect_codex_sessions(codex_home, now):
    sessions_dir = codex_home / "sessions"
    if not sessions_dir.is_dir():
        return None

    def safe_mtime(path):
        try:
            return path.stat().st_mtime
        except OSError:
            return 0.0

    files = sorted(sessions_dir.rglob("*.jsonl"), key=safe_mtime, reverse=True)[:10]
    for path in files:
        try:
            lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
        except OSError:
            continue
        for line in reversed(lines):
            if "rate_limits" not in line:
                continue
            try:
                obj = json.loads(line)
            except ValueError:
                continue
            payload = obj.get("payload") if isinstance(obj.get("payload"), dict) else obj
            rl = payload.get("rate_limits") if isinstance(payload, dict) else None
            if not isinstance(rl, dict):
                continue
            # 모델별 별도 버킷은 건너뛰고 메인 codex 한도(또는 limit_id 없는 구버전 기록)만 읽는다.
            limit_id = rl.get("limit_id")
            if limit_id not in (None, "", "codex"):
                continue
            five_hour, seven_day = split_codex_session_windows(rl, now)
            if five_hour is None and seven_day is None:
                continue

            active_five = five_hour if (five_hour and not five_hour["expired"]) else None
            active_seven = seven_day if (seven_day and not seven_day["expired"]) else None
            plan = format_plan_name(rl.get("plan_type"))
            if active_five is None and active_seven is None:
                return {
                    "provider": "codex",
                    "label": "Codex",
                    "status": "ok",
                    "source": "sessions",
                    "error": None,
                    "accounts": [{
                        "number": 1,
                        "email": "local",
                        "alias": "",
                        "displayName": "최근 세션",
                        "plan": plan,
                        "active": True,
                        "status": "stale",
                        "error": "리셋됨 (새 세션 대기)",
                        "fiveHour": None,
                        "sevenDay": None,
                        "scoped": [],
                    }],
                }
            return {
                "provider": "codex",
                "label": "Codex",
                "status": "ok",
                "source": "sessions",
                "error": None,
                "accounts": [{
                    "number": 1,
                    "email": "local",
                    "alias": "",
                    "displayName": "최근 세션",
                    "plan": plan,
                    "active": True,
                    "status": "ok",
                    "error": None,
                    "fiveHour": active_five,
                    "sevenDay": active_seven,
                    "scoped": [],
                }],
            }
    return None


def collect_codex(now, explicit=False):
    codex_home = codex_home_dir()
    reg_res = collect_codex_registry(codex_home, now)
    if reg_res is not None:
        return reg_res
    single_res = collect_codex_single_auth(codex_home, now)
    if single_res is not None:
        return single_res
    sess_res = collect_codex_sessions(codex_home, now)
    if sess_res is not None:
        return sess_res
    codex_bin = find_bin("codex", "CODEX_BIN")
    if codex_bin and (explicit or SHOW_UNSUPPORTED):
        return {
            "provider": "codex",
            "label": "Codex",
            "status": "unsupported",
            "source": "cli",
            "error": "인증·세션 기록 없음 (codex 로그인 필요)",
            "accounts": [],
        }
    if explicit:
        return {
            "provider": "codex",
            "label": "Codex",
            "status": "missing",
            "source": "none",
            "error": "미설치",
            "accounts": [],
        }
    return None


_ANSI_CSI_FWD_RE = re.compile(r"\x1b\[(\d*)C")
_ANSI_CSI_NL_RE = re.compile(r"\x1b\[(?:\d+(?:;\d+)?)?[Hf]|\x1b\[\d*B")
_ANSI_STRIP_RE = re.compile(
    r"\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Z0-9]|\x1b\[[><=][0-9;?]*[a-zA-Z]"
)
_CTRL_STRIP_RE = re.compile(r"[\r\x00-\x08\x0b\x0c\x0e-\x1f]")
_AGY_REFRESH_RE = re.compile(
    r"Refreshes in\s+(?:(\d+)d\s*)?(?:(\d+)h\s*)?(?:(\d+)m)?",
    re.IGNORECASE,
)
_AGY_PCT_RE = re.compile(r"(\d+(?:\.\d+)?)\s*%")


def terminate_active_pgids(force=False):
    acquired = ACTIVE_PGIDS_LOCK.acquire(blocking=False)
    try:
        pgids = list(ACTIVE_PGIDS)
    finally:
        if acquired:
            ACTIVE_PGIDS_LOCK.release()
    for pgid in pgids:
        try:
            os.killpg(pgid, signal.SIGTERM)
        except OSError:
            pass
    if force and pgids:
        deadline = time.monotonic() + 0.35
        while time.monotonic() < deadline:
            alive = []
            for pgid in pgids:
                try:
                    os.killpg(pgid, 0)
                    alive.append(pgid)
                except OSError:
                    pass
            if not alive:
                return
            time.sleep(0.03)
        for pgid in pgids:
            try:
                os.killpg(pgid, signal.SIGKILL)
            except OSError:
                pass


def agy_trusted_cwd():
    """신뢰된 폴더를 골라 agy가 신뢰 확인 프롬프트 없이 열리게 한다(새 폴더를 자동 신뢰하지 않는다)."""
    override = (os.environ.get("QUOTA_AGY_CWD") or "").strip()
    if override:
        p = Path(os.path.expanduser(override))
        if p.is_dir():
            return str(p)
    tf_path = Path.home() / ".gemini" / "trustedFolders.json"
    if tf_path.is_file():
        try:
            doc = json.loads(tf_path.read_text(encoding="utf-8"))
            if isinstance(doc, dict):
                # HOME이 신뢰되어 있으면 가장 안정적이므로 우선 쓴다.
                home_str = str(Path.home())
                if doc.get(home_str) in ("TRUST_FOLDER", "TRUST_PARENT"):
                    return home_str
                for folder, trust in doc.items():
                    if trust in ("TRUST_FOLDER", "TRUST_PARENT") and Path(folder).is_dir():
                        return folder
        except (OSError, ValueError):
            pass
    return str(Path.home())


def strip_pty_ansi(raw_bytes):
    text = raw_bytes.decode("utf-8", errors="replace")
    text = _ANSI_CSI_FWD_RE.sub(lambda m: " " * (int(m.group(1)) if m.group(1) else 1), text)
    text = _ANSI_CSI_NL_RE.sub("\n", text)
    text = _ANSI_STRIP_RE.sub("", text)
    return _CTRL_STRIP_RE.sub("", text)


def parse_agy_refresh(text, now):
    m = _AGY_REFRESH_RE.search(text)
    if not m:
        return None
    days = int(m.group(1) or 0)
    hours = int(m.group(2) or 0)
    mins = int(m.group(3) or 0)
    if days == 0 and hours == 0 and mins == 0:
        return None
    return (now + timedelta(days=days, hours=hours, minutes=mins)).isoformat()


def format_agy_group_name(raw_group):
    norm = " ".join(raw_group.strip().upper().split())
    exact = {
        "GEMINI MODELS": "Gemini",
        "CLAUDE AND GPT MODELS": "Claude/GPT",
        "CLAUDE MODELS": "Claude",
        "GPT MODELS": "GPT",
    }
    if norm in exact:
        return exact[norm]
    if norm.endswith(" MODELS"):
        norm = norm[:-7].strip()
    norm = norm.replace(" AND ", "/")
    parts = []
    for seg in norm.split("/"):
        words = ["GPT" if w == "GPT" else w.capitalize() for w in seg.split()]
        parts.append(" ".join(words))
    return "/".join(parts)


def format_agy_plan(raw_plan):
    if not raw_plan:
        return ""
    cleaned = raw_plan.strip()
    if cleaned.lower().startswith("google ai "):
        return cleaned[10:].strip()
    return cleaned


def parse_agy_usage_text(clean_text, now):
    """agy /usage TUI 화면 텍스트에서 계정·플랜·모델 그룹별 5시간/주간 사용률을 파싱한다."""
    # 마지막 완성 패널("Within each group" 직전의 "Models & Quota")만 잘라 뒷부분 미완성 리페인트 영향을 막는다.
    end_idx = clean_text.rfind("Within each group")
    if end_idx >= 0:
        start_idx = clean_text.rfind("Models & Quota", 0, end_idx)
        panel = clean_text[start_idx:end_idx] if start_idx >= 0 else clean_text[:end_idx]
    else:
        start_idx = clean_text.rfind("Models & Quota")
        panel = clean_text[start_idx:] if start_idx >= 0 else clean_text

    acct_m = re.search(r"Account:\s*(\S+@\S+)", panel)
    email = acct_m.group(1).strip() if acct_m else ""

    plan_m = re.search(r"\((Google AI [^)\n]+)\)", clean_text)
    plan = format_agy_plan(plan_m.group(1)) if plan_m else ""

    # 그룹 헤더: 2칸 이상 공백이나 비대문자 접두(스피너·이전 컬럼 잔여물) 뒤의 대문자 그룹명(버전 소수점 포함)만 잡는다.
    tok = r"[A-Z0-9/&+-]+(?:\.[A-Z0-9/&+-]+)*"
    group_re = re.compile(
        rf"(?:^|[^A-Z0-9/&+.-]| {{2,}})([A-Z](?:{tok})?(?: {tok})*)\s*\n[ \t]*Models within this group:",
        re.MULTILINE,
    )
    matches = list(group_re.finditer(panel))
    if not matches:
        return email, plan, []

    deduped = {}
    for i, m in enumerate(matches):
        group_raw = m.group(1).strip()
        if len(group_raw) < 3:
            continue
        start = m.end()
        end = matches[i + 1].start() if i + 1 < len(matches) else len(panel)
        block = panel[start:end]

        def extract_window(heading):
            h_idx = block.find(heading)
            if h_idx < 0:
                return None
            sub = block[h_idx + len(heading):]
            # 다음 섹션 제목이 있으면 거기까지로 자른다.
            for other in ("Weekly Limit Remaining", "Five Hour Limit Remaining"):
                if other != heading:
                    o_idx = sub.find(other)
                    if o_idx >= 0:
                        sub = sub[:o_idx]
            if re.search(r"\bDisabled:", sub):
                return None
            pm = _AGY_PCT_RE.search(sub)
            if not pm:
                return None
            rem_pct = float(pm.group(1))
            used_pct = max(0.0, min(100.0, round(100.0 - rem_pct, 1)))
            resets_at = parse_agy_refresh(sub, now)
            return normalize_window(used_pct, resets_at, now)

        seven_day = extract_window("Weekly Limit Remaining")
        five_hour = extract_window("Five Hour Limit Remaining")
        if five_hour is None and seven_day is None:
            continue

        norm_key = " ".join(group_raw.upper().split())
        group_label = format_agy_group_name(group_raw)
        # 같은 그룹명이 리페인트로 중복되면 최신 값 1건만 남기되, 서로 다른 서브그룹은 유지한다.
        deduped[norm_key] = {
            "number": len(deduped) + 1 if norm_key not in deduped else deduped[norm_key]["number"],
            "email": email,
            "alias": group_label,
            "displayName": group_label,
            "group": group_raw,
            "plan": plan,
            "active": True,
            "status": "ok",
            "error": None,
            "fiveHour": five_hour,
            "sevenDay": seven_day,
            "scoped": [],
        }

    return email, plan, list(deduped.values())


def run_agy_usage_pty(agy_bin, timeout):
    """공식 agy CLI를 PTY로 열어 /usage 패널만 읽고 즉시 종료한다(대화 파일·설정 변경 없음)."""
    cwd = agy_trusted_cwd()
    master, slave = pty.openpty()
    proc = None
    buf = bytearray()

    try:
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 50, 140, 0, 0))
        env = os.environ.copy()
        env["PATH"] = augmented_path()
        env["TERM"] = "xterm-256color"
        # 멀티스레드 환경에서 fork-safe한 posix_spawn(start_new_session=True)으로 띄우고,
        # exec 직후 fd 0에 제어 터미널(TIOCSCTTY)을 붙여 부모가 강제 종료돼도 SIGHUP이 전달되게 한다.
        proc = subprocess.Popen(
            [sys.executable, "-c", _CTTY_EXEC, agy_bin],
            stdin=slave,
            stdout=slave,
            stderr=slave,
            cwd=cwd,
            env=env,
            close_fds=True,
            start_new_session=True,
        )
        with ACTIVE_PGIDS_LOCK:
            ACTIVE_PGIDS.add(proc.pid)
    except OSError as e:
        os.close(slave)
        os.close(master)
        return None, str(e)[:60]
    os.close(slave)

    deadline = time.monotonic() + max(4.0, float(timeout))

    def drain_until(stop_tokens, max_wait):
        start_offset = len(buf)
        end = min(deadline, time.monotonic() + max_wait)
        while time.monotonic() < end and not STOP_EVENT.is_set():
            r, _, _ = select.select([master], [], [], min(0.08, max(0.01, end - time.monotonic())))
            if r:
                try:
                    chunk = os.read(master, 65536)
                    if not chunk:
                        return None
                    buf.extend(chunk)
                    if stop_tokens:
                        recent_clean = strip_pty_ansi(bytes(buf[start_offset:]))
                        for tok in stop_tokens:
                            if tok in recent_clean:
                                return tok
                except OSError:
                    return None
        return None

    try:
        if STOP_EVENT.is_set():
            return None, "중단됨"
        hit = drain_until(("? for shortcuts", "Do you trust"), min(8.0, max(2.0, deadline - time.monotonic())))
        if STOP_EVENT.is_set():
            return None, "중단됨"
        if hit == "Do you trust":
            return None, "신뢰된 폴더 없음 (agy 1회 실행 필요)"
        if hit is None:
            clean = strip_pty_ansi(bytes(buf))
            if "not signed in" in clean.lower():
                return None, "로그인 필요"
            return None, "agy 시작 시간 초과"

        if deadline - time.monotonic() <= 0.5:
            return None, "agy /usage 시간 초과"
        time.sleep(0.2)
        if STOP_EVENT.is_set():
            return None, "중단됨"
        try:
            os.write(master, b"/usage\r")
        except OSError:
            return None, "agy 프로세스 종료됨"

        panel_hit = drain_until(
            ("Within each group", "Failed to load quota", "Unable to load quota"),
            max(0.0, deadline - time.monotonic()),
        )
        if STOP_EVENT.is_set():
            return None, "중단됨"
        if panel_hit is None:
            return None, "agy /usage 시간 초과"
        if panel_hit != "Within each group":
            return None, "agy 한도 조회 실패"
        # 마지막 줄(플랜 표시 등)이 마저 출력될 짧은 여유를 둔다.
        drain_until((), min(0.25, max(0.0, deadline - time.monotonic())))
        try:
            os.write(master, b"\x1b")
            time.sleep(0.08)
            os.write(master, b"\x04\x04")
        except OSError:
            pass
    finally:
        if proc is not None:
            try:
                os.killpg(proc.pid, signal.SIGTERM)
            except OSError:
                pass
            try:
                proc.wait(timeout=0.5)
            except subprocess.TimeoutExpired:
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except OSError:
                    pass
                try:
                    proc.wait(timeout=0.5)
                except subprocess.TimeoutExpired:
                    pass
            with ACTIVE_PGIDS_LOCK:
                ACTIVE_PGIDS.discard(proc.pid)
        try:
            os.close(master)
        except OSError:
            pass

    return strip_pty_ansi(bytes(buf)), None


def collect_agy(now, explicit=False):
    agy_bin = find_bin("agy", "AGY_BIN")
    if not agy_bin:
        app_exists = Path("/Applications/Antigravity.app").exists()
        if app_exists and (explicit or SHOW_UNSUPPORTED):
            return {
                "provider": "agy",
                "label": "AGY",
                "status": "unsupported",
                "source": "app",
                "error": "agy CLI 미설치 (앱만 설치됨)",
                "accounts": [],
            }
        if explicit:
            return {
                "provider": "agy",
                "label": "AGY",
                "status": "missing",
                "source": "none",
                "error": "미설치",
                "accounts": [],
            }
        return None

    clean, err = run_agy_usage_pty(agy_bin, TIMEOUT)
    if err:
        st = "auth_error" if "로그인" in err else "error"
        return {
            "provider": "agy",
            "label": "AGY",
            "status": "ok" if st == "auth_error" else "error",
            "source": "agy-usage",
            "error": None if st == "auth_error" else err,
            "accounts": [{
                "number": 1,
                "email": "",
                "alias": "현재 계정",
                "displayName": "현재 계정",
                "plan": "",
                "active": True,
                "status": "auth_error",
                "error": err,
                "fiveHour": None,
                "sevenDay": None,
                "scoped": [],
            }] if st == "auth_error" else [],
        }

    email, plan, accounts = parse_agy_usage_text(clean, now)
    if not accounts:
        if "not signed in" in clean.lower():
            return {
                "provider": "agy",
                "label": "AGY",
                "status": "ok",
                "source": "agy-usage",
                "error": None,
                "accounts": [{
                    "number": 1,
                    "email": "",
                    "alias": "현재 계정",
                    "displayName": "현재 계정",
                    "plan": "",
                    "active": True,
                    "status": "auth_error",
                    "error": "로그인 필요",
                    "fiveHour": None,
                    "sevenDay": None,
                    "scoped": [],
                }],
            }
        return {
            "provider": "agy",
            "label": "AGY",
            "status": "error",
            "source": "agy-usage",
            "error": "한도 화면 파싱 실패",
            "accounts": [],
        }

    return {
        "provider": "agy",
        "label": "AGY",
        "status": "ok",
        "source": "agy-usage",
        "error": None,
        "accounts": accounts,
    }


def kiro_db_path():
    override = (os.environ.get("KIRO_DB_PATH") or "").strip()
    if override:
        return Path(os.path.expanduser(override))
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / "kiro-cli" / "data.sqlite3"
    return Path(os.environ.get("XDG_DATA_HOME") or (Path.home() / ".local/share")) / "kiro-cli" / "data.sqlite3"


def format_kiro_plan(raw):
    if not raw:
        return ""
    text = str(raw).strip()
    norm = text.upper()
    title_map = {
        "KIRO PRO+": "Pro+",
        "KIRO PRO": "Pro",
        "KIRO POWER": "Power",
        "KIRO FREE": "Free",
        "KIRO PRO MAX": "Pro Max",
    }
    if norm in title_map:
        return title_map[norm]
    type_map = {
        "Q_DEVELOPER_STANDALONE_PRO_PLUS": "Pro+",
        "Q_DEVELOPER_STANDALONE_PRO": "Pro",
        "Q_DEVELOPER_STANDALONE_PRO_MAX": "Pro Max",
        "Q_DEVELOPER_STANDALONE_POWER": "Power",
        "Q_DEVELOPER_STANDALONE_FREE": "Free",
        "Q_DEVELOPER_STANDALONE_STUDENT": "Student",
    }
    if norm in type_map:
        return type_map[norm]
    if norm.startswith("KIRO "):
        return text[5:].strip().title()
    return text


def read_kiro_credentials(db_path):
    """kiro-cli SQLite DB에서 토큰과 프로필 ARN을 읽기 전용으로 읽는다."""
    conn = None
    try:
        db_uri = f"{Path(db_path).resolve().as_uri()}?mode=ro"
        conn = sqlite3.connect(db_uri, uri=True, timeout=2.0)
        token_data = None
        for key in ("kirocli:odic:token", "kirocli:social:token", "kirocli:external-idp:token"):
            row = conn.execute("SELECT value FROM auth_kv WHERE key = ?", (key,)).fetchone()
            if not row or not row[0]:
                continue
            try:
                obj = json.loads(row[0])
            except ValueError:
                continue
            if isinstance(obj, dict) and (obj.get("access_token") or obj.get("accessToken")):
                token_data = obj
                break

        if not token_data:
            return None

        access_token = token_data.get("access_token") or token_data.get("accessToken")
        expires_at = token_data.get("expires_at") or token_data.get("expiresAt")
        token_profile_arn = token_data.get("profile_arn") or token_data.get("profileArn") or ""

        state_arn = ""
        try:
            prof_row = conn.execute(
                "SELECT value FROM state WHERE key = 'api.codewhisperer.profile'"
            ).fetchone()
        except sqlite3.Error:
            prof_row = None
        if prof_row and prof_row[0]:
            try:
                prof_obj = json.loads(prof_row[0])
                if isinstance(prof_obj, dict):
                    state_arn = (prof_obj.get("arn") or "").strip()
            except ValueError:
                pass

        profile_arn = token_profile_arn or state_arn
        # IdC 토큰의 region은 SSO 리전(예: ap-northeast-2)이므로 Q API 리전은 profile_arn에서 뽑는다.
        region = "us-east-1"
        if profile_arn:
            parts = profile_arn.split(":")
            if len(parts) >= 4 and parts[3]:
                region = parts[3]

        return {
            "access_token": access_token,
            "expires_at": expires_at,
            "profile_arn": profile_arn,
            "region": region,
        }
    except (sqlite3.Error, OSError):
        return None
    finally:
        if conn is not None:
            try:
                conn.close()
            except sqlite3.Error:
                pass


def parse_kiro_usage_payload(payload, now):
    if not isinstance(payload, dict):
        return "", "", None
    email = ((payload.get("userInfo") or {}).get("email") or "").strip()
    sub_info = payload.get("subscriptionInfo") if isinstance(payload.get("subscriptionInfo"), dict) else {}
    plan = format_kiro_plan(sub_info.get("subscriptionTitle") or sub_info.get("type"))

    breakdown_list = payload.get("usageBreakdownList")
    item = None
    if isinstance(breakdown_list, list):
        for entry in breakdown_list:
            if isinstance(entry, dict) and entry.get("resourceType") == "CREDIT":
                item = entry
                break
        if item is None:
            for entry in breakdown_list:
                if isinstance(entry, dict):
                    item = entry
                    break
    if item is None and isinstance(payload.get("usageBreakdown"), dict):
        item = payload.get("usageBreakdown")

    monthly = None
    if isinstance(item, dict):
        used = item.get("currentUsageWithPrecision")
        if used is None:
            used = item.get("currentUsage")
        limit = item.get("usageLimitWithPrecision")
        if limit is None:
            limit = item.get("usageLimit")
        reset_ts = item.get("nextDateReset") or payload.get("nextDateReset")

        if limit is None or float(limit) <= 0:
            ft = item.get("freeTrialInfo")
            if isinstance(ft, dict) and (ft.get("freeTrialStatus") or "").upper() == "ACTIVE":
                ft_used = ft.get("currentUsageWithPrecision")
                if ft_used is None:
                    ft_used = ft.get("currentUsage")
                ft_limit = ft.get("usageLimitWithPrecision")
                if ft_limit is None:
                    ft_limit = ft.get("usageLimit")
                if ft_used is not None and ft_limit is not None and float(ft_limit) > 0:
                    used = ft_used
                    limit = ft_limit
                    reset_ts = ft.get("freeTrialExpiry") or reset_ts

        if used is not None and limit is not None and float(limit) > 0:
            used_f = float(used)
            limit_f = float(limit)
            monthly = normalize_window((used_f / limit_f) * 100.0, reset_ts, now)
            if monthly is not None:
                monthly["used"] = round(used_f, 2)
                monthly["limit"] = round(limit_f, 2)

    return email, plan, monthly


def kiro_auth_error_result(msg):
    return {
        "provider": "kiro",
        "label": "Kiro",
        "status": "ok",
        "source": "kiro-usage",
        "error": None,
        "accounts": [{
            "number": 1,
            "email": "",
            "alias": "",
            "displayName": "현재 계정",
            "plan": "",
            "active": True,
            "status": "auth_error",
            "error": msg,
            "fiveHour": None,
            "sevenDay": None,
            "monthly": None,
            "scoped": [],
        }],
    }


def collect_kiro(now, explicit=False):
    db_path = kiro_db_path()
    kiro_bin = find_bin("kiro-cli", "KIRO_BIN") or find_bin("kiro")
    if not db_path.is_file() and not kiro_bin:
        if explicit:
            return {
                "provider": "kiro",
                "label": "Kiro",
                "status": "missing",
                "source": "none",
                "error": "미설치",
                "accounts": [],
            }
        return None

    creds = read_kiro_credentials(db_path) if db_path.is_file() else None
    if not creds:
        if explicit or SHOW_UNSUPPORTED:
            return {
                "provider": "kiro",
                "label": "Kiro",
                "status": "unsupported",
                "source": "kiro-cli",
                "error": "로그인 정보 없음 (kiro-cli login 필요)",
                "accounts": [],
            }
        return None

    exp_dt = parse_ts(creds.get("expires_at"))
    if exp_dt is not None and exp_dt <= now:
        return kiro_auth_error_result("토큰 만료 (kiro-cli 실행 시 갱신)")

    params = {
        "origin": "CLI",
        "resourceType": "AGENTIC_REQUEST",
        "isEmailRequired": "true",
    }
    if creds.get("profile_arn"):
        params["profileArn"] = creds["profile_arn"]
    url = f"https://q.{creds['region']}.amazonaws.com/getUsageLimits?{urllib.parse.urlencode(params)}"

    payload, err, http_code = http_get_json(
        url,
        headers={
            "Authorization": f"Bearer {creds['access_token']}",
            "Accept": "application/json",
        },
        timeout=TIMEOUT,
    )
    if err:
        if http_code in (401, 403):
            return kiro_auth_error_result("토큰 만료 (kiro-cli 실행 시 갱신)")
        return {
            "provider": "kiro",
            "label": "Kiro",
            "status": "error",
            "source": "kiro-usage",
            "error": err,
            "accounts": [],
        }

    email, plan, monthly = parse_kiro_usage_payload(payload, now)
    acct = {
        "number": 1,
        "email": email,
        "alias": "",
        "plan": plan,
        "active": True,
        "status": "ok",
        "error": None,
        "fiveHour": None,
        "sevenDay": None,
        "monthly": monthly,
        "scoped": [],
    }
    if email:
        shorten_accounts([acct])
    else:
        acct["displayName"] = "현재 계정"
    return {
        "provider": "kiro",
        "label": "Kiro",
        "status": "ok",
        "source": "kiro-usage",
        "error": None,
        "accounts": [acct],
    }


COLLECTORS = {
    "claude": collect_claude,
    "codex": collect_codex,
    "agy": collect_agy,
    "kiro": collect_kiro,
}
AUTO_ORDER = ("claude", "codex", "agy", "kiro")


def parse_providers(raw):
    raw = (raw or "").strip()
    if not raw:
        return [], False
    tokens = [t.strip().lower() for t in raw.replace(",", " ").split() if t.strip()]
    if "auto" in tokens:
        return list(AUTO_ORDER), False
    selected = []
    for tok in tokens:
        if tok in ("claude-code", "claudecode"):
            tok = "claude"
        elif tok in ("antigravity",):
            tok = "agy"
        elif tok in ("kiro-cli",):
            tok = "kiro"
        if tok in COLLECTORS and tok not in selected:
            selected.append(tok)
    return selected, True


def collect_all(providers_raw, now):
    names, explicit = parse_providers(providers_raw)
    if not names:
        return []
    results_by_name = {}
    with ThreadPoolExecutor(max_workers=max(1, len(names))) as pool:
        futures = {name: pool.submit(COLLECTORS[name], now, explicit) for name in names}
        for name, fut in futures.items():
            try:
                res = fut.result()
            except Exception as e:
                res = {
                    "provider": name,
                    "label": name,
                    "status": "error",
                    "source": "internal",
                    "error": str(e)[:60],
                    "accounts": [],
                }
            if res is not None:
                results_by_name[name] = res
    return [results_by_name[n] for n in names if n in results_by_name]


def account_dot(acct):
    if acct["status"] == "stale":
        return DIM("·")
    if acct["status"] != "ok":
        return R("●")
    pcts = []
    for key in ("fiveHour", "sevenDay", "monthly"):
        win = acct.get(key)
        if win and not win.get("expired") and win.get("usedPct") is not None:
            pcts.append(win["usedPct"])
    if not pcts:
        return DIM("·")
    peak = max(pcts)
    if peak >= CRIT_PCT:
        return R("●")
    if peak >= WARN_PCT:
        return Y("●")
    return G("●")


def window_display_pct(win):
    if METRIC == "remaining":
        val = win.get("remainingPct")
        if val is None and win.get("usedPct") is not None:
            return max(0.0, min(100.0, round(100.0 - float(win["usedPct"]), 1)))
        return val
    return win.get("usedPct")


def fmt_count(value):
    val = float(value)
    if val >= 100 or abs(val - round(val)) < 0.05:
        return f"{int(round(val)):,}"
    return f"{val:,.1f}"


def format_windows(acct, now):
    if acct["status"] == "stale":
        return DIM(acct.get("error") or "갱신 대기")
    if acct["status"] != "ok":
        return R(acct.get("error") or "오류")
    parts = []
    five = acct.get("fiveHour")
    seven = acct.get("sevenDay")
    monthly = acct.get("monthly")
    if five and not five.get("expired"):
        rst = fmt_reset(five.get("resetsAt"), now)
        parts.append(f"5h {fmt_pct(window_display_pct(five))}" + (f" {DIM('(' + rst + ')')}" if rst else ""))
    if seven and not seven.get("expired"):
        rst = fmt_reset(seven.get("resetsAt"), now)
        parts.append(f"주간 {fmt_pct(window_display_pct(seven))}" + (f" {DIM('(' + rst + ')')}" if rst else ""))
    if monthly and not monthly.get("expired"):
        rst = fmt_reset(monthly.get("resetsAt"), now)
        label = f"월간 {fmt_pct(window_display_pct(monthly))}" + (f" {DIM('(' + rst + ')')}" if rst else "")
        used = monthly.get("used")
        limit = monthly.get("limit")
        if used is not None and limit is not None:
            if METRIC == "remaining":
                rem = max(0.0, float(limit) - float(used))
                label += f" {DIM(f'{fmt_count(rem)}/{fmt_count(limit)} 남음')}"
            else:
                label += f" {DIM(f'{fmt_count(used)}/{fmt_count(limit)}')}"
        parts.append(label)
    for sc in acct.get("scoped") or []:
        if sc.get("usedPct", 0) > 0:
            parts.append(DIM(f"{sc['name']} {fmt_pct(window_display_pct(sc))}"))
    return " · ".join(parts) if parts else DIM("한도 정보 없음")


def filter_accounts(accounts):
    """계정 표시 모드(ok / active / all)에 따라 보여 줄 목록과 숨긴 오류 수를 고른다."""
    ordered = sorted(accounts, key=lambda a: (not a.get("active", False), a.get("number", 0)))
    if ACCOUNT_MODE == "all":
        return ordered, 0
    if ACCOUNT_MODE == "active":
        return [a for a in ordered if a.get("active")], 0
    # ACCOUNT_MODE == "ok": 활성 계정(오류여도 표시) + 정상/갱신대기 계정, 나머지 오류 계정은 개수만 요약
    shown = [a for a in ordered if a.get("active") or a.get("status") in ("ok", "stale")]
    skipped_errors = sum(1 for a in ordered if not a.get("active") and a.get("status") not in ("ok", "stale"))
    return shown, skipped_errors


def apply_account_mode_to_results(results):
    """JSON 출력에서도 QUOTA_ACCOUNTS=active 설정을 일관되게 반영한다."""
    if ACCOUNT_MODE != "active":
        return results
    out = []
    for res in results:
        if res.get("accounts"):
            shown, _ = filter_accounts(res["accounts"])
            out.append({**res, "accounts": shown})
        else:
            out.append(res)
    return out


def acct_plain_text(name, plan, is_active):
    prefix = "*" if is_active else " "
    plan_str = f" ({plan})" if plan else ""
    badge = " [활성]" if is_active else ""
    return f"{prefix}{name}{plan_str}{badge}"


def _truncate_width(text, max_w):
    if max_w <= 0:
        return ""
    if width(text) <= max_w:
        return text
    if max_w == 1:
        return "…"
    out = text
    while out and width(out) > max_w - 1:
        out = out[:-1]
    return out + "…"


def format_acct_cell(name, plan, is_active, col_width):
    prefix = "*" if is_active else " "
    plan_str = f" ({plan})" if plan else ""
    badge = " [활성]" if is_active else ""
    name_disp = name
    body_budget = col_width - width(prefix) - width(badge)
    if width(name_disp) + width(plan_str) > body_budget:
        if body_budget - width(plan_str) >= 2:
            name_disp = _truncate_width(name_disp, body_budget - width(plan_str))
        else:
            name_budget = min(width(name_disp), max(2, body_budget // 2)) if body_budget >= 2 else body_budget
            name_disp = _truncate_width(name_disp, name_budget)
            rem = body_budget - width(name_disp)
            if plan and rem >= 5:
                plan_str = f" ({_truncate_width(plan, rem - 3)})"
            else:
                plan_str = ""
                name_disp = _truncate_width(name, body_budget)

    plain_len = width(f"{prefix}{name_disp}{plan_str}{badge}")
    gap = max(0, col_width - plain_len)
    if USE_COLOR and is_active:
        styled = f"{BOLD(prefix + name_disp)}{plan_str} {C('[활성]')}"
        return styled + " " * gap
    return f"{prefix}{name_disp}{plan_str}{badge}" + " " * gap


def grouped_provider_account_name(shown):
    email = ""
    plan = ""
    for acct in shown:
        if not email and acct.get("email"):
            email = acct["email"]
        if not plan and acct.get("plan"):
            plan = acct["plan"]
    if email:
        acct_name = email.split("@", 1)[0] if "@" in email else email
    else:
        acct_name = "현재 계정"
    return acct_name, plan


def render_lines(results, now, section_mode=False):
    lines = []
    metric_label = "남은 한도" if METRIC == "remaining" else "사용률"
    if section_mode:
        stamp = f"{metric_label} · {now.strftime('%H:%M')} 확인 · {interval_label(INTERVAL)}"
        lines.append(f"\n{BOLD(TITLE)}  {DIM('(' + stamp + ')')}")
    else:
        stamp = f"{now.strftime('%Y-%m-%d %H:%M:%S')} 갱신 · {interval_label(INTERVAL)} · {metric_label}"
        lines.append(f"{BOLD(TITLE)}  {DIM(stamp)}")
        lines.append("")

    if not results:
        lines.append(f"  {DIM('·')} 표시할 구독이 없습니다")
        return lines

    prepared = []
    cell_widths = []
    for res in results:
        st = res["status"]
        if st in ("error", "unsupported", "missing"):
            prepared.append((res, [], 0, False))
            continue
        all_accounts = res.get("accounts") or []
        shown, skipped_errors = filter_accounts(all_accounts)
        is_grouped = bool(shown) and all(a.get("group") for a in shown)
        if is_grouped:
            acct_name, plan = grouped_provider_account_name(shown)
            cell_widths.append(width(acct_plain_text(acct_name, plan, True)))
            for acct in shown:
                cell_widths.append(width(acct_plain_text(acct.get("displayName") or "default", "", False)))
        else:
            for acct in shown:
                show_active = bool(acct.get("active")) and res.get("source") != "sessions"
                cell_widths.append(width(acct_plain_text(acct.get("displayName") or "default", acct.get("plan") or "", show_active)))
        prepared.append((res, shown, skipped_errors, is_grouped))

    acct_col_width = max([24] + [min(36, w) for w in cell_widths])

    for res, shown, skipped_errors, is_grouped in prepared:
        label = res["label"]
        st = res["status"]
        if st == "error":
            lines.append(f"  {R('●')} {pad(label, 12)} {R('조회 실패: ' + (res.get('error') or ''))}")
            continue
        if st in ("unsupported", "missing"):
            lines.append(f"  {DIM('·')} {pad(label, 12)} {DIM(res.get('error') or '')}")
            continue

        if not shown:
            if ACCOUNT_MODE == "active":
                msg = "활성 계정 없음"
            elif skipped_errors:
                msg = f"인증 필요 {skipped_errors}개"
            else:
                msg = "등록된 계정 없음"
            dot = DIM("·") if ACCOUNT_MODE == "active" else Y("●")
            lines.append(f"  {dot} {pad(label, 12)} {DIM(msg)}")
            continue

        if is_grouped:
            acct_name, plan = grouped_provider_account_name(shown)
            lines.append(f"    {pad(label, 12)} {format_acct_cell(acct_name, plan, True, acct_col_width)}")
            for acct in shown:
                acct_col = pad(" " + (acct.get("displayName") or "default"), acct_col_width)
                win_col = format_windows(acct, now)
                lines.append(f"  {account_dot(acct)} {' ' * 12} {acct_col} {win_col}")
        else:
            for idx, acct in enumerate(shown):
                prov_col = pad(label, 12) if idx == 0 else " " * 12
                show_active = bool(acct.get("active")) and res.get("source") != "sessions"
                acct_col = format_acct_cell(
                    acct.get("displayName") or "default",
                    acct.get("plan") or "",
                    show_active,
                    acct_col_width,
                )
                win_col = format_windows(acct, now)
                lines.append(f"  {account_dot(acct)} {prov_col} {acct_col} {win_col}")

        if skipped_errors > 0:
            lines.append(f"    {' ' * 12}  {DIM(f'인증 만료/오류 계정 {skipped_errors}개 숨김')}")

    return lines


def show(frame):
    if sys.stdout.isatty():
        sys.stdout.write("\033[H\033[2J\033[3J")
    sys.stdout.write(frame)
    sys.stdout.flush()


def main():
    global USE_COLOR, LAST
    def on_term(signum, _frame):
        for s in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
            signal.signal(s, signal.SIG_IGN)
        STOP_EVENT.set()
        terminate_active_pgids(force=True)
        os._exit(128 + signum)
    signal.signal(signal.SIGTERM, on_term)
    signal.signal(signal.SIGHUP, on_term)
    signal.signal(signal.SIGINT, on_term)

    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--once", action="store_true")
    parser.add_argument("--section", action="store_true")
    parser.add_argument("--json", dest="as_json", action="store_true")
    parser.add_argument("--color", choices=("auto", "always", "never"), default="auto")
    args = parser.parse_args()

    if args.color == "always":
        USE_COLOR = True
    elif args.color == "never":
        USE_COLOR = False
    else:
        USE_COLOR = sys.stdout.isatty()

    providers_raw = os.environ.get("QUOTA_PROVIDERS")
    if providers_raw is None:
        providers_raw = "auto"

    if args.section and not providers_raw.strip():
        return

    if args.as_json:
        now = local_now()
        results = apply_account_mode_to_results(collect_all(providers_raw, now))
        payload = {
            "checkedAt": now.isoformat(),
            "intervalSeconds": INTERVAL,
            "metric": METRIC,
            "providers": results,
        }
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return

    if args.section or args.once:
        now = local_now()
        results = collect_all(providers_raw, now)
        text = "\n".join(render_lines(results, now, section_mode=args.section)) + "\n"
        sys.stdout.write(text)
        sys.stdout.flush()
        return

    resized = []
    signal.signal(signal.SIGWINCH, lambda *_: resized.append(1))
    try:
        while True:
            now = local_now()
            results = collect_all(providers_raw, now)
            LAST = "\n".join(render_lines(results, now, section_mode=False)) + "\n"
            show(LAST)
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
