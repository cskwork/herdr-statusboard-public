//! Agent briefs: what each agent was asked, what it answered and what it asks back, kept as
//! Herdr terminal labels so the agent board can show them without opening the agent.
//!
//! `brief hook`  a Claude Code or Codex hook (UserPromptSubmit and Stop; Claude Code also
//!               Notification and StopFailure). Reads the hook JSON on stdin and labels the
//!               terminal in HC_TERMINAL_ID. Prints nothing and always succeeds: a hook must
//!               never get in the agent's way, and UserPromptSubmit output becomes context.
//! `brief scan`  fills the briefs of this computer's running Claude Code agents from their
//!               transcripts, for agents started before the hook was set up.
//!
//! Labels: brief.goal, brief.req, brief.result, brief.q (the question the last answer asks),
//! brief.wait (what a permission or question dialog asks), brief.err (the error that ended
//! the turn), brief.at (epoch ms), brief.src (`hook` or `scan`), brief.sid (the agent session
//! that wrote them) and brief.app (`claude-code` or `codex`). A new session starts a new brief.

use crate::common::{find_hc, items, limited, parse_ts, Captured, Config, Exit, Result};
use regex::Regex;
use serde_json::Value;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const GOAL: &str = "brief.goal";
const REQ: &str = "brief.req";
const RESULT: &str = "brief.result";
const QUESTION: &str = "brief.q";
const WAIT: &str = "brief.wait";
const ERROR: &str = "brief.err";
const AT: &str = "brief.at";
const SOURCE: &str = "brief.src";
const SESSION: &str = "brief.sid";
const APP: &str = "brief.app";
const ALL: [&str; 10] = [
    GOAL, REQ, RESULT, QUESTION, WAIT, ERROR, AT, SOURCE, SESSION, APP,
];

const MAX_RESULT: usize = 220;
const MAX_LINE: usize = 140;
/// Enough of a transcript's end for the last answer, the title and the last prompt.
const TAIL_BYTES: u64 = 1_500_000;
/// Two hc calls per hook event must finish well inside the hook's 10 second limit.
const HC_TIMEOUT: Duration = Duration::from_secs(3);
/// How far up the process tree a hook looks for the agent that fired it.
const MAX_ANCESTORS: usize = 8;

type Labels = Vec<(&'static str, String)>;

pub fn run(cfg: &Config, args: &[String]) -> Result {
    match args {
        [mode] if mode == "hook" => {
            hook(cfg);
            Ok(())
        }
        [mode] if mode == "scan" => scan(cfg),
        _ => Err(Exit::new(2, "사용법: herdr-statusboard brief hook|scan")),
    }
}

fn hook(cfg: &Config) {
    let terminal = cfg.get("HC_TERMINAL_ID");
    if terminal.is_empty() {
        return;
    }
    let mut input = String::new();
    if std::io::stdin().read_to_string(&mut input).is_err() {
        return;
    }
    let Ok(event) = serde_json::from_str::<Value>(&input) else {
        return;
    };
    let Some(hc) = find_hc(cfg) else {
        return;
    };
    let Some(term) = hc_json(cfg, &hc, &["get", terminal, "--json"]) else {
        return;
    };
    if !own_event(&term) {
        return;
    }
    let have = &term["labels"];
    let fresh = have[SESSION].as_str().unwrap_or("") != event["session_id"].as_str().unwrap_or("");
    let has_goal = !fresh && have[GOAL].as_str().is_some_and(|goal| !goal.is_empty());
    let goal = || {
        event["transcript_path"]
            .as_str()
            .and_then(|path| read_transcript(Path::new(path)))
            .map(|transcript| transcript.goal)
            .unwrap_or_default()
    };
    let mut labels = hook_labels(&event, now_ms(), has_goal, goal);
    if labels.is_empty() {
        return;
    }
    if fresh {
        reset(&mut labels);
    }
    set_labels(cfg, &hc, terminal, &labels);
}

/// A hook runs as a child of the agent that fired it, sometimes through a shell. A plain
/// subprocess agent (`claude -p`, `codex exec`) inherits HC_TERMINAL_ID from the agent that
/// started it, so the first ancestor that is not a shell must be the terminal's foreground
/// process. An event that cannot be traced to it is not the terminal's.
fn own_event(term: &Value) -> bool {
    let Some(foreground) = term["foreground"]["pid"]
        .as_u64()
        .and_then(|pid| u32::try_from(pid).ok())
    else {
        return false;
    };
    let Some((mut pid, _)) = process(std::process::id()) else {
        return false;
    };
    for _ in 0..MAX_ANCESTORS {
        if pid == foreground {
            return true;
        }
        match process(pid) {
            Some((parent, name)) if parent > 1 && is_shell(&name) => pid = parent,
            _ => return false,
        }
    }
    false
}

fn is_shell(name: &str) -> bool {
    let name = name
        .rsplit('/')
        .next()
        .unwrap_or(name)
        .trim_start_matches('-');
    matches!(name, "sh" | "bash" | "zsh" | "dash" | "ksh" | "fish")
}

/// The parent and the name of a process.
#[cfg(target_os = "macos")]
fn process(pid: u32) -> Option<(u32, String)> {
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
    // SAFETY: proc_pidinfo writes at most `size` bytes into `info`.
    let read = unsafe {
        libc::proc_pidinfo(
            pid as libc::c_int,
            libc::PROC_PIDTBSDINFO,
            0,
            (&mut info as *mut libc::proc_bsdinfo).cast(),
            size,
        )
    };
    if read != size {
        return None;
    }
    let name: Vec<u8> = info
        .pbi_comm
        .iter()
        .take_while(|&&c| c != 0)
        .map(|&c| c as u8)
        .collect();
    Some((info.pbi_ppid, String::from_utf8_lossy(&name).into_owned()))
}

#[cfg(target_os = "linux")]
fn process(pid: u32) -> Option<(u32, String)> {
    let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let (head, tail) = stat.rsplit_once(')')?;
    let name = head.split_once('(')?.1.to_owned();
    let parent = tail.split_whitespace().nth(1)?.parse().ok()?;
    Some((parent, name))
}

/// Elsewhere (Windows) the hook cannot trace its agent, so it writes nothing.
#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn process(_pid: u32) -> Option<(u32, String)> {
    None
}

