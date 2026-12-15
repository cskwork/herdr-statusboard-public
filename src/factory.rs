use crate::common::{
    color, in_cwd, install_signals, items, local_time, pad, parse_ts, py_int, py_io_error,
    py_json_error, py_repr, py_str, refresh, show, stop_signal, truth, Config, Exit, Result,
};
use chrono::{DateTime, FixedOffset};
use serde_json::Value;
#[cfg(unix)]
use std::ffi::{CStr, CString};
use std::fs;
use std::io::{self, IsTerminal};
#[cfg(unix)]
use std::mem::MaybeUninit;
#[cfg(unix)]
use std::os::unix::ffi::OsStrExt;
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

const TURNS: [(&str, &str, &str); 4] = [
    ("you", "내 차례", "33"),
    ("blocked", "막힘", "31"),
    ("agent", "에이전트 작업 중", "32"),
    ("others", "기획·QA 답 대기", "2"),
];

struct Board<'a> {
    cfg: &'a Config,
    title: &'a str,
    schedule: &'a str,
    health_title: &'a str,
    interval: u64,
    stale_min: u64,
    runs: usize,
    tty: bool,
    timezone: FixedOffset,
}

impl Board<'_> {
    fn mark(&self, value: &Value, yellow_fallback: bool) -> String {
        let (code, symbol) = match value.as_str() {
            Some("ok" | "running" | "succeeded") => ("32", "●"),
            Some("idle") => ("2", "●"),
            Some("held" | "warn") => ("33", "●"),
            Some("off" | "bad" | "error" | "fail" | "failed") => ("31", "●"),
            _ if yellow_fallback => ("33", "●"),
            _ => ("2", "·"),
        };
        color(self.tty, code, symbol)
    }

    fn draw(&self) -> String {
        let now = local_time().with_timezone(&self.timezone);
        let mut lines = vec![
            format!(
                "{}  {}",
                color(self.tty, "1", self.title),
                color(
                    self.tty,
                    "2",
                    format!(
                        "{} 갱신 · {}초마다",
                        now.format("%Y-%m-%d %H:%M:%S"),
                        self.interval
                    )
                )
            ),
            String::new(),
        ];
        self.factory(now, &mut lines);
        if !self.schedule.is_empty() {
            lines.push(String::new());
            self.schedules(&mut lines);
        }
        lines.push(String::new());
        lines.join("\n")
    }

    fn factory(&self, now: DateTime<FixedOffset>, out: &mut Vec<String>) {
        let path = expand_user(self.cfg, self.cfg.get("FACTORY_FEED"));
        let path = normalize_feed_path(&path);
        let feed = match fs::read(in_cwd(self.cfg, &path)) {
            Ok(bytes) => json(&bytes),
            Err(error) => Err(py_io_error(&error, &path)),
        };
        let feed = match feed {
            Ok(feed) => feed,
            Err(error) => {
                out.push(color(
                    self.tty,
                    "31",
                    format!("● 공장 피드를 읽지 못함: {} ({error})", path.display()),
                ));
                return;
            }
        };

        let status = &feed["status"];
        let state = &status["state"];
        let text = fallback(&status["text"], state);
        let text = if truth(text) {
            py_str(text)
        } else {
            "알 수 없음".to_owned()
        };
        let lanes = &status["lanes"];
        let generated = &feed["generatedAt"];
        let stale = parse_factory_ts(generated).is_none_or(|time| {
            i128::from((now - time).num_microseconds().unwrap_or(i64::MAX))
                > i128::from(self.stale_min) * 60_000_000
        });
        let gen_text = format!("피드 {}", self.hm(generated, "%H:%M"));
        let gen_text = if stale {
            color(self.tty, "31", format!("{gen_text} (오래됨)"))
        } else {
            color(self.tty, "2", gen_text)
        };
        out.push(format!(
            "{} {}  레인 {}/{}  ·  다음 tick {}  ·  {gen_text}",
            self.mark(state, true),
            color(self.tty, "1", text),
            lanes.get("busy").map_or_else(|| "?".to_owned(), py_str),
            lanes.get("total").map_or_else(|| "?".to_owned(), py_str),
            self.hm(&status["nextRunAt"], "%H:%M"),
        ));

        for alert in items(&feed["alerts"]) {
            let code = match alert["level"].as_str() {
                Some("bad" | "error") => "31",
                _ => "33",
            };
            out.push(format!(
                "  {} {} {}",
                color(self.tty, code, "!"),
                py_str(&alert["text"]),
                color(self.tty, "2", format!("· {}", ago(&alert["since"], now))),
            ));
        }

        if let Some(items) = feed["items"].as_object() {
            for (turn, title, code) in TURNS {
                let mut rows: Vec<_> = items
                    .iter()
                    .filter(|(_, item)| item["turn"].as_str() == Some(turn))
                    .collect();
                rows.sort_by(|(_, a), (_, b)| {
                    let a = a["updatedAt"].as_str().unwrap_or_default();
                    let b = b["updatedAt"].as_str().unwrap_or_default();
                    b.cmp(a)
                });
                if rows.is_empty() {
                    continue;
                }
                out.push(String::new());
                out.push(color(
                    self.tty,
                    "1",
                    color(self.tty, code, format!("{title} {}", rows.len())),
                ));
                for (key, row) in rows {
                    let mut detail = text_or(&row["waitingText"], "");
                    if truth(&row["nextStep"]) {
                        if !detail.is_empty() {
                            detail.push(' ');
                        }
                        detail.push_str("→ ");
                        detail.push_str(&py_str(&row["nextStep"]));
                    }
                    out.push(format!(
                        "  {} {} {} {} {}",
                        pad(key, 9),
                        pad_value(&row["chip"], 6),
                        pad_value(&row["service"], 17),
                        pad(&detail, 24),
                        color(self.tty, "2", ago(&row["updatedAt"], now)),
                    ));
                }
            }
            let other: Vec<_> = items
                .iter()
                .filter(|(_, item)| {
                    !TURNS
                        .iter()
                        .any(|(turn, _, _)| item["turn"].as_str() == Some(*turn))
                })
                .map(|(key, _)| key.as_str())
                .collect();
            if !other.is_empty() {
                out.push(color(
                    self.tty,
                    "2",
                    format!("  기타 {}: {}", other.len(), other.join(", ")),
                ));
            }
        }

        if let Some(watch) = items(&feed["health"])
            .iter()
            .find(|entry| entry["title"].as_str() == Some(self.health_title))
        {
            let health: Vec<_> = items(&watch["rows"])
                .iter()
                .map(|row| {
                    let level = &row["level"];
                    format!(
                        "{} {} {}",
                        self.mark(level, truth(level)),
                        py_str(&row["label"]),
                        color(self.tty, "2", text_or(&row["value"], "")),
                    )
                })
                .collect();
            out.push(String::new());
            out.push(format!(
                "{}{}",
                color(self.tty, "1", format!("{}  ", self.health_title)),
                health.join("   "),
            ));
        }

        let runs = items(&feed["runs"]);
        let runs = &runs[runs.len().saturating_sub(self.runs)..];
        if !runs.is_empty() {
            out.push(String::new());
            out.push(color(self.tty, "1", format!("최근 실행 {}건", runs.len())));
            for run in runs.iter().rev() {
                let outcome = &run["outcome"];
                let cost = &run["costUsd"];
                let amount = cost
                    .as_f64()
                    .or_else(|| cost.as_bool().map(u8::from).map(f64::from));
                let cost = amount.map_or_else(String::new, |value| format!("${value:.2}"));
                out.push(format!(
                    "  {} {} {} {} {} {}",
                    self.mark(outcome, false),
                    pad(&self.hm(&run["startedAt"], "%m-%d %H:%M"), 11),
                    pad(&text_or(&run["key"], "-"), 10),
                    pad_value(&run["label"], 13),
                    pad_value(outcome, 8),
                    color(self.tty, "2", cost),
                ));
            }
        }
    }

    fn read_schedules(&self) -> std::result::Result<Value, String> {
        let mut args = split_schedule(self.schedule)?;
        for arg in &mut args {
            if arg.starts_with('~') {
                *arg = expand_user(self.cfg, arg).to_string_lossy().into_owned();
            }
        }
        args.extend(["ls".to_owned(), "--json".to_owned()]);
        let capture = crate::common::limited(
            self.cfg.command(&args[0]).args(&args[1..]),
            Some(Duration::from_secs(20)),
            false,
            Duration::ZERO,
        )
        .map_err(|error| py_io_error(&error, Path::new(&args[0])))?;
        if capture.timed_out {
            let command = args
                .iter()
                .map(|arg| py_repr(arg))
                .collect::<Vec<_>>()
                .join(", ");
            return Err(format!("Command '[{command}]' timed out after 20 seconds"));
        }
        json(&capture.stdout)
    }

    fn schedules(&self, out: &mut Vec<String>) {
        let schedule = match self.read_schedules() {
            Ok(schedule) => schedule,
            Err(error) => {
                out.push(color(
                    self.tty,
                    "31",
                    format!("● 예약 목록을 읽지 못함 ({error})"),
                ));
                return;
            }
        };
        let jobs = items(&schedule);
        let mut problems = Vec::new();
        let mut bad = 0;
        for job in jobs {
            let name = py_str(fallback(&job["name"], &job["id"]));
            let last = &job["last"];
            if truth(&job["paused"]) {
                problems.push(format!("  {} {name} 일시정지", color(self.tty, "33", "●"),));
            } else if !truth(&job["loaded"]) {
                problems.push(format!(
                    "  {} {name} launchd 미등록",
                    color(self.tty, "31", "●"),
                ));
            } else if last["status"].as_str() == Some("failed") {
                problems.push(format!(
                    "  {} {name} 실패 {}",
                    color(self.tty, "31", "●"),
                    color(
                        self.tty,
                        "2",
                        self.hm(
                            fallback(&last["endedAt"], &last["startedAt"]),
                            "%m-%d %H:%M"
                        ),
                    ),
                ));
                if let Some(line) = last["lastLine"].as_str().filter(|line| !line.is_empty()) {
                    problems.push(format!(
                        "      {}",
                        color(self.tty, "2", line.chars().take(70).collect::<String>()),
                    ));
                }
            } else {
                continue;
            }
            bad += 1;
        }
        let head = color(self.tty, "1", format!("예약 {}개", jobs.len()));
        if problems.is_empty() {
            out.push(format!("{head}  {} 모두 정상", color(self.tty, "32", "●")));
        } else {
            out.push(format!(
                "{head}  {}",
                color(self.tty, "31", format!("문제 {bad}건")),
            ));
            out.append(&mut problems);
        }
    }

    fn hm(&self, value: &Value, format: &str) -> String {
        parse_factory_ts(value).map_or_else(
            || "-".to_owned(),
            |time| {
                time.with_timezone(&self.timezone)
                    .format(format)
                    .to_string()
            },
        )
    }
}

