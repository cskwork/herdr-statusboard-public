use chrono::{DateTime, FixedOffset, Local, NaiveDate, NaiveDateTime, TimeZone, Utc};
use serde_json::Value;
use std::collections::HashMap;
#[cfg(unix)]
use std::ffi::CString;
use std::ffi::{OsStr, OsString};
#[cfg(unix)]
use std::fs::File;
use std::io::{self, Read, Write};
#[cfg(unix)]
use std::os::fd::FromRawFd;
#[cfg(unix)]
use std::os::unix::ffi::{OsStrExt, OsStringExt};
#[cfg(unix)]
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};
use std::thread;
use std::time::{Duration, Instant};

#[derive(Debug)]
pub struct Exit {
    pub code: i32,
    pub message: String,
}

impl Exit {
    pub fn new(code: i32, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

pub type Result<T = ()> = std::result::Result<T, Exit>;

#[derive(Clone)]
pub struct Config {
    vars: HashMap<OsString, OsString>,
    pub cwd: PathBuf,
}

impl Config {
    pub fn current() -> Self {
        #[allow(unused_mut)]
        let mut cfg = Self {
            vars: std::env::vars_os().collect(),
            cwd: std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")),
        };
        // Windows names the home folder USERPROFILE. HOME stands for it everywhere here.
        #[cfg(windows)]
        if cfg.get("HOME").is_empty() {
            let profile = cfg.get("USERPROFILE").to_owned();
            cfg.set("HOME", &profile);
        }
        cfg
    }

    /// Windows has no bash to source the file with: reads its plain assignments instead.
    #[cfg(windows)]
    pub fn load(&self, path: &Path, _args: &[String]) -> Result<Self> {
        let text = std::fs::read_to_string(path)
            .map_err(|err| Exit::new(1, format!("{}: {err}", path.display())))?;
        let assigned = crate::conf::parse(&text, &|name| {
            self.lookup(name)
                .and_then(|value| value.to_str())
                .map(str::to_owned)
        })
        .map_err(|err| Exit::new(2, format!("설정 오류: {}:{err}", path.display())))?;
        let mut cfg = self.clone();
        for (name, value) in assigned {
            cfg.set(&name, &value);
        }
        Ok(cfg)
    }

    #[cfg(unix)]
    pub fn load(&self, path: &Path, args: &[String]) -> Result<Self> {
        const DELIMITER: &[u8] = b"\0herdr-statusboard-config\0";
        let output = self
            .command("/bin/bash")
            .args([
                "-euc",
                r#"set -o pipefail
CONFIG=$1
shift
set -a
. "$CONFIG"
set +a
printf '\0herdr-statusboard-config\0%s\0' "$(pwd -P)"
/usr/bin/env -0"#,
                "herdr-statusboard",
            ])
            .arg(path)
            .args(args)
            .stderr(Stdio::inherit())
            .output()
            .map_err(|err| Exit::new(1, err.to_string()))?;
        let split = output
            .stdout
            .windows(DELIMITER.len())
            .position(|chunk| chunk == DELIMITER);
        let end = split.unwrap_or(output.stdout.len());
        io::stdout().write_all(&output.stdout[..end]).ok();
        io::stdout().flush().ok();
        if !output.status.success() || split.is_none() {
            return Err(Exit::new(exit_code(output.status), ""));
        }
        let mut fields = output.stdout[end + DELIMITER.len()..].split(|byte| *byte == 0);
        let cwd = PathBuf::from(OsStr::from_bytes(fields.next().unwrap_or_default()));
        let vars = fields
            .filter_map(|field| {
                let eq = field.iter().position(|byte| *byte == b'=')?;
                Some((
                    OsString::from_vec(field[..eq].to_vec()),
                    OsString::from_vec(field[eq + 1..].to_vec()),
                ))
            })
            .collect();
        Ok(Self { vars, cwd })
    }

    pub fn get(&self, key: &str) -> &str {
        self.or(key, "")
    }

    pub fn or<'a>(&'a self, key: &str, fallback: &'a str) -> &'a str {
        self.lookup(key)
            .and_then(|s| s.to_str())
            .unwrap_or(fallback)
    }

    /// Windows variable names ignore case (`Path` is `PATH`).
    fn lookup(&self, key: &str) -> Option<&OsString> {
        self.vars.get(OsStr::new(key)).or_else(|| {
            if cfg!(windows) {
                self.vars
                    .iter()
                    .find(|(name, _)| {
                        name.to_str()
                            .is_some_and(|name| name.eq_ignore_ascii_case(key))
                    })
                    .map(|(_, value)| value)
            } else {
                None
            }
        })
    }

    pub fn default<'a>(&'a self, key: &str, fallback: &'a str) -> &'a str {
        let value = self.get(key);
        if value.is_empty() {
            fallback
        } else {
            value
        }
    }

    pub fn set(&mut self, key: &str, value: &str) {
        if cfg!(windows) {
            self.vars.retain(|name, _| {
                !name
                    .to_str()
                    .is_some_and(|name| name.eq_ignore_ascii_case(key))
            });
        }
        self.vars.insert(key.into(), value.into());
    }

    pub fn apply_library_environment(&self) {
        // These settings are read by the time and TLS libraries, outside our Command builder.
        // Call only on the main thread, before any board starts its workers.
        for key in [
            "TZ",
            "http_proxy",
            "HTTP_PROXY",
            "https_proxy",
            "HTTPS_PROXY",
            "all_proxy",
            "ALL_PROXY",
            "no_proxy",
            "NO_PROXY",
            "SSL_CERT_FILE",
            "SSL_CERT_DIR",
        ] {
            if let Some(value) = self.lookup(key) {
                std::env::set_var(key, value);
            } else {
                std::env::remove_var(key);
            }
        }
    }

    pub fn home(&self) -> PathBuf {
        PathBuf::from(self.get("HOME"))
    }

    pub fn expand(&self, raw: &str) -> PathBuf {
        if raw == "~" {
            return self.home();
        }
        if let Some(rest) = raw.strip_prefix("~/") {
            return self.home().join(rest);
        }
        PathBuf::from(raw)
    }

    pub fn command(&self, name: &str) -> Command {
        self.command_path(OsStr::new(name))
    }

    fn command_path(&self, name: &OsStr) -> Command {
        let mut command = Command::new(name);
        command.env_clear().envs(&self.vars).current_dir(&self.cwd);
        command
    }

    pub fn worker_command(&self, name: &str) -> io::Result<Command> {
        // An explicit executable path avoids Rust's fork fallback when PATH was overridden.
        let path = if has_separator(name) {
            in_cwd(self, Path::new(name))
        } else {
            find_bin(self, name, false).ok_or_else(|| io::Error::from(io::ErrorKind::NotFound))?
        };
        Ok(self.command_path(path.as_os_str()))
    }
}

#[cfg(unix)]
pub fn executable(path: &Path) -> bool {
    path.is_file()
        && CString::new(path.as_os_str().as_bytes()).is_ok_and(|path| {
            // SAFETY: the C string is NUL-terminated and stays alive for the call.
            unsafe { libc::access(path.as_ptr(), libc::X_OK) == 0 }
        })
}

/// Windows has no execute bit: any file runs (by its extension).
#[cfg(windows)]
pub fn executable(path: &Path) -> bool {
    path.is_file()
}

/// A command name that is a path, not a name to look up in PATH.
pub fn has_separator(name: &str) -> bool {
    name.contains('/') || (cfg!(windows) && name.contains('\\'))
}

/// The file names that run `name`: on Windows also with each PATHEXT extension.
fn program_names(cfg: &Config, name: &str) -> Vec<String> {
    if !cfg!(windows) {
        return vec![name.to_owned()];
    }
    let exts: Vec<_> = cfg
        .default("PATHEXT", ".COM;.EXE;.BAT;.CMD")
        .split(';')
        .filter(|ext| !ext.is_empty())
        .map(str::to_ascii_lowercase)
        .collect();
    if exts
        .iter()
        .any(|ext| name.to_ascii_lowercase().ends_with(ext.as_str()))
    {
        vec![name.to_owned()]
    } else {
        exts.iter().map(|ext| format!("{name}{ext}")).collect()
    }
}

pub fn in_cwd(cfg: &Config, path: &Path) -> PathBuf {
    if path.is_absolute() {
        path.to_owned()
    } else {
        cfg.cwd.join(path)
    }
}

/// herdr-core's `hc`: HERDR_CORE, then PATH, then the installer's default location.
pub fn find_hc(cfg: &Config) -> Option<PathBuf> {
    let override_path = in_cwd(cfg, Path::new(cfg.get("HERDR_CORE")));
    let home = if cfg!(windows) {
        PathBuf::from(cfg.get("LOCALAPPDATA")).join("Programs\\herdr-core\\hc.exe")
    } else {
        cfg.home().join(".local/bin/herdr-core")
    };
    executable(&override_path)
        .then_some(override_path)
        .or_else(|| find_bin(cfg, "hc", false))
        .or_else(|| find_bin(cfg, "herdr-core", false))
        .or_else(|| executable(&home).then_some(home))
}

pub fn augmented_path(cfg: &Config) -> OsString {
    let path = cfg
        .lookup("PATH")
        .map(OsString::as_os_str)
        .unwrap_or_default();
    let mut paths = std::env::split_paths(path)
        .filter(|p| !p.as_os_str().is_empty())
        .collect::<Vec<_>>();
    for path in [
        cfg.home().join(".local/bin"),
        "/opt/homebrew/bin".into(),
        "/usr/local/bin".into(),
    ] {
        if !paths.contains(&path) && in_cwd(cfg, &path).is_dir() {
            paths.push(path);
        }
    }
    std::env::join_paths(paths).unwrap_or_default()
}

pub fn find_bin(cfg: &Config, name: &str, augmented: bool) -> Option<PathBuf> {
    if name.is_empty() {
        return None;
    }
    if has_separator(name) {
        let candidate = in_cwd(cfg, Path::new(name));
        if !cfg!(windows) {
            return executable(&candidate).then_some(candidate);
        }
        return program_names(cfg, &candidate.to_string_lossy())
            .into_iter()
            .map(PathBuf::from)
            .find(|p| executable(p));
    }
    let augmented_path;
    let path = if augmented {
        augmented_path = self::augmented_path(cfg);
        augmented_path.as_os_str()
    } else {
        cfg.lookup("PATH").map_or(
            OsStr::new(if cfg!(windows) { "" } else { "/usr/bin:/bin" }),
            OsString::as_os_str,
        )
    };
    let names = program_names(cfg, name);
    std::env::split_paths(path)
        .flat_map(|dir| names.iter().map(move |name| dir.join(name)))
        .map(|p| in_cwd(cfg, &p))
        .find(|p| executable(p))
}

pub fn local_time() -> DateTime<FixedOffset> {
    Local::now().fixed_offset()
}

pub fn iso_time(time: DateTime<FixedOffset>) -> String {
    use chrono::SecondsFormat;
    let fraction = if time.timestamp_subsec_micros() == 0 {
        SecondsFormat::Secs
    } else {
        SecondsFormat::Micros
    };
    time.to_rfc3339_opts(fraction, false)
}

pub fn parse_ts(value: &Value) -> Option<DateTime<FixedOffset>> {
    if let Some(number) = value
        .as_f64()
        .or_else(|| value.as_bool().map(|v| f64::from(u8::from(v))))
    {
        let sec = number.floor();
        let micros = ((number - sec) * 1_000_000.0).round_ties_even() as u32;
        return Utc
            .timestamp_opt(
                sec as i64 + i64::from(micros / 1_000_000),
                (micros % 1_000_000) * 1000,
            )
            .single()
            .map(|time| time.with_timezone(&Local).fixed_offset());
    }
    let s = value.as_str()?.trim();
    let mut input = s.to_owned();
    if input.ends_with(['z', 'Z']) {
        input.pop();
        input.push_str("+00:00");
    }
    let tail = input.len().saturating_sub(5);
    if input.len() > 15
        && input
            .as_bytes()
            .get(tail)
            .is_some_and(|b| matches!(b, b'+' | b'-'))
        && input.as_bytes()[tail + 1..].iter().all(u8::is_ascii_digit)
    {
        input.insert(input.len() - 2, ':');
    }
    let mut chars = input.char_indices();
    if let Some((start, sep)) = chars.nth(10) {
        if sep != 'T' {
            input.replace_range(start..start + sep.len_utf8(), "T");
        }
    }
    for fmt in ["%Y-%m-%dT%H:%M:%S%.f%:z", "%Y-%m-%dT%H:%M%:z"] {
        if let Ok(time) = DateTime::parse_from_str(&input, fmt) {
            return Some(time.with_timezone(&Local).fixed_offset());
        }
    }
    let naive = ["%Y-%m-%dT%H:%M:%S%.f", "%Y-%m-%dT%H:%M", "%Y-%m-%dT%H"]
        .iter()
        .find_map(|fmt| NaiveDateTime::parse_from_str(&input, fmt).ok())
        .or_else(|| {
            NaiveDate::parse_from_str(&input, "%Y-%m-%d")
                .ok()?
                .and_hms_opt(0, 0, 0)
        })?;
    Local
        .from_local_datetime(&naive)
        .earliest()
        .map(|time| time.fixed_offset())
}

pub fn color(enabled: bool, code: &str, text: impl AsRef<str>) -> String {
    let text = text.as_ref();
    if enabled {
        format!("\x1b[{code}m{text}\x1b[0m")
    } else {
        text.to_owned()
    }
}

pub fn show(frame: impl AsRef<[u8]>, tty: bool) {
    let mut stdout = io::stdout().lock();
    if tty {
        stdout.write_all(b"\x1b[H\x1b[2J\x1b[3J").ok();
    }
    stdout.write_all(frame.as_ref()).ok();
    stdout.flush().ok();
}

static STOP: AtomicI32 = AtomicI32::new(0);
static RESIZED: AtomicBool = AtomicBool::new(false);

extern "C" fn signal_handler(signal: libc::c_int) {
    #[cfg(unix)]
    if signal == libc::SIGWINCH {
        RESIZED.store(true, Ordering::Relaxed);
        return;
    }
    STOP.store(signal, Ordering::Relaxed);
}

#[cfg(unix)]
pub fn install_signals(resize: bool) {
    // SAFETY: the handler only writes lock-free atomics.
    unsafe {
        for signal in [libc::SIGHUP, libc::SIGTERM, libc::SIGINT] {
            libc::signal(signal, signal_handler as libc::sighandler_t);
        }
        if resize {
            libc::signal(libc::SIGWINCH, signal_handler as libc::sighandler_t);
        }
    }
}

/// Windows has no resize signal: a resized board shows at its next refresh.
#[cfg(windows)]
pub fn install_signals(_resize: bool) {
    // SAFETY: the handler only writes lock-free atomics.
    unsafe {
        for signal in [libc::SIGTERM, libc::SIGINT] {
            libc::signal(signal, signal_handler as libc::sighandler_t);
        }
    }
}

pub fn stop_signal() -> i32 {
    STOP.load(Ordering::Relaxed)
}

pub fn repaint(frame: impl AsRef<[u8]>, tty: bool) {
    if RESIZED.swap(false, Ordering::Relaxed) && stop_signal() == 0 && !frame.as_ref().is_empty() {
        show(frame, tty);
    }
}

pub fn refresh<F: AsRef<[u8]>>(interval: u64, tty: bool, mut draw: impl FnMut() -> F) -> Result {
    install_signals(true);
    while stop_signal() == 0 {
        let frame = draw();
        if stop_signal() != 0 {
            break;
        }
        show(&frame, tty);
        let start = Instant::now();
        let duration = Duration::from_secs(interval);
        while let Some(remaining) = duration.checked_sub(start.elapsed()) {
            if stop_signal() != 0 {
                break;
            }
            thread::sleep(remaining.min(Duration::from_millis(200)));
            repaint(&frame, tty);
        }
    }
    Err(Exit::new(128 + stop_signal(), ""))
}

fn wide(c: char) -> bool {
    let c = u32::from(c);
    let ranges = crate::east_asian_width::WIDE;
    let i = ranges.partition_point(|&(start, _)| start <= c);
    i > 0 && c <= ranges[i - 1].1
}

pub fn width(s: &str) -> usize {
    s.chars().map(|c| if wide(c) { 2 } else { 1 }).sum()
}

pub fn truncate(s: &str, max: usize) -> &str {
    let mut width = 0;
    for (i, c) in s.char_indices() {
        width += if wide(c) { 2 } else { 1 };
        if width > max {
            return &s[..i];
        }
    }
    s
}

/// Keeps the end of `s` that fits in `max` columns.
pub fn truncate_start(s: &str, max: usize) -> &str {
    let mut width = 0;
    for (i, c) in s.char_indices().rev() {
        width += if wide(c) { 2 } else { 1 };
        if width > max {
            return &s[i + c.len_utf8()..];
        }
    }
    s
}

pub fn pad(s: &str, count: usize) -> String {
    let s = truncate(s, count);
    format!("{s}{}", " ".repeat(count - width(s)))
}

pub fn items(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}

pub fn truth(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0),
        Value::String(s) => !s.is_empty(),
        Value::Array(a) => !a.is_empty(),
        Value::Object(o) => !o.is_empty(),
    }
}

