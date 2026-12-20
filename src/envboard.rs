use crate::common::{
    color, find_bin, install_signals, iso_time, limited, local_time, pad, refresh, repaint, show,
    stop_signal, truncate, width, Config, Exit, Result,
};
use crate::services::{self, Service};
use chrono::{Local, NaiveDateTime};
use regex::Regex;
use reqwest::blocking::Client;
use reqwest::redirect::Policy;
use serde_json::{json, Value};
use std::fs;
use std::io::{self, IsTerminal, Read, Write};
#[cfg(unix)]
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::sync::LazyLock;
use std::thread;
use std::time::Duration;

const TERM_GRACE: Duration = Duration::from_secs(1);

struct CommandCheck<'a> {
    section: &'a str,
    name: &'a str,
    every: u64,
    command: &'a str,
    last_run: i64,
    result: Option<CommandResult>,
}

struct CommandResult {
    code: i32,
    at: String,
    line: Vec<u8>,
}

struct HttpCheck<'a> {
    group: &'a str,
    name: &'a str,
    url: &'a str,
    want: &'a str,
}

struct JenkinsJob<'a> {
    context: &'a str,
    name: &'a str,
}

/// One round of checks, before it is drawn or reported.
struct Round {
    jenkins: bool,
    http: Vec<Option<String>>,
    jobs: Vec<Vec<u8>>,
    listening: Option<Vec<u8>>,
    local: Option<std::result::Result<Vec<Service>, &'static str>>,
}

struct Board<'a> {
    cfg: Config,
    title: &'a str,
    interval: u64,
    interval_raw: &'a str,
    timeout: Duration,
    timeout_raw: &'a str,
    commands: Vec<CommandCheck<'a>>,
    http: Vec<HttpCheck<'a>>,
    http_title: &'a str,
    client: Option<Client>,
    jk: &'a str,
    jenkins: Vec<JenkinsJob<'a>>,
    jenkins_title: &'a str,
    ports: &'a str,
    services: Option<services::Local>,
    services_title: &'a str,
    quota_title: &'a str,
    quota_providers: &'a str,
    quota_interval: u64,
    quota_timeout: u64,
    quota_at: i64,
    quota: Option<Vec<u8>>,
    frame: Vec<u8>,
    tty: bool,
    utf8: bool,
}