fn fallback<'a>(value: &'a Value, alternate: &'a Value) -> &'a Value {
    if truth(value) {
        value
    } else {
        alternate
    }
}

fn normalize_feed_path(path: &Path) -> PathBuf {
    let normalized: PathBuf = path
        .components()
        .filter(|part| *part != Component::CurDir)
        .collect();
    let raw = path.as_os_str().as_encoded_bytes();
    if raw.starts_with(b"//") && !raw.starts_with(b"///") {
        let mut absolute = std::ffi::OsString::from("/");
        absolute.push(normalized);
        PathBuf::from(absolute)
    } else if normalized.as_os_str().is_empty() {
        PathBuf::from(".")
    } else {
        normalized
    }
}

/// Windows: only `~` (this user's home) expands; `~name` stays as it is.
#[cfg(windows)]
fn expand_user(cfg: &Config, path: &str) -> PathBuf {
    if path == "~" {
        return cfg.home();
    }
    match path.strip_prefix("~/").or_else(|| path.strip_prefix("~\\")) {
        Some(rest) => cfg.home().join(rest),
        None => PathBuf::from(path),
    }
}

#[cfg(unix)]
fn expand_user(cfg: &Config, path: &str) -> PathBuf {
    let Some(tail) = path.strip_prefix('~') else {
        return PathBuf::from(path);
    };
    let user = tail.split('/').next().unwrap_or_default();
    let suffix = &tail[user.len()..];
    if user.is_empty() && cfg.or("HOME", "\0") != "\0" {
        return append_home(cfg.home().as_os_str().as_bytes(), suffix);
    }
    let Ok(user) = CString::new(user) else {
        return PathBuf::from(path);
    };
    let mut buffer = vec![0; 16_384];
    let mut account = MaybeUninit::uninit();
    let mut result = std::ptr::null_mut();
    // SAFETY: the lookup writes into account and buffer, which live through use of pw_dir.
    unsafe {
        let status = if user.as_bytes().is_empty() {
            libc::getpwuid_r(
                libc::getuid(),
                account.as_mut_ptr(),
                buffer.as_mut_ptr(),
                buffer.len(),
                &mut result,
            )
        } else {
            libc::getpwnam_r(
                user.as_ptr(),
                account.as_mut_ptr(),
                buffer.as_mut_ptr(),
                buffer.len(),
                &mut result,
            )
        };
        if status == 0 && !result.is_null() && !(*result).pw_dir.is_null() {
            let home = CStr::from_ptr((*result).pw_dir).to_bytes();
            return append_home(home, suffix);
        }
    }
    PathBuf::from(path)
}