/// Adds an empty value for every brief label not set, so an old session's brief goes away.
fn reset(labels: &mut Labels) {
    for key in ALL {
        if !labels.iter().any(|(set, _)| *set == key) {
            labels.push((key, String::new()));
        }
    }
}

/// The labels one hook event sets. `goal` reads the session title, only for Stop.
fn hook_labels(event: &Value, now: u128, has_goal: bool, goal: impl FnOnce() -> String) -> Labels {
    // A subagent's events are not the agent in this terminal.
    if event.get("agent_id").is_some_and(|id| !id.is_null()) {
        return Vec::new();
    }
    let text = |key: &str| event[key].as_str().unwrap_or("");
    let mut labels: Labels = match text("hook_event_name") {
        "UserPromptSubmit" => {
            let Some(req) = prompt_line(text("prompt")) else {
                return Vec::new();
            };
            let mut labels = vec![
                (QUESTION, String::new()),
                (WAIT, String::new()),
                (ERROR, String::new()),
            ];
            if !has_goal {
                labels.push((GOAL, req.clone()));
            }
            labels.push((REQ, req));
            labels
        }
        "Stop" => {
            let mut labels = vec![(WAIT, String::new())];
            let (result, question) = summarize(text("last_assistant_message"));
            if !result.is_empty() {
                labels.push((RESULT, result));
                labels.push((QUESTION, question));
            }
            let goal = goal();
            if !goal.is_empty() {
                labels.push((GOAL, clip(&goal, MAX_LINE)));
            }
            labels
        }
        "Notification"
            if matches!(
                text("notification_type"),
                "permission_prompt" | "elicitation_dialog"
            ) =>
        {
            vec![(WAIT, clip(text("message"), MAX_LINE))]
        }
        "StopFailure" => {
            let detail = text("error_details");
            let error = if detail.is_empty() {
                text("error").to_owned()
            } else {
                format!("{}: {detail}", text("error"))
            };
            vec![(ERROR, clip(&error, MAX_LINE))]
        }
        _ => return Vec::new(),
    };
    labels.push((AT, now.to_string()));
    labels.push((SOURCE, "hook".to_owned()));
    labels.push((SESSION, text("session_id").to_owned()));
    // Codex adds turn_id to every hook input; Claude Code does not send it.
    let app = if event.get("turn_id").is_some() {
        "codex"
    } else {
        "claude-code"
    };
    labels.push((APP, app.to_owned()));
    labels
}

