// Local services: TCP listeners owned by the current user, named by page title or project.
// Read-only: lsof and ps list the sockets, and one HTTP GET on each new port finds a URL and title.
use crate::common::{limited, truncate_start, width, Config};
use regex::Regex;
use reqwest::blocking::Client;
use reqwest::redirect::Policy;
use std::collections::{BTreeMap, HashMap};
use std::io::Read;
use std::path::Path;
use std::sync::{Arc, LazyLock, Mutex};
use std::thread;
use std::time::{Duration, Instant};

// Entries (no spaces) starting with "/" or "~/" are executable path prefixes; the rest are
// executable names.
// /Library and ~/Library also hold JDKs and developer tools, so only their app folders are listed.
pub const DEFAULT_IGNORE: &str = "/System/ /Applications/ /usr/libexec/ /usr/sbin/ /sbin/ \
    /Library/Apple/ /Library/Application /Library/PrivilegedHelperTools/ \
    ~/Applications/ ~/Library/Application \
    claude codex agy opencode* agent-browser* cloudflared";
const PROBE_TIMEOUT: Duration = Duration::from_millis(1500);
pub const LIST_TIMEOUT: Duration = Duration::from_secs(10);
// A port with no HTTP answer, or a 5xx while it starts, is checked again after this long.
const RETRY_AFTER: Duration = Duration::from_secs(300);
// Naming reads folders, which can block on a stalled mount; the board waits this long at most.
const LABEL_TIMEOUT: Duration = Duration::from_secs(2);
// The page title is read from the start of the body only.
const TITLE_BYTES: u64 = 64 * 1024;
// Files that mark a project folder; the nearest one names a service that has no page title.
// Git repositories are looked up separately, under HOME only.
const PROJECT_MARKERS: [&str; 6] = [
    "package.json",
    "pyproject.toml",
    "Cargo.toml",
    "pom.xml",
    "build.gradle",
    "go.mod",
];

pub struct Endpoint {
    pub port: u16,
    pub url: Option<String>,
    pub title: Option<String>,
}

pub struct Service {
    /// Executable name.
    pub name: String,
    /// Service name when a port has no page title: jar, project, script or folder.
    pub label: String,
    /// Working folder, relative to HOME.
    pub place: String,
    pub endpoints: Vec<Endpoint>,
}

#[derive(Clone, Default)]
struct Probe {
    url: Option<String>,
    title: Option<String>,
    // No answer or a 5xx: the server may still be starting, so the port is asked again later.
    retry: bool,
}

pub struct Local {
    ignore: Vec<String>,
    client: Option<Client>,
    // Probe result for each (pid, port) while the same process holds the port.
    probed: HashMap<(u32, u16), (Probe, Instant)>,
    // Service name for each pid with the command line it was found for. Finding it reads the file
    // system, so it runs once per process, on its own thread.
    labels: HashMap<u32, (String, String)>,
    // Names still being found, by pid, and the shared box their threads answer into.
    pending: HashMap<u32, String>,
    answers: Arc<Mutex<HashMap<u32, (String, String)>>>,
}

impl Local {
    pub fn new(cfg: &Config, ignore: &str) -> Self {
        let ignore = ignore
            .split_whitespace()
            .map(|entry| cfg.expand(entry).to_string_lossy().into_owned())
            .collect();
        // The probe targets this machine only, so it skips the proxies the HTTP checks honour.
        let client = Client::builder()
            .redirect(Policy::none())
            .no_proxy()
            .timeout(PROBE_TIMEOUT)
            .build()
            .ok();
        Self {
            ignore,
            client,
            probed: HashMap::new(),
            labels: HashMap::new(),
            pending: HashMap::new(),
            answers: Arc::default(),
        }
    }

    fn ignores(&self, exe: &str, name: &str) -> bool {
        self.ignore.iter().any(|entry| {
            if entry.starts_with('/') {
                exe.starts_with(entry.as_str())
            } else if let Some(prefix) = entry.strip_suffix('*') {
                name.starts_with(prefix)
            } else {
                name == entry
            }
        })
    }
}

