#[cfg(unix)]
use std::ffi::CString;
use std::ffi::OsStr;
use std::fs;
#[cfg(unix)]
use std::fs::File;
#[cfg(unix)]
use std::io::{self, Read, Write};
#[cfg(unix)]
use std::os::fd::{AsRawFd, FromRawFd};
#[cfg(unix)]
use std::os::unix::ffi::OsStrExt;
#[cfg(unix)]
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
#[cfg(unix)]
use std::process::Stdio;
use std::sync::LazyLock;
#[cfg(unix)]
use std::thread;
use std::time::Duration;
#[cfg(unix)]
use std::time::Instant;

use chrono::{DateTime, FixedOffset, TimeDelta};
use regex::{Captures, Regex};
use rusqlite::{types::ValueRef, Connection, OpenFlags, OptionalExtension};
use serde_json::{json, Value};

use super::{http_get_json, normalize_window, quota_bin, result, shorten_accounts, Context};
#[cfg(unix)]
use crate::common::{augmented_path, stop_signal, wait_child};
use crate::common::{in_cwd, iso_time, parse_ts, py_str, truth, Config};

const AGY_SOURCE: &str = "agy-usage";
const AGY_LOGIN: &str = "로그인 필요";
#[cfg_attr(windows, allow(dead_code))]
const AGY_TIMEOUT: &str = "agy /usage 시간 초과";
const AGY_DONE: &str = "Within each group";
const CURRENT: &str = "현재 계정";
const KIRO_SOURCE: &str = "kiro-usage";
const KIRO_EXPIRED: &str = "토큰 만료 (kiro-cli 실행 시 갱신)";
pub(crate) const AGY_PTY_ARG0: &str = "herdr-statusboard agy pty";

static ANSI_FORWARD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\x1b\[(\d*)C").unwrap());
static ANSI_NEWLINE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\x1b\[(?:\d+(?:;\d+)?)?[Hf]|\x1b\[\d*B").unwrap());
static ANSI_STRIP: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Z0-9]|\x1b\[[><=][0-9;?]*[a-zA-Z]").unwrap()
});
static CONTROL_STRIP: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[\r\x00-\x08\x0b\x0c\x0e-\x1f]").unwrap());
static AGY_EMAIL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"Account:\s*(\S+@\S+)").unwrap());
static AGY_PLAN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\((Google AI [^)\n]+)\)").unwrap());
static AGY_GROUP: LazyLock<Regex> = LazyLock::new(|| {
    let token = r"[A-Z0-9/&+-]+(?:\.[A-Z0-9/&+-]+)*";
    Regex::new(&format!(
        r"(?m)(?:^|[^A-Z0-9/&+.-]| {{2,}})([A-Z](?:{token})?(?: {token})*)\s*\n[ \t]*Models within this group:"
    ))
    .unwrap()
});
static AGY_DISABLED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\bDisabled:").unwrap());
static AGY_PERCENT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(\d+(?:\.\d+)?)\s*%").unwrap());
static AGY_REFRESH: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)Refreshes in\s+(?:(\d+)d\s*)?(?:(\d+)h\s*)?(?:(\d+)m)?").unwrap()
});

pub(super) fn agy(ctx: &Context, explicit: bool) -> Option<Value> {
    let Some(binary) = quota_bin(ctx.cfg, "agy", "AGY_BIN") else {
        if Path::new("/Applications/Antigravity.app").exists() && (explicit || ctx.show_unsupported)
        {
            return Some(result(
                "agy",
                "AGY",
                "unsupported",
                "app",
                Some("agy CLI 미설치 (앱만 설치됨)"),
                vec![],
            ));
        }
        return explicit.then(|| result("agy", "AGY", "missing", "none", Some("미설치"), vec![]));
    };

    let (accounts, error) = match run_agy(ctx, &binary) {
        Ok(clean) => {
            let accounts = parse_agy_usage(&clean, ctx.now);
            if !accounts.is_empty() {
                (accounts, None)
            } else if clean.to_lowercase().contains("not signed in") {
                (vec![agy_auth_account(AGY_LOGIN)], None)
            } else {
                (vec![], Some("한도 화면 파싱 실패".to_owned()))
            }
        }
        Err(error) if error.contains("로그인") => (vec![agy_auth_account(&error)], None),
        Err(error) => (vec![], Some(error)),
    };
    let status = if error.is_some() { "error" } else { "ok" };
    Some(result(
        "agy",
        "AGY",
        status,
        AGY_SOURCE,
        error.as_deref(),
        accounts,
    ))
}