#[cfg(unix)]
fn append_home(home: &[u8], suffix: &str) -> PathBuf {
    let end = home
        .iter()
        .rposition(|&byte| byte != b'/')
        .map_or(0, |i| i + 1);
    let mut path = home[..end].to_vec();
    path.extend_from_slice(suffix.as_bytes());
    if path.is_empty() {
        path.push(b'/');
    }
    PathBuf::from(std::ffi::OsStr::from_bytes(&path))
}

fn text_or(value: &Value, alternate: &str) -> String {
    if truth(value) {
        py_str(value)
    } else {
        alternate.to_owned()
    }
}

fn pad_value(value: &Value, size: usize) -> String {
    if value.is_null() {
        " ".repeat(size)
    } else {
        pad(&py_str(value), size)
    }
}

fn parse_factory_ts(value: &Value) -> Option<DateTime<FixedOffset>> {
    let text = value.as_str()?;
    if text.trim() != text || text.ends_with('z') {
        return None;
    }
    parse_ts(value)
}

fn ago(value: &Value, now: DateTime<FixedOffset>) -> String {
    let Some(time) = parse_factory_ts(value) else {
        return "-".to_owned();
    };
    let min = (now - time)
        .num_microseconds()
        .unwrap_or_default()
        .div_euclid(60_000_000);
    match min {
        1440.. => format!("{}일 전", min / 1440),
        60..=1439 => format!("{}시간 전", min / 60),
        _ => format!("{min}분 전"),
    }
}