/// Yields (pid, name) pairs from `lsof -F pn` output.
fn pid_names(listing: &str) -> impl Iterator<Item = (u32, &str)> {
    let mut pid = 0;
    listing.lines().filter_map(move |line| {
        if let Some(value) = line.strip_prefix('p') {
            pid = value.parse().unwrap_or(0);
            None
        } else {
            line.strip_prefix('n')
                .filter(|_| pid > 0)
                .map(|name| (pid, name))
        }
    })
}

/// Splits `ps -o pid=,<column>=` output into pid and the rest of the line.
fn pid_lines(output: &str) -> BTreeMap<u32, &str> {
    output
        .lines()
        .filter_map(|line| {
            let (pid, rest) = line.trim_start().split_once(char::is_whitespace)?;
            Some((pid.parse().ok()?, rest.trim()))
        })
        .collect()
}

/// `listing` is the `lsof -F pn` TCP LISTEN output, or None when lsof could not run.
/// Returns the services sorted by their lowest port, or the failed step.
pub fn discover(
    cfg: &Config,
    listing: Option<&[u8]>,
    local: &mut Local,
) -> Result<Vec<Service>, &'static str> {
    if cfg!(windows) {
        return Err("Windows에서는 로컬 서비스 목록을 지원하지 않습니다 (PORTS는 됩니다)");
    }
    let listing = String::from_utf8_lossy(listing.ok_or("lsof 실행 실패")?);
    let mut sockets: BTreeMap<u32, BTreeMap<u16, &str>> = BTreeMap::new();
    for (pid, name) in pid_names(&listing) {
        if let Some((host, Ok(port))) = name.rsplit_once(':').map(|(h, p)| (h, p.parse())) {
            sockets.entry(pid).or_default().entry(port).or_insert(host);
        }
    }
    local.probed.retain(|(pid, port), _| {
        sockets
            .get(pid)
            .is_some_and(|ports| ports.contains_key(port))
    });
    if sockets.is_empty() {
        local.labels.clear();
        local.pending.clear();
        local.answers.lock().expect("labels").clear();
        return Ok(Vec::new());
    }

    let pids = sockets
        .keys()
        .map(u32::to_string)
        .collect::<Vec<_>>()
        .join(",");
    let (exes, args, cwds) = thread::scope(|scope| {
        let exes = scope.spawn(|| run(cfg, "ps", &["-o", "pid=,comm=", "-p", &pids]));
        let args = scope.spawn(|| run(cfg, "ps", &["-o", "pid=,args=", "-p", &pids]));
        let cwds = run(cfg, "lsof", &["-a", "-d", "cwd", "-Fpn", "-p", &pids]);
        (exes.join().expect("ps"), args.join().expect("ps"), cwds)
    });
    // Without ps every service would vanish; a missing folder only blanks that column.
    let exes = exes.ok_or("ps 실행 실패")?;
    let exes = pid_lines(&exes);
    // A name found from missing data would stick, so names wait for a refresh that has both.
    let complete = args.is_some() && cwds.is_some();
    let args = args.unwrap_or_default();
    let args = pid_lines(&args);
    let cwds = cwds.unwrap_or_default();
    let cwds: BTreeMap<u32, &str> = pid_names(&cwds).collect();

    let home = cfg.get("HOME").trim_end_matches('/');
    let candidates = sockets
        .into_iter()
        .filter_map(|(pid, ports)| {
            let exe = *exes.get(&pid)?;
            let name = exe.rsplit('/').next().unwrap_or(exe);
            if local.ignores(exe, name) {
                return None;
            }
            let cwd = cwds.get(&pid).copied().unwrap_or_default();
            Some((pid, exe.to_owned(), name.to_owned(), cwd.to_owned(), ports))
        })
        .collect::<Vec<_>>();
    // Names belong to a process: drop them when it ends or its command line changes. A refresh
    // that lacks the command line keeps what is known.
    let alive = |pid: &u32| candidates.iter().any(|(known, ..)| known == pid);
    let same = |pid: &u32, command: &String| args.get(pid).is_none_or(|now| now == command);
    local
        .labels
        .retain(|pid, (command, _)| alive(pid) && same(pid, command));
    local
        .pending
        .retain(|pid, command| alive(pid) && same(pid, command));
    let mut started = Vec::new();
    for (pid, exe, name, cwd, _) in &candidates {
        let Some(command) = args.get(pid).filter(|_| complete) else {
            continue;
        };
        if local.labels.contains_key(pid) || local.pending.contains_key(pid) {
            continue;
        }
        let command = (*command).to_owned();
        local.pending.insert(*pid, command.clone());
        started.push(*pid);
        let answers = Arc::clone(&local.answers);
        let (pid, exe, name, cwd, home) = (
            *pid,
            exe.clone(),
            name.clone(),
            cwd.clone(),
            home.to_owned(),
        );
        thread::spawn(move || {
            let label = clean(&label(&cwd, &command, &exe, &name, &home));
            answers
                .lock()
                .expect("labels")
                .insert(pid, (command, label));
        });
    }
    collect_labels(local, &started, LABEL_TIMEOUT);
    let mut found = candidates
        .into_iter()
        .map(|(pid, _, name, cwd, ports)| {
            let label = local
                .labels
                .get(&pid)
                .map_or_else(|| clean(&name), |(_, label)| label.clone());
            (
                pid,
                clean(&name),
                label,
                clean(&short_place(&cwd, home)),
                ports,
            )
        })
        .collect::<Vec<_>>();
    found.sort_by_key(|(.., ports)| ports.keys().next().copied());

    if let Some(client) = &local.client {
        let fresh = found
            .iter()
            .flat_map(|(pid, .., ports)| ports.iter().map(move |(&port, &host)| (*pid, port, host)))
            .filter(|(pid, port, _)| match local.probed.get(&(*pid, *port)) {
                Some((probe, at)) => probe.retry && at.elapsed() >= RETRY_AFTER,
                None => true,
            })
            .collect::<Vec<_>>();
        let results = thread::scope(|scope| {
            fresh
                .into_iter()
                .map(|(pid, port, host)| {
                    scope.spawn(move || ((pid, port), (probe(client, host, port), Instant::now())))
                })
                .collect::<Vec<_>>()
                .into_iter()
                .map(|task| task.join().expect("service probe"))
                .collect::<Vec<_>>()
        });
        for (key, (mut probe, at)) in results {
            // A port that answered before keeps its address when one retry fails.
            if let Some((old, _)) = local.probed.get(&key).filter(|_| probe.url.is_none()) {
                probe = old.clone();
            }
            local.probed.insert(key, (probe, at));
        }
    }

    Ok(found
        .into_iter()
        .map(|(pid, name, label, place, ports)| Service {
            name,
            label,
            place,
            endpoints: ports
                .into_keys()
                .map(|port| {
                    let probe = local
                        .probed
                        .get(&(pid, port))
                        .map(|(probe, _)| probe.clone())
                        .unwrap_or_default();
                    Endpoint {
                        port,
                        url: probe.url,
                        title: probe.title,
                    }
                })
                .collect(),
        })
        .collect())
}