fn agy_auth_account(error: &str) -> Value {
    json!({
        "number": 1, "email": "", "alias": CURRENT, "displayName": CURRENT,
        "plan": "", "active": true, "status": "auth_error", "error": error,
        "fiveHour": null, "sevenDay": null, "scoped": [],
    })
}

#[cfg_attr(windows, allow(dead_code))]
fn agy_cwd(cfg: &Config) -> PathBuf {
    let override_path = cfg.get("QUOTA_AGY_CWD").trim();
    if !override_path.is_empty() {
        let path = in_cwd(cfg, &cfg.expand(override_path));
        if path.is_dir() {
            return path;
        }
    }
    let home = in_cwd(cfg, &cfg.home());
    let trusted_folders = fs::read(home.join(".gemini/trustedFolders.json"))
        .ok()
        .and_then(|data| serde_json::from_slice::<Value>(&data).ok());
    if let Some(folders) = trusted_folders.as_ref().and_then(Value::as_object) {
        let trusted =
            |value: &Value| matches!(value.as_str(), Some("TRUST_FOLDER" | "TRUST_PARENT"));
        if folders
            .get(home.to_string_lossy().as_ref())
            .is_some_and(trusted)
        {
            return home.to_path_buf();
        }
        if let Some((folder, _)) = folders
            .iter()
            .find(|(folder, value)| trusted(value) && in_cwd(cfg, Path::new(folder)).is_dir())
        {
            return in_cwd(cfg, Path::new(folder));
        }
    }
    home.to_path_buf()
}

/// AGY shows its limits only in an interactive terminal, which needs a Unix PTY here.
#[cfg(windows)]
fn run_agy(_ctx: &Context, _binary: &Path) -> Result<String, String> {
    Err("Windows에서는 AGY 한도를 읽지 못합니다".to_owned())
}

#[cfg(windows)]
pub(crate) fn exec_agy(_binary: Option<&OsStr>) -> i32 {
    1
}

#[cfg(unix)]
fn agy_pty() -> io::Result<(File, File)> {
    let mut master = -1;
    let mut slave = -1;
    let mut size = libc::winsize {
        ws_row: 50,
        ws_col: 140,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    // SAFETY: The outputs and window size live through openpty. On success both descriptors are owned here.
    unsafe {
        if libc::openpty(
            &mut master,
            &mut slave,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &raw mut size,
        ) < 0
        {
            return Err(io::Error::last_os_error());
        }
        let master = File::from_raw_fd(master);
        let slave = File::from_raw_fd(slave);
        for fd in [master.as_raw_fd(), slave.as_raw_fd()] {
            if libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) == -1 {
                return Err(io::Error::last_os_error());
            }
        }
        Ok((master, slave))
    }
}