fn scan(cfg: &Config) -> Result {
    let hc = find_hc(cfg).ok_or_else(|| Exit::new(1, "herdr-core(hc)를 찾지 못했습니다."))?;
    let list = hc_json(cfg, &hc, &["ls", "--json"])
        .ok_or_else(|| Exit::new(1, "hc ls --json에 실패했습니다."))?;
    let claude = claude_home(cfg);
    let projects = project_dirs(&claude);
    let mut out = std::io::stdout();
    for term in items(&list["terminals"]) {
        let address = term["address"].as_str().unwrap_or("");
        // Other computers' transcripts are not here; their hooks write their briefs.
        if term["agent"] != "claude-code" || address.is_empty() || address.contains('/') {
            continue;
        }
        let outcome = scan_one(cfg, &hc, &claude, &projects, address);
        // A reader that stops early (`| head`) must not stop the scan.
        let _ = writeln!(out, "{address}\t{outcome}");
    }
    Ok(())
}

fn scan_one(
    cfg: &Config,
    hc: &Path,
    claude: &Path,
    projects: &[PathBuf],
    address: &str,
) -> &'static str {
    let Some(term) = hc_json(cfg, hc, &["get", address, "--json"]) else {
        return "gone";
    };
    let have = &term["labels"];
    let Some(session) = term["foreground"]["pid"]
        .as_u64()
        .and_then(|pid| claude_session(claude, pid))
    else {
        return "no session";
    };
    let id = session["sessionId"].as_str().unwrap_or("");
    let same = have[SESSION].as_str().unwrap_or("") == id;
    // Its hook keeps this session current, from the live answer rather than the transcript.
    if same && have[SOURCE] == "hook" {
        return "hook";
    }
    let Some(path) = find_transcript(projects, id) else {
        return "no transcript";
    };
    let Some(transcript) = read_transcript(&path) else {
        return "unreadable";
    };
    let (result, question) = summarize(&transcript.answer);
    let req = first_line(&transcript.req);
    let goal = [
        transcript.goal.as_str(),
        session["name"].as_str().unwrap_or(""),
        req.as_str(),
    ]
    .into_iter()
    .find(|goal| !goal.is_empty())
    .map(|goal| clip(goal, MAX_LINE))
    .unwrap_or_default();
    let found: Labels = vec![
        (GOAL, goal),
        (REQ, req),
        (RESULT, result),
        (QUESTION, question),
        (SESSION, id.to_owned()),
        (APP, "claude-code".to_owned()),
    ];
    let at = || {
        transcript
            .answer_at
            .or_else(|| mtime_ms(&path))
            .unwrap_or_else(now_ms)
    };
    let changed = scan_changes(have, found, same, at);
    if changed.is_empty() {
        return "same";
    }
    if set_labels(cfg, hc, address, &changed) {
        "updated"
    } else {
        "label failed"
    }
}

/// The labels a scan writes: those that changed, or for a new session all of them, with the
/// rest cleared so the old session's brief goes away. Nothing when nothing changed.
fn scan_changes(have: &Value, found: Labels, same: bool, at: impl FnOnce() -> u128) -> Labels {
    let mut changed: Labels = found
        .into_iter()
        .filter(|(key, value)| !same || have[*key].as_str().unwrap_or("") != value.as_str())
        .collect();
    if changed.is_empty() {
        return changed;
    }
    changed.push((AT, at().to_string()));
    changed.push((SOURCE, "scan".to_owned()));
    if !same {
        reset(&mut changed);
    }
    changed
}

// ---------- Herdr ----------

/// Runs hc and returns its output when it exits with 0.
fn hc_run<S: AsRef<std::ffi::OsStr>>(cfg: &Config, hc: &Path, args: &[S]) -> Option<Captured> {
    let mut command = cfg.command(&hc.to_string_lossy());
    command.args(args);
    let out = limited(
        &mut command,
        Some(HC_TIMEOUT),
        false,
        Duration::from_millis(100),
    )
    .ok()?;
    (out.code == 0).then_some(out)
}

fn hc_json(cfg: &Config, hc: &Path, args: &[&str]) -> Option<Value> {
    serde_json::from_slice(&hc_run(cfg, hc, args)?.stdout).ok()
}