fn run(cfg: &Config, name: &str, args: &[&str]) -> Option<String> {
    let mut command = cfg.worker_command(name).ok()?;
    let output = limited(
        command.args(args),
        Some(LIST_TIMEOUT),
        false,
        Duration::ZERO,
    )
    .ok()
    .filter(|output| !output.timed_out)?;
    Some(String::from_utf8_lossy(&output.stdout).into_owned())
}

/// Moves finished names into `labels`, waiting at most `limit` for the ones `started` in this
/// refresh. A thread blocked on a stalled mount stays pending, is not started again and is not
/// waited for again; its process shows the executable name meanwhile.
fn collect_labels(local: &mut Local, started: &[u32], limit: Duration) {
    let deadline = Instant::now() + limit;
    loop {
        {
            let mut answers = local.answers.lock().expect("labels");
            for (pid, (command, label)) in answers.drain() {
                if local.pending.get(&pid) == Some(&command) {
                    local.pending.remove(&pid);
                    local.labels.insert(pid, (command, label));
                }
            }
        }
        let waiting = started.iter().any(|pid| local.pending.contains_key(pid));
        if !waiting || Instant::now() >= deadline {
            return;
        }
        thread::sleep(Duration::from_millis(10));
    }
}

/// Drops control and invisible format characters (bidi overrides, zero-width marks), so text from a
/// page or a folder cannot drive the terminal or reorder the row.
fn clean(text: &str) -> String {
    text.chars()
        .filter(|&c| {
            !c.is_control()
                && !matches!(c, '\u{AD}' | '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}'
                    | '\u{2060}'..='\u{2069}' | '\u{FEFF}' | '\u{061C}' | '\u{2028}' | '\u{2029}'
                    | '\u{FFF9}'..='\u{FFFB}' | '\u{E0000}'..='\u{E007F}')
        })
        .collect()
}