pub fn py_str(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Null => "None".into(),
        Value::Bool(b) => if *b { "True" } else { "False" }.into(),
        Value::Array(items) => format!(
            "[{}]",
            items
                .iter()
                .map(py_value_repr)
                .collect::<Vec<_>>()
                .join(", ")
        ),
        Value::Object(fields) => format!(
            "{{{}}}",
            fields
                .iter()
                .map(|(k, v)| format!("{}: {}", py_repr(k), py_value_repr(v)))
                .collect::<Vec<_>>()
                .join(", ")
        ),
        Value::Number(_) => value.to_string(),
    }
}

pub fn py_value_repr(value: &Value) -> String {
    value.as_str().map_or_else(|| py_str(value), py_repr)
}

pub fn py_repr(s: &str) -> String {
    let quote = if s.contains('\'') && !s.contains('"') {
        '"'
    } else {
        '\''
    };
    let mut out = String::from(quote);
    for c in s.chars() {
        match c {
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\\' => out.push_str("\\\\"),
            c if c == quote => {
                out.push('\\');
                out.push(c);
            }
            c if c.is_control() || (c.is_whitespace() && c != ' ') => {
                if u32::from(c) < 256 {
                    out.push_str(&format!("\\x{:02x}", u32::from(c)));
                } else {
                    out.push_str(&format!("\\u{:04x}", u32::from(c)));
                }
            }
            c => out.push(c),
        }
    }
    out.push(quote);
    out
}