fn split_schedule(source: &str) -> std::result::Result<Vec<String>, String> {
    let mut args = Vec::new();
    let mut input = source.chars().peekable();
    let whitespace = |ch: &char| matches!(ch, ' ' | '\t' | '\n' | '\r');
    loop {
        while input.next_if(whitespace).is_some() {}
        if input.peek().is_none() {
            break;
        }
        let mut arg = String::new();
        let mut quote = None;
        while let Some(ch) = input.next() {
            if whitespace(&ch) && quote.is_none() {
                break;
            }
            if quote == Some(ch) {
                quote = None;
            } else if matches!(ch, '\'' | '"') && quote.is_none() {
                quote = Some(ch);
            } else if ch == '\\' && quote != Some('\'') {
                let escaped = input.next().ok_or("No escaped character")?;
                if quote.is_some() && !matches!(escaped, '\\' | '"') {
                    arg.push('\\');
                }
                arg.push(escaped);
            } else {
                arg.push(ch);
            }
        }
        if quote.is_some() {
            return Err("No closing quotation".to_owned());
        }
        args.push(arg);
    }
    Ok(args)
}

fn json(bytes: &[u8]) -> std::result::Result<Value, String> {
    let text = std::str::from_utf8(bytes).map_err(|error| {
        let index = error.valid_up_to();
        let byte = bytes[index];
        let (length, reason) = match error.error_len() {
            None => (bytes.len() - index, "unexpected end of data"),
            Some(n) if (0xc2..=0xf4).contains(&byte) => (n, "invalid continuation byte"),
            Some(n) => (n, "invalid start byte"),
        };
        let bad_bytes = if length == 1 {
            format!("byte 0x{byte:02x} in position {index}")
        } else {
            format!("bytes in position {index}-{}", index + length - 1)
        };
        format!("'utf-8' codec can't decode {bad_bytes}: {reason}")
    })?;
    if text.starts_with('\u{feff}') {
        return Err(
            "Unexpected UTF-8 BOM (decode using utf-8-sig): line 1 column 1 (char 0)".to_owned(),
        );
    }
    let text = text.replace("\r\n", "\n").replace('\r', "\n");
    serde_json::from_str(&text).map_err(|error| py_json_error(&text, &error))
}

pub fn run(cfg: &Config, args: &[String]) -> Result {
    if cfg.get("FACTORY_FEED").is_empty() {
        return Err(Exit::new(1, "설정에 FACTORY_FEED가 없습니다."));
    }
    let board = Board {
        cfg,
        title: cfg.or("FACTORY_TITLE", "공장"),
        schedule: cfg.get("SCHED_CMD"),
        health_title: cfg.or("FACTORY_HEALTH_TITLE", "감시"),
        interval: py_int(cfg, "FACTORY_INTERVAL", "15", 1, None)?,
        stale_min: py_int(cfg, "FACTORY_STALE_MIN", "40", 1, None)?,
        runs: usize::try_from(py_int(cfg, "FACTORY_RUNS", "5", 0, None)?).unwrap_or(usize::MAX),
        tty: io::stdout().is_terminal(),
        timezone: *local_time().offset(),
    };
    if args.iter().any(|arg| arg == "--once") {
        install_signals(false);
        let frame = board.draw();
        let signal = stop_signal();
        if signal == 0 {
            show(&frame, board.tty);
            Ok(())
        } else {
            Err(Exit::new(128 + signal, ""))
        }
    } else {
        match refresh(board.interval, board.tty, || board.draw()) {
            Err(exit) if exit.code == 130 => Ok(()),
            result => result,
        }
    }
}