/// The arguments of a command line, after the executable. Paths may hold spaces, so the known
/// executable path is cut off first when the line starts with it.
fn arguments<'a>(command: &'a str, exe: &str) -> Vec<&'a str> {
    match command
        .strip_prefix(exe)
        .filter(|rest| rest.is_empty() || rest.starts_with(char::is_whitespace))
    {
        Some(rest) => rest.split_whitespace().collect(),
        None => command.split_whitespace().skip(1).collect(),
    }
}

/// The program file a runtime was started with (`node app.mjs`, `java -jar x.jar`).
/// Only a plain path argument qualifies: options, their values and `k=v` values can hold secrets.
fn script<'a>(args: &[&'a str]) -> Option<&'a str> {
    const TAKES_VALUE: [&str; 7] = [
        "-cp",
        "-classpath",
        "--class-path",
        "-r",
        "--require",
        "--import",
        "--loader",
    ];
    let mut previous = "";
    for &word in args {
        // Inline code follows: its words are not a program path.
        if matches!(word, "-e" | "--eval" | "-p" | "--print" | "-c") {
            return None;
        }
        if !word.starts_with('-') && !word.contains('=') && !TAKES_VALUE.contains(&previous) {
            // A jar names the program only after -jar; elsewhere it is a library on a classpath.
            let program = if word.ends_with(".jar") {
                previous == "-jar"
            } else {
                [".js", ".mjs", ".cjs", ".ts", ".py"]
                    .iter()
                    .any(|ext| word.ends_with(ext))
            };
            if program {
                return Some(word);
            }
        }
        previous = word;
    }
    None
}

/// The module of `python -m <module>`, unless it is a general runner that names no service.
/// Only interpreter options count: words after the script belong to the script.
fn module<'a>(args: &[&'a str]) -> Option<&'a str> {
    const RUNNERS: [&str; 5] = ["http.server", "uvicorn", "gunicorn", "flask", "streamlit"];
    let mut words = args.iter().copied();
    while let Some(word) = words.next() {
        match word {
            _ if word.len() > 2 && word.starts_with("-m") => {
                let module = &word[2..];
                return (!RUNNERS.contains(&module)).then_some(module);
            }
            "-m" => {
                return words
                    .next()
                    .filter(|module| !module.starts_with('-') && !RUNNERS.contains(module));
            }
            // Interpreter options with a value; the value is not the script.
            "-X" | "-W" => {
                words.next();
            }
            // Code passed inline: there is no module.
            "-c" => return None,
            _ if !word.starts_with('-') => return None,
            _ => {}
        }
    }
    None
}