fn set_labels(cfg: &Config, hc: &Path, terminal: &str, labels: &Labels) -> bool {
    let mut args = vec!["label".to_owned(), terminal.to_owned()];
    args.extend(labels.iter().map(|(key, value)| format!("{key}={value}")));
    hc_run(cfg, hc, &args).is_some()
}

// ---------- Claude Code files ----------

fn claude_home(cfg: &Config) -> PathBuf {
    match cfg.get("CLAUDE_CONFIG_DIR") {
        "" => cfg.home().join(".claude"),
        dir => PathBuf::from(dir),
    }
}

/// Claude Code keeps the live session of each process in `sessions/<pid>.json`.
fn claude_session(claude: &Path, pid: u64) -> Option<Value> {
    let path = claude.join("sessions").join(format!("{pid}.json"));
    serde_json::from_slice(&fs::read(path).ok()?).ok()
}

fn project_dirs(claude: &Path) -> Vec<PathBuf> {
    fs::read_dir(claude.join("projects"))
        .map(|dirs| dirs.flatten().map(|dir| dir.path()).collect())
        .unwrap_or_default()
}

/// `projects/<folder>/<session>.jsonl`; the newest when a session moved between folders.
fn find_transcript(projects: &[PathBuf], session: &str) -> Option<PathBuf> {
    let name = format!("{session}.jsonl");
    projects
        .iter()
        .map(|dir| dir.join(&name))
        .filter(|path| path.is_file())
        .max_by_key(|path| mtime_ms(path).unwrap_or(0))
}

#[derive(Default)]
struct Transcript {
    goal: String,
    req: String,
    answer: String,
    answer_at: Option<u128>,
}

/// The session title, the last prompt and the last answer from a transcript's end.
fn read_transcript(path: &Path) -> Option<Transcript> {
    let mut file = File::open(path).ok()?;
    let size = file.metadata().ok()?.len();
    let start = size.saturating_sub(TAIL_BYTES);
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).ok()?;
    Some(parse_transcript(
        &String::from_utf8_lossy(&bytes),
        start > 0,
    ))
}

fn parse_transcript(text: &str, cut: bool) -> Transcript {
    let mut transcript = Transcript::default();
    // A tail read starts inside a line.
    for line in text.lines().skip(usize::from(cut)) {
        let prompt = line.contains("\"type\":\"user\"") && !line.contains("\"tool_result\"");
        if !(prompt
            || line.contains("\"assistant\"")
            || line.contains("\"ai-title\"")
            || line.contains("\"last-prompt\""))
        {
            continue;
        }
        let Ok(row) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        match row["type"].as_str() {
            Some("ai-title") => {
                if let Some(title) = row["aiTitle"].as_str() {
                    transcript.goal = title.to_owned();
                }
            }
            Some("last-prompt") => {
                if let Some(req) = row["lastPrompt"].as_str().and_then(prompt_line) {
                    transcript.req = req;
                }
            }
            Some("user") if row["isMeta"] != true => {
                if let Some(req) = row["message"]["content"].as_str().and_then(prompt_line) {
                    transcript.req = req;
                }
            }
            Some("assistant") if row["isSidechain"] != true => {
                let text = items(&row["message"]["content"])
                    .iter()
                    .filter(|part| part["type"] == "text")
                    .filter_map(|part| part["text"].as_str())
                    .collect::<Vec<_>>()
                    .join("\n");
                if !text.trim().is_empty() {
                    transcript.answer = text;
                    transcript.answer_at = parse_ts(&row["timestamp"])
                        .and_then(|time| u128::try_from(time.timestamp_millis()).ok());
                }
            }
            _ => {}
        }
    }
    transcript
}

// ---------- text ----------