#[cfg(unix)]
fn run_agy(ctx: &Context, binary: &Path) -> Result<String, String> {
    let (mut master, slave) = agy_pty().map_err(short_io_error)?;
    let launcher = std::env::current_exe().map_err(short_io_error)?;
    // An absolute program and no pre-exec callback let Rust use posix_spawn on macOS.
    let mut command = ctx.cfg.command(&launcher.to_string_lossy());
    command
        .arg0(AGY_PTY_ARG0)
        .arg(binary)
        .current_dir(agy_cwd(ctx.cfg))
        .env("PATH", augmented_path(ctx.cfg))
        .env("TERM", "xterm-256color")
        .stdin(Stdio::from(slave.try_clone().map_err(short_io_error)?))
        .stdout(Stdio::from(slave.try_clone().map_err(short_io_error)?))
        .stderr(Stdio::from(slave));
    let mut child = command.spawn().map_err(short_io_error)?;
    drop(command);

    let outcome = read_agy_usage(&mut master, ctx.timeout).map_err(str::to_owned);
    signal_agy(child.id(), libc::SIGTERM);
    if !wait_child(&mut child, Duration::from_millis(500)).unwrap_or(false) {
        signal_agy(child.id(), libc::SIGKILL);
        let _ = wait_child(&mut child, Duration::from_millis(500));
    }
    outcome
}

#[cfg(unix)]
pub(crate) fn exec_agy(binary: Option<&OsStr>) -> i32 {
    let Some(binary) = binary.and_then(|path| CString::new(path.as_bytes()).ok()) else {
        return 1;
    };
    let argv = [binary.as_ptr(), std::ptr::null()];
    // This is a fresh process. Opening the slave alone does not attach it on macOS.
    // SAFETY: stdin is the PTY slave and both pointers passed to execv remain valid.
    unsafe {
        if libc::setsid() < 0 || libc::ioctl(libc::STDIN_FILENO, libc::TIOCSCTTY as _, 0) < 0 {
            return 1;
        }
        // Keep the launcher disposition across execv, as the legacy interpreter did.
        if libc::signal(libc::SIGPIPE, libc::SIG_IGN) == libc::SIG_ERR {
            return 1;
        }
        libc::execv(binary.as_ptr(), argv.as_ptr());
    }
    1
}

#[cfg(unix)]
fn signal_agy(pid: u32, signal: i32) {
    // SAFETY: pid is the still-owned child's process ID. If the launcher has not called
    // setsid yet, the group does not exist and the signal must target the child directly.
    unsafe {
        let pid = pid as libc::pid_t;
        if libc::kill(-pid, signal) < 0
            && io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
        {
            libc::kill(pid, signal);
        }
    }
}

#[cfg(unix)]
fn short_io_error(error: io::Error) -> String {
    error.to_string().chars().take(60).collect()
}

#[cfg(unix)]
fn drain_until<'a>(
    master: &mut File,
    buffer: &mut Vec<u8>,
    end: Instant,
    tokens: &[&'a str],
) -> Option<&'a str> {
    let offset = buffer.len();
    let mut chunk = [0; 65536];
    while Instant::now() < end && stop_signal() == 0 {
        let wait_ms = end
            .saturating_duration_since(Instant::now())
            .as_millis()
            .clamp(10, 80);
        let mut fd = libc::pollfd {
            fd: master.as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        };
        // SAFETY: poll receives a live array containing one descriptor entry.
        if unsafe { libc::poll(&mut fd, 1, wait_ms as libc::c_int) } <= 0 {
            continue;
        }
        match master.read(&mut chunk) {
            Ok(0) => break,
            Ok(len) => buffer.extend_from_slice(&chunk[..len]),
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
        if !tokens.is_empty() {
            let clean = strip_pty_ansi(&buffer[offset..]);
            if let Some(token) = tokens.iter().find(|&&token| clean.contains(token)) {
                return Some(token);
            }
        }
    }
    None
}