/// Names a service, in this order: the jar (without its version), the git repository, the
/// `python -m` module, the nearest project folder, the working folder, the script, the executable.
/// Folders start from the working folder, or from the script's folder when that is "/" or HOME.
/// Only folders under HOME count as repositories: tools such as Homebrew live in git checkouts.
fn label(cwd: &str, command: &str, exe: &str, name: &str, home: &str) -> String {
    static JAR_VERSION: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"-\d+\.\d+(\.\d+)*([.-](SNAPSHOT|RELEASE|Final|GA|[Rr][Cc]\d*|M\d+|alpha\d*|beta\d*|plain|boot|all))*$",
        )
        .expect("jar version")
    });
    let args = arguments(command, exe);
    let script = script(&args);
    let file = script.map(|path| path.rsplit('/').next().unwrap_or(path));
    if let Some(jar) = file.and_then(|file| file.strip_suffix(".jar")) {
        return JAR_VERSION.replace(jar, "").into_owned();
    }
    let useful = |dir: &Path| {
        let dir = dir.to_string_lossy();
        !dir.is_empty() && dir != "/" && dir != home
    };
    let start = if useful(Path::new(cwd)) {
        Some(Path::new(cwd))
    } else {
        script
            .filter(|path| path.starts_with('/'))
            .and_then(|path| Path::new(path).parent())
    };
    let folders = || std::iter::successors(start, |dir| dir.parent()).take_while(|dir| useful(dir));
    let in_home = |dir: &Path| !home.is_empty() && dir.starts_with(home);
    if let Some(repo) = folders().find(|dir| in_home(dir) && dir.join(".git").exists()) {
        return folder_name(repo);
    }
    if let Some(module) = module(&args).filter(|_| name.to_ascii_lowercase().starts_with("python"))
    {
        return module.to_owned();
    }
    if let Some(project) = folders().find(|dir| {
        PROJECT_MARKERS
            .iter()
            .any(|marker| dir.join(marker).exists())
    }) {
        return folder_name(project);
    }
    if useful(Path::new(cwd)) {
        return folder_name(Path::new(cwd));
    }
    file.unwrap_or(name).to_owned()
}

/// A folder's name, with its parent when the name alone says little ("shop/app").
fn folder_name(dir: &Path) -> String {
    const GENERIC: [&str; 13] = [
        "app", "apps", "server", "src", "web", "api", "data", "build", "backend", "frontend",
        "client", "dist", "out",
    ];
    let name = |dir: &Path| {
        dir.file_name()
            .map_or_else(String::new, |name| name.to_string_lossy().into_owned())
    };
    let own = name(dir);
    let own = own.strip_prefix('.').unwrap_or(&own).to_owned();
    match dir
        .parent()
        .map(name)
        .filter(|_| GENERIC.contains(&own.as_str()))
    {
        Some(parent) if !parent.is_empty() => {
            format!("{}/{own}", parent.strip_prefix('.').unwrap_or(&parent))
        }
        _ => own,
    }
}

/// The working folder relative to HOME, or empty for "/" and HOME itself.
fn short_place(cwd: &str, home: &str) -> String {
    let cwd = cwd.trim_end_matches('/');
    if cwd.is_empty() || cwd == home {
        return String::new();
    }
    match cwd
        .strip_prefix(home)
        .filter(|rest| !home.is_empty() && rest.starts_with('/'))
    {
        Some(rest) => format!("~{rest}"),
        None => cwd.to_owned(),
    }
}

/// Keeps the end of a path within `max` columns. Cuts at a folder boundary unless that would
/// drop more than half of the room.
pub fn path_tail(place: &str, max: usize) -> String {
    if width(place) <= max {
        return place.to_owned();
    }
    if max < 2 {
        return String::new();
    }
    let kept = truncate_start(place, max - 1);
    match kept
        .find('/')
        .filter(|&slash| slash > 0 && 2 * width(&kept[slash..]) >= max)
    {
        Some(slash) => format!("…{}", &kept[slash..]),
        None => format!("…{kept}"),
    }
}

fn probe(client: &Client, host: &str, port: u16) -> Probe {
    let loopback = matches!(host, "*" | "127.0.0.1" | "localhost" | "[::1]");
    // lsof prints "*" for both IPv4 and IPv6 wildcard listeners.
    let targets: &[&str] = if host == "*" {
        &["127.0.0.1", "[::1]"]
    } else {
        &[host]
    };
    let Some(response) = targets.iter().find_map(|target| {
        client
            .get(format!("http://{target}:{port}/"))
            .header("Accept", "text/html,*/*")
            .send()
            .ok()
    }) else {
        return Probe {
            retry: true,
            ..Probe::default()
        };
    };
    let retry = response.status().is_server_error();
    let html = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.contains("html"));
    // Error pages and directory listings say nothing about the service.
    let title = (response.status().is_success() && html)
        .then(|| title(response))
        .flatten()
        .filter(|title| !title.starts_with("Directory listing for"));
    let shown = if loopback { "localhost" } else { host };
    Probe {
        url: Some(format!("http://{shown}:{port}")),
        title,
        retry,
    }
}