pub fn py_int(cfg: &Config, key: &str, fallback: &str, min: u64, max: Option<u64>) -> Result<u64> {
    let raw = cfg.default(key, fallback);
    let s = raw.trim();
    if !s.starts_with('_') && !s.ends_with('_') && !s.contains("__") {
        let parsed = s.strip_prefix('+').unwrap_or(s);
        if !parsed.starts_with('_') {
            if let Ok(value) = parsed.replace('_', "").parse::<u64>() {
                if value >= min && max.is_none_or(|max| value <= max) {
                    return Ok(value);
                }
            }
            if min == 0 && matches!(parsed, "-0" | "-00") {
                return Ok(0);
            }
        }
    }
    let bound = match max {
        Some(max) => format!("{min}~{max}의"),
        None => format!("{min} 이상의"),
    };
    Err(Exit::new(
        1,
        format!(
            "설정 오류: {key} 값은 {bound} 정수여야 합니다: {}",
            py_repr(raw)
        ),
    ))
}

pub fn py_json_error(source: &str, error: &serde_json::Error) -> String {
    let err = error.to_string();
    let description = err.split(" at line ").next().unwrap_or(&err);
    let mut line = error.line().max(1);
    let mut column = error.column().max(1);
    if error.is_eof() {
        column = error.column() + 1;
    }
    if source.trim().is_empty() {
        line = source.matches('\n').count() + 1;
        column = source
            .rsplit('\n')
            .next()
            .unwrap_or_default()
            .chars()
            .count()
            + 1;
    }
    if description == "expected ident" {
        let line_text = source.lines().nth(line - 1).unwrap_or_default();
        column = line_text
            .as_bytes()
            .get(..column.saturating_sub(1))
            .and_then(|prefix| {
                prefix
                    .iter()
                    .rposition(|b| !b.is_ascii_alphabetic())
                    .map(|index| index + 2)
            })
            .unwrap_or(1);
    }
    let prefix: usize = source
        .split_inclusive('\n')
        .take(line.saturating_sub(1))
        .map(|s| s.chars().count())
        .sum();
    let message = if source.trim().is_empty() {
        "Expecting value"
    } else if description.contains("key must be a string")
        || description.contains("while parsing an object")
    {
        "Expecting property name enclosed in double quotes"
    } else if description.contains("expected `:`") {
        "Expecting ':' delimiter"
    } else if description.contains("expected `,` or") {
        "Expecting ',' delimiter"
    } else if description.contains("trailing characters") {
        "Extra data"
    } else {
        "Expecting value"
    };
    format!(
        "{message}: line {line} column {column} (char {})",
        prefix + column - 1
    )
}