static FENCE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?s)```.*?```").unwrap());
static HEADING: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^[ \t]*#{1,6}[ \t].*$").unwrap());
static TABLE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?m)^[ \t]*\|.*$").unwrap());
static LINK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\[([^\]]+)\]\([^)]+\)").unwrap());
static MARKUP: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?m)\*\*|__|`|^[ \t]*[-*+][ \t]+|^[ \t]*\d+\.[ \t]+|^[ \t]*>[ \t]?").unwrap()
});
static HC_TAG: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?s)^<hc(?:\s[^>]*)?>(.*?)(?:</hc>|$)").unwrap());
static PARAGRAPH: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\n[ \t]*\n").unwrap());

/// The first one or two sentences of the answer's first paragraph, and the last question it
/// asks (in its last two paragraphs). Headings, tables and code blocks are not results.
fn summarize(answer: &str) -> (String, String) {
    let body = FENCE.replace_all(answer, " ");
    let body = HEADING.replace_all(&body, "");
    let body = TABLE.replace_all(&body, "");
    let body = LINK.replace_all(&body, "$1");
    let body = MARKUP.replace_all(&body, "");
    let paragraphs: Vec<&str> = PARAGRAPH
        .split(&body)
        .map(str::trim)
        .filter(|paragraph| !paragraph.is_empty())
        .collect();
    let Some(first) = paragraphs.first() else {
        return (String::new(), String::new());
    };
    let result = sentences(&first.replace('\n', " "))
        .into_iter()
        .take(2)
        .collect::<Vec<_>>()
        .join(" ");
    let tail = paragraphs[paragraphs.len().saturating_sub(2)..].join("\n");
    let question = tail
        .lines()
        .flat_map(sentences)
        .rfind(|sentence| sentence.ends_with('?') || sentence.ends_with('？'))
        .unwrap_or_default();
    (clip(&result, MAX_RESULT), clip(&question, MAX_LINE))
}

/// Sentences end at . ! ? or 。 followed by a space; "v0.1" and "13:00" stay whole.
fn sentences(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut current = String::new();
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        current.push(c);
        let ends = matches!(c, '.' | '!' | '?' | '。' | '？');
        if ends && chars.peek().is_none_or(|next| next.is_whitespace()) {
            let sentence = current.trim();
            if !sentence.is_empty() {
                out.push(sentence.to_owned());
            }
            current.clear();
        }
    }
    let rest = current.trim();
    if !rest.is_empty() {
        out.push(rest.to_owned());
    }
    out
}

/// A request's first line. Messages sent with `hc send` arrive as `<hc from="t7">…</hc>`;
/// prompts the agent injects itself (task notifications, commands) start with another tag.
fn prompt_line(prompt: &str) -> Option<String> {
    let prompt = prompt.trim();
    let prompt = HC_TAG
        .captures(prompt)
        .and_then(|found| found.get(1))
        .map_or(prompt, |inner| inner.as_str());
    let line = first_line(prompt);
    (!line.is_empty() && !line.starts_with('<')).then_some(line)
}

/// One line of at most `limit` characters.
fn clip(text: &str, limit: usize) -> String {
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if text.chars().count() <= limit {
        return text;
    }
    let cut: String = text.chars().take(limit.saturating_sub(1)).collect();
    format!("{}…", cut.trim_end())
}

fn first_line(text: &str) -> String {
    text.lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(|line| clip(line, MAX_LINE))
        .unwrap_or_default()
}

fn now_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |time| time.as_millis())
}

fn mtime_ms(path: &Path) -> Option<u128> {
    let modified = fs::metadata(path).ok()?.modified().ok()?;
    Some(modified.duration_since(UNIX_EPOCH).ok()?.as_millis())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn get<'a>(labels: &'a Labels, key: &str) -> Option<&'a str> {
        labels
            .iter()
            .find(|(k, _)| *k == key)
            .map(|(_, v)| v.as_str())
    }

    #[test]
    fn summary_takes_two_sentences_and_the_last_question() {
        let answer = "## 결과\n\n**테스트** 결과입니다. v0.1을 13:00에 올렸습니다. 세 번째 문장은 빠집니다.\n\n\
                      - 목록 항목\n\n| a | b |\n\n```sh\nrm -rf x?\n```\n\n이대로 진행할까요?";
        let (result, question) = summarize(answer);
        assert_eq!(result, "테스트 결과입니다. v0.1을 13:00에 올렸습니다.");
        assert_eq!(question, "이대로 진행할까요?");
    }

    #[test]
    fn summary_without_question_and_with_links() {
        let (result, question) = summarize("Fixed [the bug](https://x.test/1) in `main.rs`.");
        assert_eq!(result, "Fixed the bug in main.rs.");
        assert_eq!(question, "");
        assert_eq!(summarize("  \n\n "), (String::new(), String::new()));
    }

    #[test]
    fn question_ignores_earlier_paragraphs() {
        let (_, question) = summarize("Why? Because.\n\nmiddle\n\nlast. done.");
        assert_eq!(question, "");
    }

    #[test]
    fn clip_counts_characters_not_bytes() {
        assert_eq!(clip("가나다라마", 5), "가나다라마");
        assert_eq!(clip("가나다라마바", 5), "가나다라…");
        assert_eq!(clip(" a \n b ", 10), "a b");
    }

    #[test]
    fn prompt_sets_request_and_first_goal() {
        let event =
            json!({"hook_event_name": "UserPromptSubmit", "prompt": "\n  fix the build\nmore"});
        let labels = hook_labels(&event, 7, false, String::new);
        assert_eq!(get(&labels, REQ), Some("fix the build"));
        assert_eq!(get(&labels, GOAL), Some("fix the build"));
        assert_eq!(get(&labels, QUESTION), Some(""));
        assert_eq!(get(&labels, AT), Some("7"));
        assert_eq!(get(&labels, SOURCE), Some("hook"));
        let labels = hook_labels(&event, 7, true, String::new);
        assert_eq!(get(&labels, GOAL), None);
    }

    #[test]
    fn hc_messages_keep_their_text() {
        assert_eq!(
            prompt_line("<hc from=\"t12k\">Reply now.\nsecond line</hc>").as_deref(),
            Some("Reply now.")
        );
        assert_eq!(prompt_line("<hc>plain</hc>").as_deref(), Some("plain"));
        let two = "<hc from=\"t1\">first</hc>\n<hc from=\"t2\">second</hc>";
        assert_eq!(prompt_line(two).as_deref(), Some("first"));
        assert_eq!(prompt_line("<hc>open").as_deref(), Some("open"));
        assert_eq!(prompt_line("<command-name>/model</command-name>"), None);
        assert_eq!(prompt_line("  \n "), None);
    }

    #[test]
    fn injected_prompts_and_subagents_change_nothing() {
        let tagged =
            json!({"hook_event_name": "UserPromptSubmit", "prompt": "<task-notification>x"});
        assert!(hook_labels(&tagged, 1, false, String::new).is_empty());
        let sub =
            json!({"hook_event_name": "Stop", "agent_id": "a1", "last_assistant_message": "Done."});
        assert!(hook_labels(&sub, 1, false, String::new).is_empty());
        let other = json!({"hook_event_name": "PreToolUse"});
        assert!(hook_labels(&other, 1, false, String::new).is_empty());
    }

    #[test]
    fn events_name_their_session_and_agent() {
        let claude = json!({"hook_event_name": "Stop", "session_id": "s1", "last_assistant_message": "Done."});
        let labels = hook_labels(&claude, 1, true, String::new);
        assert_eq!(get(&labels, SESSION), Some("s1"));
        assert_eq!(get(&labels, APP), Some("claude-code"));
        let codex = json!({"hook_event_name": "Stop", "session_id": "s2", "turn_id": "t", "last_assistant_message": "Done."});
        assert_eq!(
            get(&hook_labels(&codex, 1, true, String::new), APP),
            Some("codex")
        );
    }

    #[test]
    fn reset_clears_every_label_not_set() {
        let mut labels: Labels = vec![(REQ, "new ask".to_owned()), (SESSION, "s2".to_owned())];
        reset(&mut labels);
        assert_eq!(labels.len(), ALL.len());
        assert_eq!(get(&labels, REQ), Some("new ask"));
        assert_eq!(get(&labels, RESULT), Some(""));
        assert_eq!(get(&labels, GOAL), Some(""));
    }

    #[test]
    fn only_the_foreground_process_owns_events() {
        assert!(is_shell("zsh") && is_shell("-bash") && is_shell("/bin/sh"));
        assert!(!is_shell("claude") && !is_shell("codex") && !is_shell("node"));
        assert!(!own_event(&json!({})));
        if cfg!(any(target_os = "macos", target_os = "linux")) {
            // The test binary's parent (cargo) is not a shell: it owns the event, nothing above does.
            let (parent, name) = process(std::process::id()).expect("own process");
            assert!(!name.is_empty());
            assert!(own_event(&json!({"foreground": {"pid": parent}})));
            let (grandparent, _) = process(parent).expect("parent process");
            assert!(!own_event(&json!({"foreground": {"pid": grandparent}})));
        }
    }

    #[test]
    fn scan_writes_changes_and_whole_new_sessions() {
        let have = json!({"brief.goal": "Fix", "brief.result": "Done.", "brief.q": "Next?",
                          "brief.sid": "s1", "brief.app": "claude-code"});
        let found = || -> Labels {
            vec![
                (GOAL, "Fix".to_owned()),
                (RESULT, "Done.".to_owned()),
                (APP, "claude-code".to_owned()),
            ]
        };
        assert!(scan_changes(&have, found(), true, || 5).is_empty());
        let mut next = found();
        next[1].1 = "Pushed.".to_owned();
        let labels = scan_changes(&have, next, true, || 5);
        assert_eq!(get(&labels, RESULT), Some("Pushed."));
        assert_eq!(get(&labels, GOAL), None);
        assert_eq!(get(&labels, AT), Some("5"));
        // A new session keeps the values it found, even equal ones, and clears the rest.
        let labels = scan_changes(&have, found(), false, || 5);
        assert_eq!(get(&labels, GOAL), Some("Fix"));
        assert_eq!(get(&labels, APP), Some("claude-code"));
        assert_eq!(get(&labels, QUESTION), Some(""));
        assert_eq!(get(&labels, SOURCE), Some("scan"));
        assert_eq!(labels.len(), ALL.len());
    }

    #[test]
    fn stop_sets_result_question_and_title() {
        let event = json!({"hook_event_name": "Stop", "last_assistant_message": "Done. Next?"});
        let labels = hook_labels(&event, 1, true, || "Build fix".to_owned());
        assert_eq!(get(&labels, RESULT), Some("Done. Next?"));
        assert_eq!(get(&labels, QUESTION), Some("Next?"));
        assert_eq!(get(&labels, GOAL), Some("Build fix"));
        assert_eq!(get(&labels, WAIT), Some(""));
        // Codex can send a null message: the last result stays.
        let empty =
            json!({"hook_event_name": "Stop", "last_assistant_message": null, "turn_id": "t"});
        let labels = hook_labels(&empty, 1, true, String::new);
        assert_eq!(get(&labels, RESULT), None);
    }

    #[test]
    fn dialogs_and_failures() {
        let ask = json!({"hook_event_name": "Notification", "notification_type": "permission_prompt",
                         "message": "Claude needs your permission to use Bash"});
        let labels = hook_labels(&ask, 1, true, String::new);
        assert_eq!(
            get(&labels, WAIT),
            Some("Claude needs your permission to use Bash")
        );
        let idle = json!({"hook_event_name": "Notification", "notification_type": "idle_prompt"});
        assert!(hook_labels(&idle, 1, true, String::new).is_empty());
        let fail = json!({"hook_event_name": "StopFailure", "error": "rate_limit",
                          "error_details": "429 Too Many Requests"});
        let labels = hook_labels(&fail, 1, true, String::new);
        assert_eq!(
            get(&labels, ERROR),
            Some("rate_limit: 429 Too Many Requests")
        );
    }

    #[test]
    fn transcript_keeps_the_last_title_prompt_and_main_answer() {
        let rows = [
            json!({"type": "ai-title", "aiTitle": "Old title"}),
            json!({"type": "assistant", "timestamp": "2026-12-20T04:00:20.000Z",
                   "message": {"content": [{"type": "text", "text": "First answer."}]}}),
            json!({"type": "assistant", "message": {"content": [{"type": "tool_use", "name": "Bash"}]}}),
            json!({"type": "assistant", "isSidechain": true,
                   "message": {"content": [{"type": "text", "text": "Subagent text."}]}}),
            json!({"type": "user", "message": {"content": "<hc from=\"t1\">first ask</hc>"}}),
            json!({"type": "user", "message": {"content": [{"type": "tool_result", "content": "x"}]}}),
            json!({"type": "user", "isMeta": true, "message": {"content": "meta"}}),
            json!({"type": "last-prompt", "lastPrompt": "check it"}),
            json!({"type": "last-prompt"}),
            json!({"type": "ai-title", "aiTitle": "New title"}),
        ];
        let text = rows
            .iter()
            .map(Value::to_string)
            .collect::<Vec<_>>()
            .join("\n");
        let cut = format!("{{\"partial\n{text}");
        for (input, skip) in [(text.as_str(), false), (cut.as_str(), true)] {
            let transcript = parse_transcript(input, skip);
            assert_eq!(transcript.goal, "New title");
            assert_eq!(transcript.req, "check it");
            assert_eq!(transcript.answer, "First answer.");
            assert_eq!(transcript.answer_at, Some(1_797_739_220_000));
        }
    }
}