fn title(mut body: impl Read) -> Option<String> {
    // The client limits each read, not the whole body, so a slow body is cut off here.
    let deadline = Instant::now() + PROBE_TIMEOUT;
    let mut bytes = Vec::new();
    let mut chunk = [0; 8192];
    while (bytes.len() as u64) < TITLE_BYTES && Instant::now() < deadline {
        match body.read(&mut chunk) {
            Ok(0) | Err(_) => break,
            Ok(size) => bytes.extend_from_slice(&chunk[..size]),
        }
    }
    let text = String::from_utf8_lossy(&bytes);
    // ASCII lowering keeps byte offsets, so positions found in `lower` index `text`.
    let lower = text.to_ascii_lowercase();
    // The page title sits in <head>. Scripts and comments may mention the tag, and an inline
    // <svg> holds an icon's <title>, so the scan skips each of them to its close tag.
    let head = &lower[..lower.find("</head").unwrap_or(lower.len())];
    let mut at = 0;
    let open = loop {
        let next = at + head[at..].find('<')?;
        let rest = &head[next..];
        if let Some((tag, close)) = [("<!--", "-->"), ("<script", "</script"), ("<svg", "</svg")]
            .into_iter()
            .find(|(tag, _)| rest.starts_with(tag))
        {
            at = next + tag.len() + rest[tag.len()..].find(close)? + close.len();
            continue;
        }
        if rest
            .strip_prefix("<title")
            .and_then(|after| after.chars().next())
            .is_some_and(|next| next == '>' || next.is_ascii_whitespace())
        {
            break next;
        }
        at = next + 1;
    };
    let start = open + lower[open..].find('>')? + 1;
    let end = start + lower[start..].find("</title")?;
    let title = decode_entities(&text[start..end]);
    let title = clean(&title.split_whitespace().collect::<Vec<_>>().join(" "));
    // A page in another encoding decodes to U+FFFD; the folder name says more than that.
    (!title.is_empty() && !title.contains('\u{FFFD}')).then_some(title)
}

fn decode_entities(text: &str) -> String {
    // One pass, so the text an entity decodes to is not decoded again.
    static ENTITY: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"&(?:#[xX]([0-9a-fA-F]+)|#([0-9]+)|(lt|gt|quot|amp|nbsp));").expect("entity")
    });
    ENTITY
        .replace_all(text, |caps: &regex::Captures| {
            let code = match (caps.get(1), caps.get(2), caps.get(3)) {
                (Some(hex), ..) => u32::from_str_radix(hex.as_str(), 16).ok(),
                (_, Some(dec), _) => dec.as_str().parse().ok(),
                (.., Some(name)) => Some(match name.as_str() {
                    "lt" => '<',
                    "gt" => '>',
                    "quot" => '"',
                    "amp" => '&',
                    _ => ' ',
                } as u32),
                _ => None,
            };
            code.and_then(char::from_u32)
                .map_or_else(|| caps[0].to_owned(), String::from)
        })
        .into_owned()
}

#[cfg(test)]
mod tests {
    #[test]
    fn title_skips_scripts_comments_and_icons() {
        let page = "<html><head><script>// set before the <title> below parses\n</script>\
                    <!-- the <title> is stamped --><svg><title>icon</title></svg>\
                    <title>T3 Code (Beta)</title></head><body><title>late</title>";
        assert_eq!(
            super::title(page.as_bytes()).as_deref(),
            Some("T3 Code (Beta)")
        );
        assert_eq!(
            super::title("<head><title>Plain</title>".as_bytes()).as_deref(),
            Some("Plain")
        );
        let written = "<head><script>document.write('<script src=x></'+'script>')</script>\
                       <title>After</title></head>";
        assert_eq!(super::title(written.as_bytes()).as_deref(), Some("After"));
        assert_eq!(super::title("<head><svg><title>icon".as_bytes()), None);
    }
}