pub fn py_io_error(error: &io::Error, path: &Path) -> String {
    let errno = error.raw_os_error().unwrap_or(0);
    let message = error.to_string();
    let message = message.split(" (os error ").next().unwrap_or(&message);
    format!(
        "[Errno {errno}] {message}: {}",
        py_repr(&path.to_string_lossy())
    )
}

#[cfg(unix)]
pub fn exit_code(status: ExitStatus) -> i32 {
    status
        .code()
        .unwrap_or_else(|| 128 + status.signal().unwrap_or_default())
}

#[cfg(windows)]
pub fn exit_code(status: ExitStatus) -> i32 {
    status.code().unwrap_or(1)
}

/// A Windows job object holding a child and every program it starts, even ones whose parent
/// has ended: the stand-in for a Unix process group.
#[cfg(windows)]
pub struct Job(isize);

#[cfg(windows)]
mod job_api {
    #[link(name = "kernel32")]
    extern "system" {
        pub fn CreateJobObjectW(attributes: *mut std::ffi::c_void, name: *const u16) -> isize;
        pub fn AssignProcessToJobObject(job: isize, process: isize) -> i32;
        pub fn TerminateJobObject(job: isize, exit_code: u32) -> i32;
        pub fn CloseHandle(handle: isize) -> i32;
    }
}