#[cfg(unix)]
fn read_agy_usage(master: &mut File, timeout: u64) -> Result<String, &'static str> {
    let deadline = Instant::now() + Duration::from_secs(timeout.max(4));
    let now = Instant::now();
    let startup = deadline
        .saturating_duration_since(now)
        .clamp(Duration::from_secs(2), Duration::from_secs(8));
    let mut buffer = Vec::new();
    let ready = drain_until(
        master,
        &mut buffer,
        deadline.min(now + startup),
        &["? for shortcuts", "Do you trust"],
    );
    if stop_signal() != 0 {
        return Err("중단됨");
    }
    match ready {
        Some("Do you trust") => return Err("신뢰된 폴더 없음 (agy 1회 실행 필요)"),
        None if strip_pty_ansi(&buffer)
            .to_lowercase()
            .contains("not signed in") =>
        {
            return Err(AGY_LOGIN);
        }
        None => return Err("agy 시작 시간 초과"),
        Some(_) => {}
    }
    if deadline.saturating_duration_since(Instant::now()) <= Duration::from_millis(500) {
        return Err(AGY_TIMEOUT);
    }
    thread::sleep(Duration::from_millis(200));
    if stop_signal() != 0 {
        return Err("중단됨");
    }
    master
        .write_all(b"/usage\r")
        .map_err(|_| "agy 프로세스 종료됨")?;
    let hit = drain_until(
        master,
        &mut buffer,
        deadline,
        &[AGY_DONE, "Failed to load quota", "Unable to load quota"],
    );
    if stop_signal() != 0 {
        return Err("중단됨");
    }
    match hit {
        Some(AGY_DONE) => {}
        Some(_) => return Err("agy 한도 조회 실패"),
        None => return Err(AGY_TIMEOUT),
    }
    drain_until(
        master,
        &mut buffer,
        deadline.min(Instant::now() + Duration::from_millis(250)),
        &[],
    );
    if master.write_all(b"\x1b").is_ok() {
        thread::sleep(Duration::from_millis(80));
        let _ = master.write_all(b"\x04\x04");
    }
    Ok(strip_pty_ansi(&buffer))
}

#[cfg_attr(windows, allow(dead_code))]
fn strip_pty_ansi(bytes: &[u8]) -> String {
    let clean = String::from_utf8_lossy(bytes);
    let clean = ANSI_FORWARD.replace_all(&clean, |captures: &Captures<'_>| {
        " ".repeat(captures[1].parse().unwrap_or(1))
    });
    let clean = ANSI_NEWLINE.replace_all(&clean, "\n");
    let clean = ANSI_STRIP.replace_all(&clean, "");
    CONTROL_STRIP.replace_all(&clean, "").into_owned()
}

fn agy_group_label(group: &str) -> String {
    let group = group
        .strip_suffix(" MODELS")
        .unwrap_or(group)
        .replace(" AND ", "/");
    group
        .split('/')
        .map(|part| {
            part.split_whitespace()
                .map(|word| {
                    if word == "GPT" {
                        word.to_owned()
                    } else {
                        let mut word = word.to_ascii_lowercase();
                        word[..1].make_ascii_uppercase();
                        word
                    }
                })
                .collect::<Vec<_>>()
                .join(" ")
        })
        .collect::<Vec<_>>()
        .join("/")
}

fn agy_window(block: &str, heading: &str, other: &str, now: DateTime<FixedOffset>) -> Value {
    let Some((_, window)) = block.split_once(heading) else {
        return Value::Null;
    };
    let window = window
        .split_once(other)
        .map_or(window, |(window, _)| window);
    if AGY_DISABLED.is_match(window) {
        return Value::Null;
    }
    let Some(pct) = AGY_PERCENT
        .captures(window)
        .and_then(|captures| captures[1].parse::<f64>().ok())
    else {
        return Value::Null;
    };
    let reset = AGY_REFRESH.captures(window).and_then(|captures| {
        let unit = |i| {
            captures
                .get(i)
                .map_or(Some(0), |value| value.as_str().parse::<i64>().ok())
        };
        let days = TimeDelta::try_days(unit(1)?)?;
        let hours = TimeDelta::try_hours(unit(2)?)?;
        let minutes = TimeDelta::try_minutes(unit(3)?)?;
        let delta = days.checked_add(&hours)?.checked_add(&minutes)?;
        if delta.is_zero() {
            None
        } else {
            now.checked_add_signed(delta).map(iso_time)
        }
    });
    normalize_window(&json!((100.0 - pct).clamp(0.0, 100.0)), &json!(reset), now)
}