impl Board<'_> {
    fn measure(&mut self) -> Round {
        let now = local_time().timestamp();
        let jk = self.jenkins_installed();
        let (http, jobs, listening, local, quota) = thread::scope(|scope| {
            let cfg = &self.cfg;
            let jk_bin = self.jk;
            let timeout = self.timeout;
            let timeout_raw = self.timeout_raw;
            let tty = self.tty;
            let utf8 = self.utf8;
            let mut commands = Vec::new();
            for check in &mut self.commands {
                if elapsed(now, check.last_run, check.every) {
                    check.last_run = now;
                    let launch = check.command;
                    commands.push((
                        &mut check.result,
                        scope.spawn(move || command_check(cfg, launch, timeout, timeout_raw, utf8)),
                    ));
                }
            }
            let http = self
                .http
                .iter()
                .map(|check| {
                    let client = self.client.clone();
                    let url = check.url.to_owned();
                    let want = check.want.to_owned();
                    thread::spawn(move || http_check(client.as_ref(), &url, &want))
                })
                .collect::<Vec<_>>();
            let jobs = if jk {
                self.jenkins
                    .iter()
                    .map(|job| scope.spawn(move || jenkins_check(cfg, job, jk_bin, timeout)))
                    .collect()
            } else {
                Vec::new()
            };
            // PORTS and LOCAL_SERVICES read the same lsof listing. Like the HTTP checks, this task
            // is left behind on a stop signal, so it owns its inputs and hands the probe cache back.
            let mut local = self.services.take();
            let sockets = (!self.ports.is_empty() || local.is_some()).then(|| {
                let cfg = cfg.clone();
                thread::spawn(move || {
                    let listing = listen_ports(&cfg);
                    let found = local
                        .as_mut()
                        .map(|local| services::discover(&cfg, listing.as_deref(), local));
                    (listing, found, local)
                })
            });
            let quota = if !self.quota_providers.is_empty()
                && elapsed(now, self.quota_at, self.quota_interval)
            {
                self.quota_at = now;
                let timeout = self.quota_timeout.saturating_add(10);
                let title = self.quota_title;
                Some(scope.spawn(move || quota_check(cfg, title, timeout, tty, utf8)))
            } else {
                None
            };
            while commands.iter().any(|(_, task)| !task.is_finished())
                || (stop_signal() == 0 && http.iter().any(|task| !task.is_finished()))
                || jobs.iter().any(|task| !task.is_finished())
                || (stop_signal() == 0 && sockets.as_ref().is_some_and(|task| !task.is_finished()))
                || quota.as_ref().is_some_and(|task| !task.is_finished())
            {
                repaint(&self.frame, self.tty);
                thread::sleep(Duration::from_millis(10));
            }
            for (cache, task) in commands {
                *cache = Some(task.join().expect("command check"));
            }
            let http = http
                .into_iter()
                .take_while(|_| stop_signal() == 0)
                .map(|task| task.join().expect("HTTP check"))
                .collect::<Vec<_>>();
            let jobs = jobs
                .into_iter()
                .map(|task| task.join().expect("Jenkins check"))
                .collect::<Vec<_>>();
            let (listening, local) = match sockets.filter(|_| stop_signal() == 0) {
                Some(task) => {
                    let (listening, found, local) = task.join().expect("port check");
                    self.services = local;
                    (listening, found)
                }
                None => (None, None),
            };
            let quota = quota.map(|task| task.join().expect("quota check"));
            (http, jobs, listening, local, quota)
        });
        if let Some(quota) = quota {
            self.quota = Some(quota);
        }
        Round {
            jenkins: jk,
            http,
            jobs,
            listening,
            local,
        }
    }

    fn draw(&mut self) -> Vec<u8> {
        let round = self.measure();
        let mut frame = Vec::new();
        writeln!(
            frame,
            "{}  {}",
            color(self.tty, "1", self.title),
            color(
                self.tty,
                "2",
                format!(
                    "{} 갱신 · {}초마다",
                    local_time().format("%Y-%m-%d %H:%M:%S"),
                    self.interval_raw
                )
            )
        )
        .expect("write frame");
        self.render_commands(&mut frame);
        if !self.ports.is_empty() {
            self.render_ports(&mut frame, round.listening.as_deref().unwrap_or_default());
        }
        if let Some(local) = &round.local {
            self.render_services(&mut frame, local);
        }
        self.render_http(&mut frame, &round.http);
        self.render_jenkins(&mut frame, round.jenkins, &round.jobs);
        if !self.quota_providers.is_empty() {
            if let Some(quota) = &self.quota {
                frame.extend_from_slice(quota);
            } else {
                self.section(&mut frame, self.quota_title);
                writeln!(frame, "  {} 확인 중", self.dot()).expect("write frame");
            }
        }
        self.frame.clone_from(&frame);
        frame
    }

    fn jenkins_installed(&self) -> bool {
        !self.jenkins.is_empty() && find_bin(&self.cfg, self.jk, false).is_some()
    }

    /// The round as JSON for the Herdr app's statusboard mod (`env --json`).
    fn report(&self, round: &Round) -> Value {
        let checks: Vec<Value> = self
            .commands
            .iter()
            .map(|check| {
                let result = check.result.as_ref();
                json!({
                    "section": check.section,
                    "name": check.name,
                    "everySeconds": check.every,
                    "ok": result.map(|result| result.code == 0),
                    "code": result.map(|result| result.code),
                    "line": result.map(|result| plain(&result.line)),
                    "at": result.map(|result| result.at.clone()),
                })
            })
            .collect();
        let listening = round.listening.as_deref().unwrap_or_default();
        let ports: Vec<Value> = self
            .ports
            .split([' ', '\t', '\n'])
            .filter(|port| !port.is_empty())
            .map(|port| json!({"port": port, "open": port_open(listening, port)}))
            .collect();
        let services = round.local.as_ref().map(|found| {
            let items: Vec<Value> = found
                .as_ref()
                .map(|found| {
                    found
                        .iter()
                        .flat_map(|service| {
                            service.endpoints.iter().map(move |endpoint| {
                                json!({
                                    "port": endpoint.port,
                                    "url": endpoint.url,
                                    "label": endpoint.title.as_deref().unwrap_or(&service.label),
                                    "name": service.name,
                                    "place": service.place,
                                })
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            json!({
                "title": self.services_title,
                "error": found.as_ref().err(),
                "items": items,
            })
        });
        let http: Vec<Value> = self
            .http
            .iter()
            .zip(&round.http)
            .map(|(check, status)| {
                json!({
                    "group": check.group,
                    "name": check.name,
                    "url": check.url,
                    "ok": status.is_none(),
                    "error": status,
                })
            })
            .collect();
        let jenkins = (!self.jenkins.is_empty()).then(|| {
            let installed = round.jenkins;
            let items: Vec<Value> = self
                .jenkins
                .iter()
                .zip(round.jobs.iter().map(Some).chain(std::iter::repeat(None)))
                .map(|(job, output)| {
                    let row = output.and_then(|output| jenkins_row(output));
                    match row {
                        Some(row) => {
                            let [number, status, result, start] =
                                fields(row.split('\n').next().unwrap_or_default());
                            json!({
                                "context": job.context,
                                "name": job.name,
                                "number": number,
                                "status": status,
                                "result": result,
                                "start": start,
                                "error": null,
                            })
                        }
                        None => json!({
                            "context": job.context,
                            "name": job.name,
                            "error": if installed {
                                format!("조회 실패: {}", plain(output.map(Vec::as_slice).unwrap_or_default()).chars().take(40).collect::<String>())
                            } else {
                                format!("jk 명령 없음 ({})", self.jk)
                            },
                        }),
                    }
                })
                .collect();
            json!({"title": self.jenkins_title, "installed": installed, "items": items})
        });
        json!({
            "version": 1,
            "title": self.title,
            "checkedAt": iso_time(local_time()),
            "intervalSeconds": self.interval,
            "checks": checks,
            "ports": ports,
            "services": services,
            "http": {"title": self.http_title, "items": http},
            "jenkins": jenkins,
        })
    }

    /// `env --json` starts a new process each round. The saved last runs keep each command
    /// check on its own interval (`COMMAND_CHECKS`) between rounds.
    fn load_checks(&mut self, path: &Path) {
        let Ok(Value::Object(saved)) = fs::read(path)
            .map_err(drop)
            .and_then(|bytes| serde_json::from_slice(&bytes).map_err(drop))
        else {
            return;
        };
        let now = local_time().timestamp();
        for check in &mut self.commands {
            let entry = &saved.get(&check_key(check));
            let (Some(last_run), Some(code), Some(at), Some(line)) = (
                entry.and_then(|entry| entry["lastRun"].as_i64()),
                entry.and_then(|entry| entry["code"].as_i64()?.try_into().ok()),
                entry.and_then(|entry| entry["at"].as_str()),
                entry.and_then(|entry| entry["line"].as_str()),
            ) else {
                continue;
            };
            // A run time in the future means the clock went back; run the check again.
            if last_run > now {
                continue;
            }
            check.last_run = last_run;
            check.result = Some(CommandResult {
                code,
                at: at.to_owned(),
                line: line.as_bytes().to_vec(),
            });
        }
    }

    fn save_checks(&self, path: &Path) {
        let saved: serde_json::Map<String, Value> = self
            .commands
            .iter()
            .filter_map(|check| {
                let result = check.result.as_ref()?;
                Some((
                    check_key(check),
                    json!({
                        "lastRun": check.last_run,
                        "code": result.code,
                        "at": result.at,
                        "line": plain(&result.line),
                    }),
                ))
            })
            .collect();
        if let Some(dir) = path.parent() {
            fs::create_dir_all(dir).ok();
        }
        // Two windows may run at once; a rename never leaves half a file.
        let partial = path.with_extension(format!("json.{}", std::process::id()));
        if fs::write(&partial, Value::Object(saved).to_string()).is_ok() {
            fs::rename(&partial, path).ok();
        }
    }

    fn section(&self, frame: &mut Vec<u8>, heading: &str) {
        writeln!(frame, "\n{}", color(self.tty, "1", heading)).expect("write frame");
    }

    fn mark(&self, code: &str) -> String {
        color(self.tty, code, "●")
    }

    fn dot(&self) -> String {
        color(self.tty, "2", "·")
    }

    fn pad(&self, value: &str, width: usize) -> String {
        let chars = value.chars().count();
        let columns = if self.utf8 {
            chars + (value.len() - chars) / 2
        } else {
            value.len()
        };
        format!("{value}{}", " ".repeat(width.saturating_sub(columns)))
    }

    fn render_commands(&self, frame: &mut Vec<u8>) {
        let mut section = "";
        for check in &self.commands {
            if section != check.section {
                section = check.section;
                self.section(frame, section);
            }
            let (mark, line) = match &check.result {
                Some(result) => (
                    self.mark(if result.code == 0 { "32" } else { "31" }),
                    result.line.as_slice(),
                ),
                None => (self.dot(), "확인 중".as_bytes()),
            };
            write!(frame, "  {mark} {} ", self.pad(check.name, 10)).expect("write frame");
            frame.extend_from_slice(line);
            if let Some(result) = check
                .result
                .as_ref()
                .filter(|_| check.every > self.interval)
            {
                write!(
                    frame,
                    "  {}",
                    color(self.tty, "2", format!("({} 확인)", result.at)),
                )
                .expect("write frame");
            }
            frame.push(b'\n');
        }
    }

    fn render_ports(&self, frame: &mut Vec<u8>, listening: &[u8]) {
        let mut ports = String::new();
        for port in self
            .ports
            .split([' ', '\t', '\n'])
            .filter(|port| !port.is_empty())
        {
            let is_open = port_open(listening, port);
            ports.push(' ');
            ports.push_str(&color(self.tty, if is_open { "32" } else { "2" }, port));
        }
        writeln!(
            frame,
            "\n  {} 포트 {ports}   {}",
            self.dot(),
            color(self.tty, "2", "(초록=열림)")
        )
        .expect("write frame");
    }

    fn render_services(
        &self,
        frame: &mut Vec<u8>,
        found: &std::result::Result<Vec<Service>, &str>,
    ) {
        let count = found.as_ref().map_or(String::new(), |found| {
            let ports: usize = found.iter().map(|service| service.endpoints.len()).sum();
            format!(" (포트 {ports}개)")
        });
        self.section(
            frame,
            &format!("{}{}", self.services_title, color(self.tty, "2", count)),
        );
        let found = match found {
            Ok(found) => found,
            Err(why) => {
                writeln!(frame, "  {} {why}", self.mark("31")).expect("write frame");
                return;
            }
        };
        if found.is_empty() {
            writeln!(frame, "  {} 켜진 서비스 없음", self.dot()).expect("write frame");
            return;
        }
        // One row per port: address, service name, then executable and folder in the room left.
        // A fixed width: a resize shows the stored frame again, so rows sized to the old width
        // would wrap until the next refresh.
        const COLUMNS: usize = 64;
        let detail = |service: &Service, room: usize| {
            // The folder tells apart two services with the same executable, so it wins when
            // both do not fit.
            let both = width(&service.name) + 3 + 8;
            if service.place.is_empty() {
                if width(&service.name) <= room {
                    service.name.clone()
                } else {
                    String::new()
                }
            } else if both <= room {
                let left = room - width(&service.name) - 3;
                format!(
                    "{} · {}",
                    service.name,
                    services::path_tail(&service.place, left)
                )
            } else {
                services::path_tail(&service.place, room)
            }
        };
        for service in found {
            for endpoint in &service.endpoints {
                // Pad only: a cut address would point at the wrong port.
                let address = endpoint
                    .url
                    .clone()
                    .unwrap_or_else(|| format!(":{}", endpoint.port));
                let address = format!("{address:<22}");
                // mark, address, label (24) and the spaces between them.
                let room = COLUMNS.saturating_sub(2 + 2 + width(&address) + 1 + 24 + 1);
                let detail = detail(service, room);
                let address = color(
                    self.tty,
                    if endpoint.url.is_some() { "36" } else { "2" },
                    address,
                );
                let label = endpoint.title.as_deref().unwrap_or(&service.label);
                let label = if width(label) > 24 {
                    pad(&format!("{}…", truncate(label, 23)), 24)
                } else {
                    pad(label, 24)
                };
                writeln!(
                    frame,
                    "  {} {address} {label} {}",
                    self.mark(if endpoint.url.is_some() { "32" } else { "2" }),
                    color(self.tty, "2", &detail),
                )
                .expect("write frame");
            }
        }
    }

    fn render_http(&self, frame: &mut Vec<u8>, statuses: &[Option<String>]) {
        if self.http.is_empty() {
            return;
        }
        self.section(frame, self.http_title);
        let mut group = "";
        for (check, status) in self.http.iter().zip(statuses) {
            if check.group != group {
                if !group.is_empty() {
                    frame.push(b'\n');
                }
                group = check.group;
                write!(frame, "  {}", self.pad(group, 8)).expect("write frame");
            }
            if let Some(why) = status {
                write!(
                    frame,
                    "  {} {} {}",
                    self.mark("31"),
                    check.name,
                    color(self.tty, "31", why),
                )
                .expect("write frame");
            } else {
                write!(frame, "  {} {}", self.mark("32"), check.name).expect("write frame");
            }
        }
        frame.push(b'\n');
    }

    fn render_jenkins(&self, frame: &mut Vec<u8>, installed: bool, jobs: &[Vec<u8>]) {
        if self.jenkins.is_empty() {
            return;
        }
        self.section(
            frame,
            &format!(
                "{} {}",
                self.jenkins_title,
                color(self.tty, "2", "(Jenkins 최근 실행 1건)")
            ),
        );
        if !installed {
            writeln!(frame, "  {} jk 명령 없음 ({})", self.mark("31"), self.jk)
                .expect("write frame");
            return;
        }
        for (job, output) in self.jenkins.iter().zip(jobs) {
            let name = self.pad(job.name, 20);
            if let Some(row) = jenkins_row(output) {
                let [number, status, mut result, start] =
                    fields(row.split('\n').next().unwrap_or_default());
                let mark = if status != "completed" {
                    result = "진행 중";
                    self.mark("33")
                } else if result == "SUCCESS" {
                    self.mark("32")
                } else {
                    self.mark("31")
                };
                writeln!(
                    frame,
                    "  {mark} {name} #{number}{} {result}{} {start}",
                    " ".repeat(4usize.saturating_sub(number.len())),
                    " ".repeat(7usize.saturating_sub(result.len())),
                )
                .expect("write frame");
            } else {
                write!(frame, "  {} {name} 조회 실패: ", self.mark("31")).expect("write frame");
                frame.extend(output.iter().take(40).filter_map(|&byte| match byte {
                    b'\n' => Some(b' '),
                    0 => None,
                    byte => Some(byte),
                }));
                frame.push(b'\n');
            }
        }
    }
}

fn quota_check(cfg: &Config, title: &str, timeout: u64, tty: bool, utf8: bool) -> Vec<u8> {
    let capture = std::env::current_exe()
        .and_then(std::fs::canonicalize)
        .and_then(|path| {
            let mut command = cfg.command(&path.to_string_lossy());
            #[cfg(unix)]
            command.arg0(crate::QUOTA_SECTION_ARG0);
            #[cfg(windows)]
            command.arg(crate::QUOTA_SECTION_ARG0);
            limited(
                command.args([
                    "--section",
                    if tty {
                        "--color=always"
                    } else {
                        "--color=never"
                    },
                ]),
                Some(Duration::from_secs(timeout)),
                false,
                TERM_GRACE,
            )
        });
    let error = match capture {
        Ok(output) if output.code == 0 => return output.stdout,
        Ok(output) if output.code == 142 => format!("시간 초과 ({timeout}초)").into_bytes(),
        Ok(output) => {
            let line = last_nonblank(&output.stderr, utf8);
            if line.is_empty() {
                format!("종료 코드 {}", output.code).into_bytes()
            } else {
                line
            }
        }
        Err(_) => "종료 코드 127".as_bytes().to_owned(),
    };
    let mut frame = Vec::new();
    write!(
        frame,
        "\n{}\n  {} 조회 실패: ",
        color(tty, "1", title),
        color(tty, "31", "●")
    )
    .expect("write frame");
    frame.extend(error);
    frame.push(b'\n');
    frame
}

/// Whether an `lsof -F pn` listing has a listener on `port`.
fn port_open(listening: &[u8], port: &str) -> bool {
    listening.split(|&byte| byte == b'\n').any(|line| {
        line.strip_suffix(port.as_bytes())
            .is_some_and(|prefix| prefix.ends_with(b":"))
    })
}

/// A changed name, interval or command makes a new key, so the check runs again at once.
fn check_key(check: &CommandCheck) -> String {
    format!(
        "{}\u{1f}{}\u{1f}{}\u{1f}{}",
        check.section, check.name, check.every, check.command
    )
}

static ANSI: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])").unwrap());

/// Command output as text, without terminal colors.
fn plain(bytes: &[u8]) -> String {
    ANSI.replace_all(&String::from_utf8_lossy(bytes), "")
        .trim()
        .to_owned()
}

fn positive(label: &str, raw: &str) -> Result<u64> {
    if raw.as_bytes().iter().all(u8::is_ascii_digit) && raw.bytes().any(|b| b != b'0') {
        return Ok(raw.parse().unwrap_or(u64::MAX));
    }
    Err(Exit::new(
        2,
        format!("설정 오류: {label} 값은 1 이상의 정수(초)여야 합니다: '{raw}'"),
    ))
}

fn elapsed(now: i64, last: i64, every: u64) -> bool {
    i128::from(now) - i128::from(last) >= i128::from(every)
}

fn fields<const N: usize>(line: &str) -> [&str; N] {
    let mut split = line.splitn(N, '|');
    let mut fields = std::array::from_fn(|_| split.next().unwrap_or_default());
    // Bash's last read variable keeps extra separators, except for one final delimiter.
    if let Some(value) = fields[N - 1]
        .strip_suffix('|')
        .filter(|value| !value.contains('|'))
    {
        fields[N - 1] = value;
    }
    fields
}

fn rows(raw: &str) -> impl Iterator<Item = &str> {
    raw.split('\n').filter(|line| {
        let header = line.split('|').next().unwrap_or_default().trim();
        !header.is_empty() && !header.starts_with('#')
    })
}

fn last_nonblank(bytes: &[u8], utf8: bool) -> Vec<u8> {
    let line = bytes
        .rsplit(|&byte| byte == b'\n')
        .find(|line| {
            if utf8 {
                !String::from_utf8_lossy(line).trim().is_empty()
            } else {
                line.iter()
                    .any(|byte| !matches!(byte, b' ' | b'\t'..=b'\r'))
            }
        })
        .unwrap_or_default();
    let end = if utf8 {
        std::str::from_utf8(line).map_or_else(
            |_| line.len().min(70),
            |line| {
                line.char_indices()
                    .nth(70)
                    .map_or(line.len(), |(index, _)| index)
            },
        )
    } else {
        line.len().min(70)
    };
    line[..end].to_vec()
}

fn command_check(
    cfg: &Config,
    launch: &str,
    timeout: Duration,
    timeout_raw: &str,
    utf8: bool,
) -> CommandResult {
    let capture = limited(
        &mut check_shell(cfg, launch),
        Some(timeout),
        true,
        TERM_GRACE,
    );
    let at = local_time().format("%H:%M").to_string();
    let (code, line) = capture.map_or_else(
        |_| (127, Vec::new()),
        |output| {
            if output.code == 142 {
                (142, format!("시간 초과 ({timeout_raw}초)").into_bytes())
            } else {
                let bytes: Vec<_> = output
                    .stdout
                    .into_iter()
                    .filter(|&byte| byte != 0)
                    .collect();
                let line = last_nonblank(&bytes, utf8);
                let start = line
                    .iter()
                    .position(|&byte| byte != b'\t')
                    .unwrap_or(line.len());
                let end = line
                    .iter()
                    .rposition(|&byte| byte != b'\t')
                    .map_or(start, |index| index + 1);
                (output.code, line[start..end].to_vec())
            }
        },
    );
    CommandResult { code, at, line }
}

/// The shell that runs a COMMAND_CHECKS command: bash, or PowerShell on Windows.
#[cfg(unix)]
fn check_shell(cfg: &Config, launch: &str) -> std::process::Command {
    let mut command = cfg.command("/bin/bash");
    command.args(["-c", launch]);
    command
}

#[cfg(windows)]
fn check_shell(cfg: &Config, launch: &str) -> std::process::Command {
    let mut command = cfg.command("powershell.exe");
    // Windows PowerShell writes to a pipe in the console's code page unless told otherwise.
    command.args([
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        &format!("[Console]::OutputEncoding = [Text.Encoding]::UTF8; {launch}"),
    ]);
    command
}

fn client(cfg: &Config, timeout: Duration) -> Option<Client> {
    let mut builder = Client::builder()
        .redirect(Policy::none())
        .no_proxy()
        .timeout(timeout);
    let all_proxy = cfg.default("all_proxy", cfg.get("ALL_PROXY"));
    let no_proxy = cfg.default("no_proxy", cfg.get("NO_PROXY"));
    for (scheme, url) in [
        ("http", cfg.default("http_proxy", all_proxy)),
        (
            "https",
            cfg.default("https_proxy", cfg.default("HTTPS_PROXY", all_proxy)),
        ),
    ] {
        if url.is_empty() {
            continue;
        }
        let proxy = if scheme == "http" {
            reqwest::Proxy::http(url)
        } else {
            reqwest::Proxy::https(url)
        };
        if let Ok(proxy) = proxy {
            builder = builder.proxy(proxy.no_proxy(reqwest::NoProxy::from_string(no_proxy)));
        }
    }
    builder.build().ok()
}

fn http_check(client: Option<&Client>, url: &str, want: &str) -> Option<String> {
    if url.is_empty() || url.starts_with('-') {
        return Some("연결 실패".to_owned());
    }
    let url = if url.contains("://") {
        url.to_owned()
    } else {
        format!("http://{url}")
    };
    let response = client.and_then(|client| client.get(url).header("Accept", "*/*").send().ok());
    let Some(mut response) = response else {
        return Some("연결 실패".to_owned());
    };
    let status = response.status().as_u16();
    let matched = if status == 200 && !want.is_empty() {
        body_matches(&mut response, want.as_bytes())
    } else {
        io::copy(&mut response, &mut io::sink()).map(|_| true)
    };
    let Ok(matched) = matched else {
        return Some("연결 실패".to_owned());
    };
    if status != 200 {
        return Some(status.to_string());
    }
    if matched {
        None
    } else {
        Some("본문 불일치".to_owned())
    }
}

fn body_matches(body: &mut impl Read, want: &[u8]) -> io::Result<bool> {
    let mut buffer = vec![0; 8192 + want.len() - 1];
    let mut carry = 0;
    loop {
        let size = body.read(&mut buffer[carry..])?;
        if size == 0 {
            return Ok(false);
        }
        let end = carry + size;
        if buffer[..end].windows(want.len()).any(|part| part == want) {
            io::copy(body, &mut io::sink())?;
            return Ok(true);
        }
        carry = end.min(want.len() - 1);
        buffer.copy_within(end - carry..end, 0);
    }
}

fn jenkins_check(cfg: &Config, job: &JenkinsJob<'_>, jk: &str, timeout: Duration) -> Vec<u8> {
    let Ok(mut command) = cfg.worker_command(jk) else {
        return Vec::new();
    };
    limited(
        command.args([
            "-c",
            job.context,
            "run",
            "ls",
            job.name,
            "--limit",
            "1",
            "--json",
        ]),
        Some(timeout),
        true,
        TERM_GRACE,
    )
    .map_or_else(|_| Vec::new(), |output| output.stdout)
}

fn json_text(value: &Value) -> String {
    value
        .as_str()
        .map_or_else(|| value.to_string(), str::to_owned)
}

fn jenkins_row(output: &[u8]) -> Option<String> {
    let values = serde_json::Deserializer::from_slice(output)
        .into_iter::<Value>()
        .collect::<serde_json::Result<Vec<_>>>()
        .ok()?;
    let job = values
        .iter()
        .find_map(|value| {
            value["items"]
                .get(0)
                .filter(|item| !item.is_null() && *item != false)
        })?
        .as_object()?;
    let fallback = Value::String("-".to_owned());
    let number = job.get("number").unwrap_or(&Value::Null);
    let status = job.get("status").unwrap_or(&Value::Null);
    let result = job
        .get("result")
        .filter(|value| !value.is_null() && *value != false)
        .unwrap_or(&fallback);
    let start = job
        .get("startTime")
        .filter(|value| !value.is_null() && *value != false)
        .unwrap_or(&fallback);
    let start = start
        .as_str()
        .and_then(|start| NaiveDateTime::parse_from_str(start, "%Y-%m-%dT%H:%M:%SZ").ok())
        .map_or_else(
            || json_text(start),
            |time| {
                time.and_utc()
                    .with_timezone(&Local)
                    .format("%m-%d %H:%M")
                    .to_string()
            },
        );
    Some(format!(
        "{}|{}|{}|{start}",
        json_text(number),
        json_text(status),
        json_text(result)
    ))
}

/// TCP listeners as `lsof -F pn` output, or None when lsof cannot run.
#[cfg(unix)]
fn listen_ports(cfg: &Config) -> Option<Vec<u8>> {
    let mut command = cfg.worker_command("lsof").ok()?;
    limited(
        command.args(["-nP", "-iTCP", "-sTCP:LISTEN", "-Fpn"]),
        Some(services::LIST_TIMEOUT),
        false,
        Duration::ZERO,
    )
    .ok()
    .filter(|output| !output.timed_out)
    .map(|output| output.stdout)
}

/// TCP listeners from `netstat -ano`, written the way `lsof -F pn` lists them.
#[cfg(windows)]
fn listen_ports(cfg: &Config) -> Option<Vec<u8>> {
    let mut command = cfg.worker_command("netstat").ok()?;
    limited(
        command.args(["-ano", "-p", "TCP"]),
        Some(services::LIST_TIMEOUT),
        false,
        Duration::ZERO,
    )
    .ok()
    .filter(|output| !output.timed_out && output.code == 0)
    .and_then(|ipv4| {
        // A second listing for IPv6: `-p TCP` leaves it out.
        let mut command = cfg.worker_command("netstat").ok()?;
        let ipv6 = limited(
            command.args(["-ano", "-p", "TCPv6"]),
            Some(services::LIST_TIMEOUT),
            false,
            Duration::ZERO,
        )
        .ok()
        .filter(|output| !output.timed_out)
        .map(|output| output.stdout)
        .unwrap_or_default();
        let text = String::from_utf8_lossy(&[ipv4.stdout, ipv6].concat()).into_owned();
        Some(netstat_listeners(&text).into_bytes())
    })
}

/// Listening rows of `netstat -ano` as `p<pid>` and `n<host>:<port>` lines. The state column
/// is translated on some Windows languages, so a listener is told by its remote end `*:0`.
#[cfg_attr(not(windows), allow(dead_code))]
fn netstat_listeners(text: &str) -> String {
    let mut out = String::new();
    for line in text.lines() {
        let cols: Vec<&str> = line.split_whitespace().collect();
        let [proto, local, remote, .., pid] = cols.as_slice() else {
            continue;
        };
        if !proto.eq_ignore_ascii_case("TCP")
            || !matches!(*remote, "0.0.0.0:0" | "[::]:0")
            || pid.parse::<u32>().is_err()
        {
            continue;
        }
        let Some((host, port)) = local.rsplit_once(':') else {
            continue;
        };
        let host = if matches!(host, "0.0.0.0" | "[::]") {
            "*"
        } else {
            host
        };
        out.push_str(&format!("p{pid}\nn{host}:{port}\n"));
    }
    out
}

pub fn run(cfg: &Config, args: &[String]) -> Result {
    let mut cfg = cfg.clone();
    for (name, value) in [
        ("TITLE", "상태판"),
        ("INTERVAL", "60"),
        ("CHECK_TIMEOUT", "15"),
        ("HTTP_TITLE", "서비스 헬스"),
        ("JENKINS_TITLE", "배포 현황"),
        ("JK_BIN", "jk"),
    ] {
        if cfg.or(name, "\0").is_empty() {
            cfg.set(name, value);
        }
    }
    let locale = cfg.default("LC_ALL", cfg.default("LC_CTYPE", cfg.get("LANG")));
    let locale_is_utf8 = |locale: &str| {
        ["UTF-8", "utf8", "UTF8"]
            .iter()
            .any(|text| locale.contains(text))
    };
    if !locale_is_utf8(locale) {
        cfg.set("LC_CTYPE", "UTF-8");
    }
    let utf8 = locale_is_utf8(cfg.default("LC_ALL", cfg.default("LC_CTYPE", cfg.get("LANG"))));
    let cfg = &cfg;

    let interval_raw = cfg.default("INTERVAL", "60");
    let timeout_raw = cfg.default("CHECK_TIMEOUT", "15");
    let quota_interval_raw = cfg.default("QUOTA_INTERVAL", "1800");
    let quota_timeout_raw = cfg.default("QUOTA_TIMEOUT", "20");
    let interval = positive("INTERVAL", interval_raw)?;
    let timeout = Duration::from_secs(positive("CHECK_TIMEOUT", timeout_raw)?);
    let quota_interval = positive("QUOTA_INTERVAL", quota_interval_raw)?;
    let quota_timeout = positive("QUOTA_TIMEOUT", quota_timeout_raw)?;
    let quota_providers = cfg.get("QUOTA_PROVIDERS").trim();
    let quota_title = cfg.default("QUOTA_TITLE", "구독 한도");
    let mut quota_cfg = cfg.clone();
    for (name, value) in [
        ("QUOTA_TITLE", quota_title),
        ("QUOTA_PROVIDERS", quota_providers),
        ("QUOTA_INTERVAL", quota_interval_raw),
        ("QUOTA_TIMEOUT", quota_timeout_raw),
    ] {
        quota_cfg.set(name, value);
    }

    let mut commands = Vec::new();
    for line in rows(cfg.get("COMMAND_CHECKS")) {
        let [section, name, every, command] = fields(line);
        let section = section.trim();
        let every = every.trim();
        let every = if every.is_empty() {
            interval_raw
        } else {
            every
        };
        commands.push(CommandCheck {
            section,
            name: name.trim(),
            every: positive(&format!("COMMAND_CHECKS '{section}|{name}'의 주기"), every)?,
            command,
            last_run: 0,
            result: None,
        });
    }
    let http: Vec<_> = rows(cfg.get("HTTP_CHECKS"))
        .map(|line| {
            let [group, name, url, want] = fields(line).map(str::trim);
            HttpCheck {
                group,
                name,
                url,
                want,
            }
        })
        .collect();
    let local_services = match cfg.get("LOCAL_SERVICES").trim() {
        "" => false,
        "auto" => true,
        other => {
            return Err(Exit::new(
                2,
                format!("설정 오류: LOCAL_SERVICES 값은 auto 또는 빈 값이어야 합니다: '{other}'"),
            ))
        }
    };
    let jenkins = rows(cfg.get("JENKINS_JOBS"))
        .map(|line| {
            let [context, name] = fields(line).map(str::trim);
            JenkinsJob { context, name }
        })
        .collect();
    let mut board = Board {
        cfg: quota_cfg,
        title: cfg.default("TITLE", "상태판"),
        interval,
        interval_raw,
        timeout,
        timeout_raw,
        commands,
        client: (!http.is_empty()).then(|| client(cfg, timeout)).flatten(),
        http,
        http_title: cfg.default("HTTP_TITLE", "서비스 헬스"),
        jk: cfg.default("JK_BIN", "jk"),
        jenkins,
        jenkins_title: cfg.default("JENKINS_TITLE", "배포 현황"),
        ports: cfg.get("PORTS"),
        services: local_services.then(|| {
            services::Local::new(
                cfg,
                // Set but empty turns the default list off.
                cfg.or("LOCAL_SERVICES_IGNORE", services::DEFAULT_IGNORE),
            )
        }),
        services_title: cfg.default("LOCAL_SERVICES_TITLE", "로컬 서비스"),
        quota_title,
        quota_providers,
        quota_interval,
        quota_timeout,
        quota_at: 0,
        quota: None,
        frame: Vec::new(),
        tty: io::stdout().is_terminal(),
        utf8,
    };
    if args.first().is_some_and(|arg| arg == "--json") {
        // One round for the Herdr app. `quota --json` reports the quota on its own schedule.
        install_signals(false);
        board.quota_providers = "";
        board.tty = false;
        let saved = cfg.home().join(".cache/herdr-statusboard/env-checks.json");
        board.load_checks(&saved);
        let round = board.measure();
        let signal = stop_signal();
        if signal != 0 {
            return Err(Exit::new(128 + signal, ""));
        }
        board.save_checks(&saved);
        let mut out = io::stdout();
        writeln!(out, "{}", board.report(&round)).ok();
        Ok(())
    } else if args.first().is_some_and(|arg| arg == "--once") {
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
        refresh(interval, board.tty, || board.draw())
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn netstat_listeners_keeps_listening_sockets() {
        let text = "\r\nActive Connections\r\n\r\n  Proto  Local Address          Foreign Address        State           PID\r\n\
  TCP    0.0.0.0:135            0.0.0.0:0              수신 대기       1100\r\n\
  TCP    127.0.0.1:18400        0.0.0.0:0              LISTENING       4242\r\n\
  TCP    10.0.0.5:50000         20.1.2.3:443           ESTABLISHED     77\r\n\
  TCP    [::]:8080              [::]:0                 LISTENING       9\r\n\
  TCP    [::1]:5173             [::]:0                 LISTENING       10\r\n";
        assert_eq!(
            super::netstat_listeners(text),
            "p1100\nn*:135\np4242\nn127.0.0.1:18400\np9\nn*:8080\np10\nn[::1]:5173\n"
        );
    }
}