#[cfg(windows)]
impl Job {
    /// Puts `child` in a new job. `None` when Windows refuses; the caller then ends the
    /// child alone.
    pub fn of(child: &Child) -> Option<Self> {
        use std::os::windows::io::AsRawHandle;
        // SAFETY: plain handle calls; the job handle is closed by Drop, the child's stays
        // owned by `child`.
        unsafe {
            let job = job_api::CreateJobObjectW(std::ptr::null_mut(), std::ptr::null());
            if job == 0 {
                return None;
            }
            let job = Self(job);
            (job_api::AssignProcessToJobObject(job.0, child.as_raw_handle() as isize) != 0)
                .then_some(job)
        }
    }

    pub fn terminate(&self) {
        // SAFETY: the handle is open until Drop.
        unsafe {
            job_api::TerminateJobObject(self.0, 1);
        }
    }
}

#[cfg(windows)]
impl Drop for Job {
    fn drop(&mut self) {
        // Closing does not end the programs: only a timeout or a stop does.
        // SAFETY: the handle came from CreateJobObjectW and is closed once.
        unsafe {
            job_api::CloseHandle(self.0);
        }
    }
}

#[cfg(unix)]
pub fn kill_group(pid: u32, signal: i32) {
    // SAFETY: the negative PID addresses the group created for this child.
    unsafe {
        libc::kill(-(pid as libc::pid_t), signal);
    }
}