fn parse_agy_usage(clean: &str, now: DateTime<FixedOffset>) -> Vec<Value> {
    let end = clean.rfind(AGY_DONE).unwrap_or(clean.len());
    let panel = &clean[..end];
    let panel = &panel[panel.rfind("Models & Quota").unwrap_or(0)..];
    let email = AGY_EMAIL
        .captures(panel)
        .and_then(|captures| captures.get(1))
        .map_or("", |email| email.as_str().trim());
    let plan = AGY_PLAN
        .captures(clean)
        .and_then(|captures| captures.get(1))
        .map_or("", |plan| plan.as_str()[10..].trim());
    let groups: Vec<_> = AGY_GROUP.captures_iter(panel).collect();
    let mut accounts: Vec<(String, Value)> = Vec::new();
    for (index, captures) in groups.iter().enumerate() {
        let group = captures[1].trim();
        if group.len() < 3 {
            continue;
        }
        let start = captures.get(0).unwrap().end();
        let end = groups
            .get(index + 1)
            .map_or(panel.len(), |next| next.get(0).unwrap().start());
        let block = &panel[start..end];
        let weekly = "Weekly Limit Remaining";
        let five_hourly = "Five Hour Limit Remaining";
        let five_hour = agy_window(block, five_hourly, weekly, now);
        let seven_day = agy_window(block, weekly, five_hourly, now);
        if five_hour.is_null() && seven_day.is_null() {
            continue;
        }
        let key = group.split_whitespace().collect::<Vec<_>>().join(" ");
        let label = agy_group_label(&key);
        let index = accounts
            .iter()
            .position(|(name, _)| name == &key)
            .unwrap_or(accounts.len());
        let account = json!({
            "number": index + 1, "email": email, "alias": label, "displayName": label,
            "group": group, "plan": plan, "active": true, "status": "ok", "error": null,
            "fiveHour": five_hour, "sevenDay": seven_day, "scoped": [],
        });
        if let Some(entry) = accounts.get_mut(index) {
            entry.1 = account;
        } else {
            accounts.push((key, account));
        }
    }
    accounts.into_iter().map(|(_, account)| account).collect()
}

pub(super) fn kiro(ctx: &Context, explicit: bool) -> Option<Value> {
    let path = kiro_db_path(ctx.cfg);
    let has_cli = quota_bin(ctx.cfg, "kiro-cli", "KIRO_BIN")
        .or_else(|| quota_bin(ctx.cfg, "kiro", ""))
        .is_some();
    if !path.is_file() && !has_cli {
        return explicit.then(|| result("kiro", "Kiro", "missing", "none", Some("미설치"), vec![]));
    }
    let Some(credentials) = path
        .is_file()
        .then(|| read_kiro_credentials(&path))
        .flatten()
    else {
        return (explicit || ctx.show_unsupported).then(|| {
            result(
                "kiro",
                "Kiro",
                "unsupported",
                "kiro-cli",
                Some("로그인 정보 없음 (kiro-cli login 필요)"),
                vec![],
            )
        });
    };
    if parse_ts(&credentials.expires).is_some_and(|expires| expires <= ctx.now) {
        if !explicit && !has_cli && ctx.cfg.get("KIRO_DB_PATH").trim().is_empty() {
            return None;
        }
        return Some(kiro_auth_error());
    }

    let region = credentials
        .profile
        .split(':')
        .nth(3)
        .filter(|region| !region.is_empty())
        .unwrap_or("us-east-1");
    let url = format!("https://q.{region}.amazonaws.com/getUsageLimits");
    let mut url = match reqwest::Url::parse(&url) {
        Ok(url) => url,
        Err(error) => {
            return Some(result(
                "kiro",
                "Kiro",
                "error",
                KIRO_SOURCE,
                Some(&error.to_string()),
                vec![],
            ));
        }
    };
    url.query_pairs_mut().extend_pairs([
        ("origin", "CLI"),
        ("resourceType", "AGENTIC_REQUEST"),
        ("isEmailRequired", "true"),
    ]);
    if !credentials.profile.is_empty() {
        url.query_pairs_mut()
            .append_pair("profileArn", &credentials.profile);
    }
    let authorization = format!("Bearer {}", credentials.access_token);
    let headers = [
        ("Authorization", authorization.as_str()),
        ("Accept", "application/json"),
    ];
    let payload = match http_get_json(url.as_str(), &headers, ctx.timeout as f64) {
        Ok(payload) => payload,
        Err((_, Some(401 | 403))) => return Some(kiro_auth_error()),
        Err((message, _)) => {
            return Some(result(
                "kiro",
                "Kiro",
                "error",
                KIRO_SOURCE,
                Some(&message),
                vec![],
            ));
        }
    };
    let email = payload["userInfo"]["email"]
        .as_str()
        .unwrap_or_default()
        .trim();
    let info = &payload["subscriptionInfo"];
    let plan = kiro_plan(nonempty_or(&info["subscriptionTitle"], &info["type"]));
    let monthly = kiro_monthly(&payload, ctx.now);
    let mut account = json!({
        "number": 1, "email": email, "alias": "", "plan": plan, "active": true,
        "status": "ok", "error": null, "fiveHour": null, "sevenDay": null, "monthly": monthly,
        "scoped": [],
    });
    if email.is_empty() {
        account["displayName"] = json!(CURRENT);
    } else {
        shorten_accounts(std::slice::from_mut(&mut account));
    }
    Some(result(
        "kiro",
        "Kiro",
        "ok",
        KIRO_SOURCE,
        None,
        vec![account],
    ))
}

fn kiro_auth_error() -> Value {
    result(
        "kiro",
        "Kiro",
        "ok",
        KIRO_SOURCE,
        None,
        vec![json!({
            "number": 1, "email": "", "alias": "", "displayName": CURRENT,
            "plan": "", "active": true, "status": "auth_error", "error": KIRO_EXPIRED,
            "fiveHour": null, "sevenDay": null, "monthly": null, "scoped": [],
        })],
    )
}

fn kiro_db_path(cfg: &Config) -> PathBuf {
    let override_path = cfg.get("KIRO_DB_PATH").trim();
    if !override_path.is_empty() {
        return in_cwd(cfg, &cfg.expand(override_path));
    }
    let directory = if cfg!(target_os = "macos") {
        cfg.home().join("Library/Application Support")
    } else {
        let data_home = cfg.get("XDG_DATA_HOME");
        if data_home.is_empty() {
            cfg.home().join(".local/share")
        } else {
            PathBuf::from(data_home)
        }
    };
    in_cwd(cfg, &directory.join("kiro-cli/data.sqlite3"))
}

struct KiroCredentials {
    access_token: String,
    expires: Value,
    profile: String,
}

fn read_kiro_credentials(path: &Path) -> Option<KiroCredentials> {
    let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).ok()?;
    conn.busy_timeout(Duration::from_secs(2)).ok()?;
    let mut lookup = conn
        .prepare("SELECT value FROM auth_kv WHERE key = ?")
        .ok()?;
    for key in [
        "kirocli:odic:token",
        "kirocli:social:token",
        "kirocli:external-idp:token",
    ] {
        let Some(token) = lookup
            .query_row([key], sqlite_json)
            .optional()
            .ok()?
            .flatten()
        else {
            continue;
        };
        let access = nonempty_or(&token["access_token"], &token["accessToken"]);
        if !truth(access) {
            continue;
        }
        let expires = nonempty_or(&token["expires_at"], &token["expiresAt"]).clone();
        let mut profile = nonempty_or(&token["profile_arn"], &token["profileArn"])
            .as_str()
            .unwrap_or_default()
            .to_owned();
        if profile.is_empty() {
            profile = conn
                .query_row(
                    "SELECT value FROM state WHERE key = 'api.codewhisperer.profile'",
                    [],
                    sqlite_json,
                )
                .ok()
                .flatten()
                .and_then(|value| value["arn"].as_str().map(|arn| arn.trim().to_owned()))
                .unwrap_or_default();
        }
        return Some(KiroCredentials {
            access_token: py_str(access),
            expires,
            profile,
        });
    }
    None
}