#[cfg_attr(windows, allow(dead_code))]
pub fn wait_child(child: &mut Child, timeout: Duration) -> io::Result<bool> {
    let start = Instant::now();
    loop {
        if child.try_wait()?.is_some() {
            return Ok(true);
        }
        if start.elapsed() >= timeout {
            return Ok(false);
        }
        thread::sleep(Duration::from_millis(10));
    }
}

pub struct Captured {
    pub code: i32,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub timed_out: bool,
}

#[cfg(windows)]
fn pipe() -> io::Result<(io::PipeReader, io::PipeWriter)> {
    io::pipe()
}

#[cfg(unix)]
fn pipe() -> io::Result<(File, File)> {
    let mut fds = [0; 2];
    // SAFETY: pipe fills both descriptors, which File closes on drop.
    unsafe {
        if libc::pipe(fds.as_mut_ptr()) != 0 {
            return Err(io::Error::last_os_error());
        }
        for fd in fds {
            libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC);
        }
        Ok((File::from_raw_fd(fds[0]), File::from_raw_fd(fds[1])))
    }
}

pub fn limited(
    command: &mut Command,
    timeout: Option<Duration>,
    merge: bool,
    term_grace: Duration,
) -> io::Result<Captured> {
    fn drain(mut stream: impl Read) -> Vec<u8> {
        let mut bytes = Vec::new();
        stream.read_to_end(&mut bytes).ok();
        bytes
    }

    // Child commands have their own process group so descendants receive the same deadline.
    #[cfg(unix)]
    command.process_group(0);
    command.stdin(Stdio::null());
    let shared = if merge {
        let (read, write) = pipe()?;
        command.stdout(write.try_clone()?).stderr(write);
        Some(read)
    } else {
        command.stdout(Stdio::piped()).stderr(Stdio::piped());
        None
    };
    let child = command.spawn();
    command.stdout(Stdio::null()).stderr(Stdio::null());
    let mut child = child?;
    let pid = child.id();
    // Programs the child starts from here on join its job, so a timeout ends them too.
    #[cfg(windows)]
    let job = Job::of(&child);
    let start = Instant::now();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    // Owned reader threads: on Windows a program outside the job (when Windows refused the
    // job) can hold the pipe open after the kill, and its reader must not hold up the board.
    let out =
        thread::spawn(move || shared.map_or_else(|| stdout.map_or_else(Vec::new, drain), drain));
    let err = thread::spawn(move || stderr.map_or_else(Vec::new, drain));
    {
        let (status, timed_out) = loop {
            let status = child.try_wait()?;
            if let Some(status) = status.filter(|_| out.is_finished() && err.is_finished()) {
                break (status, false);
            }
            let timed_out = timeout.is_some_and(|duration| start.elapsed() >= duration);
            #[cfg(windows)]
            if timed_out || stop_signal() != 0 {
                // Ending the job ends the whole tree at once: no grace period to give.
                let _ = (pid, term_grace);
                if let Some(job) = &job {
                    job.terminate();
                }
                let _ = child.kill();
                let status = child.wait()?;
                let deadline = Instant::now() + Duration::from_secs(1);
                while !(out.is_finished() && err.is_finished()) && Instant::now() < deadline {
                    thread::sleep(Duration::from_millis(10));
                }
                break (status, timed_out);
            }
            #[cfg(unix)]
            if timed_out || stop_signal() != 0 {
                kill_group(pid, libc::SIGTERM);
                if timed_out {
                    thread::sleep(term_grace);
                } else if !term_grace.is_zero() {
                    wait_child(&mut child, term_grace.min(Duration::from_millis(350)))?;
                }
                kill_group(pid, libc::SIGKILL);
                break (child.wait()?, timed_out);
            }
            thread::sleep(Duration::from_millis(10));
        };
        // A reader still blocked (Windows only, see above) is left behind with its output.
        let join = |reader: thread::JoinHandle<Vec<u8>>| {
            if cfg!(windows) && !reader.is_finished() {
                Vec::new()
            } else {
                reader.join().unwrap_or_default()
            }
        };
        Ok(Captured {
            code: if timed_out { 142 } else { exit_code(status) },
            stdout: join(out),
            stderr: join(err),
            timed_out,
        })
    }
}