fn sqlite_json(row: &rusqlite::Row<'_>) -> rusqlite::Result<Option<Value>> {
    Ok(match row.get_ref(0)? {
        ValueRef::Text(raw) | ValueRef::Blob(raw) => serde_json::from_slice(raw).ok(),
        _ => None,
    })
}

fn nonempty_or<'a>(first: &'a Value, fallback: &'a Value) -> &'a Value {
    if truth(first) {
        first
    } else {
        fallback
    }
}

fn kiro_plan(raw: &Value) -> String {
    if !truth(raw) {
        return String::new();
    }
    let text = py_str(raw);
    let cleaned = text.trim();
    match cleaned.to_uppercase().as_str() {
        "KIRO PRO+" | "Q_DEVELOPER_STANDALONE_PRO_PLUS" => "Pro+".to_owned(),
        "KIRO PRO" | "Q_DEVELOPER_STANDALONE_PRO" => "Pro".to_owned(),
        "KIRO POWER" | "Q_DEVELOPER_STANDALONE_POWER" => "Power".to_owned(),
        "KIRO FREE" | "Q_DEVELOPER_STANDALONE_FREE" => "Free".to_owned(),
        "KIRO PRO MAX" | "Q_DEVELOPER_STANDALONE_PRO_MAX" => "Pro Max".to_owned(),
        "Q_DEVELOPER_STANDALONE_STUDENT" => "Student".to_owned(),
        value if value.starts_with("KIRO ") => title_case(cleaned[5..].trim()),
        _ => cleaned.to_owned(),
    }
}

fn title_case(text: &str) -> String {
    let mut titled = String::new();
    let mut previous_cased = false;
    for ch in text.chars() {
        if previous_cased {
            titled.extend(ch.to_lowercase());
        } else {
            titled.extend(ch.to_uppercase());
        }
        previous_cased = ch.is_lowercase() || ch.is_uppercase();
    }
    titled
}

fn usage_number(item: &Value, precise: &str, standard: &str) -> Option<f64> {
    let value = item
        .get(precise)
        .filter(|value| !value.is_null())
        .unwrap_or(&item[standard]);
    value
        .as_f64()
        .or_else(|| value.as_str().and_then(|number| number.trim().parse().ok()))
        .or_else(|| value.as_bool().map(|number| f64::from(u8::from(number))))
}

fn kiro_monthly(payload: &Value, now: DateTime<FixedOffset>) -> Value {
    let item = payload["usageBreakdownList"]
        .as_array()
        .and_then(|entries| {
            entries
                .iter()
                .find(|item| item["resourceType"] == "CREDIT")
                .or_else(|| entries.iter().find(|item| item.is_object()))
        })
        .unwrap_or(&payload["usageBreakdown"]);
    let mut used = usage_number(item, "currentUsageWithPrecision", "currentUsage");
    let mut limit = usage_number(item, "usageLimitWithPrecision", "usageLimit");
    let mut reset = nonempty_or(&item["nextDateReset"], &payload["nextDateReset"]);
    if limit.is_none_or(|limit| limit <= 0.0) {
        let trial = &item["freeTrialInfo"];
        if trial["freeTrialStatus"]
            .as_str()
            .is_some_and(|status| status.eq_ignore_ascii_case("ACTIVE"))
        {
            let trial_used = usage_number(trial, "currentUsageWithPrecision", "currentUsage");
            let trial_limit = usage_number(trial, "usageLimitWithPrecision", "usageLimit");
            if trial_used.is_some() && trial_limit.is_some_and(|limit| limit > 0.0) {
                used = trial_used;
                limit = trial_limit;
                reset = nonempty_or(&trial["freeTrialExpiry"], reset);
            }
        }
    }
    let (Some(used), Some(limit)) = (used, limit.filter(|limit| *limit > 0.0)) else {
        return Value::Null;
    };
    let pct = (used / limit * 100.0).clamp(0.0, 100.0);
    let mut monthly = normalize_window(&json!(pct), reset, now);
    if !monthly.is_null() {
        monthly["used"] = json!(format!("{used:.2}").parse::<f64>().unwrap_or(used));
        monthly["limit"] = json!(format!("{limit:.2}").parse::<f64>().unwrap_or(limit));
    }
    monthly
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::FixedOffset;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static SEQ: AtomicUsize = AtomicUsize::new(0);

    fn make_expired_kiro_db(path: &Path) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("create db dir");
        }
        let conn = Connection::open(path).expect("open sqlite");
        conn.execute(
            "CREATE TABLE auth_kv (key TEXT PRIMARY KEY, value TEXT)",
            [],
        )
        .expect("create table");
        conn.execute(
            "INSERT INTO auth_kv (key, value) VALUES (?1, ?2)",
            [
                "kirocli:odic:token",
                r#"{"access_token":"tok","expires_at":"2020-01-01T00:00:00Z"}"#,
            ],
        )
        .expect("insert token");
    }

    fn base_cfg() -> (PathBuf, Config) {
        let id = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("hsb-kiro-test-{}-{id}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("temp dir");
        let mut cfg = Config::current();
        cfg.set("HOME", &dir.to_string_lossy());
        cfg.set("XDG_DATA_HOME", &dir.join(".local/share").to_string_lossy());
        cfg.set("PATH", "/nonexistent");
        cfg.set("KIRO_BIN", "");
        cfg.set("KIRO_DB_PATH", "");
        (dir, cfg)
    }

    fn make_ctx(cfg: &Config) -> Context<'_> {
        let tz = FixedOffset::east_opt(9 * 3600).unwrap();
        let now = DateTime::parse_from_rfc3339("2026-12-19T09:00:00+09:00")
            .unwrap()
            .with_timezone(&tz);
        Context {
            cfg,
            now,
            timeout: 5,
            stale_min: 30,
            show_unsupported: false,
            account_mode: "ok",
        }
    }

    #[test]
    fn auto_hides_expired_kiro_when_cli_missing() {
        let (dir, cfg) = base_cfg();
        let db = kiro_db_path(&cfg);
        make_expired_kiro_db(&db);
        let ctx = make_ctx(&cfg);
        assert!(kiro(&ctx, false).is_none());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn explicit_reports_expired_kiro_even_when_cli_missing() {
        let (dir, cfg) = base_cfg();
        let db = kiro_db_path(&cfg);
        make_expired_kiro_db(&db);
        let ctx = make_ctx(&cfg);
        let out = kiro(&ctx, true).expect("explicit kiro result");
        assert_eq!(out["accounts"][0]["status"], "auth_error");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn override_db_path_still_reports_expired_kiro_in_auto() {
        let (dir, mut cfg) = base_cfg();
        let db = dir.join("custom-kiro.sqlite3");
        make_expired_kiro_db(&db);
        cfg.set("KIRO_DB_PATH", &db.to_string_lossy());
        let ctx = make_ctx(&cfg);
        let out = kiro(&ctx, false).expect("override db result");
        assert_eq!(out["accounts"][0]["status"], "auth_error");
        let _ = fs::remove_dir_all(&dir);
    }
}
