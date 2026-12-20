use crate::common::{
    executable, exit_code, find_bin, find_hc, in_cwd, items, limited, Config, Exit, Result,
};
use serde_json::{json, Value};
use std::fs::{self, File, OpenOptions};
use std::io::Write;
#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;
#[cfg(unix)]
use std::os::unix::io::AsRawFd;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

fn raw(value: &Value) -> String {
    value
        .as_str()
        .map_or_else(|| value.to_string(), str::to_owned)
}

fn diagnostic(message: impl std::fmt::Display) -> Exit {
    // Keep the legacy diagnostic for malformed replies from the app and core.
    Exit::new(5, format!("jq: error (at <stdin>:0): {message}"))
}

fn json_type(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

fn field<'a>(value: &'a Value, key: &str) -> Result<&'a Value> {
    if value.is_object() || value.is_null() {
        return Ok(&value[key]);
    }
    Err(diagnostic(format!(
        "Cannot index {} with string ({key:?})",
        json_type(value)
    )))
}

fn elements(value: &Value) -> Result<Vec<&Value>> {
    match value {
        Value::Array(values) => Ok(values.iter().collect()),
        Value::Object(values) => Ok(values.values().collect()),
        _ => Err(diagnostic(format!(
            "Cannot iterate over {} ({value})",
            json_type(value)
        ))),
    }
}

fn alternative(value: &Value) -> String {
    if value.is_null() || value == &Value::Bool(false) {
        String::new()
    } else {
        raw(value)
    }
}

/// Spaces on this computer. The app also lists the spaces of connected machines, with
/// `machine` set and ids prefixed `<machine>/`; the board never matches or touches those.
fn spaces(doc: &Value) -> Result<Vec<&Value>> {
    Ok(elements(field(doc, "spaces")?)?
        .into_iter()
        .filter(|space| is_local(space))
        .collect())
}

fn is_local(space: &Value) -> bool {
    let machine = &space["machine"];
    (machine.is_null() || machine == "") && !raw(&space["id"]).contains('/')
}

fn named_tab<'a>(doc: &'a Value, name: &str, tab: &str) -> Result<Option<&'a Value>> {
    let mut matched = None;
    for space in spaces(doc)? {
        if field(space, "name")? == name {
            for entry in elements(field(space, "tabs")?)? {
                if field(entry, "name")? == tab {
                    matched = matched.or(Some(entry));
                }
            }
        }
    }
    Ok(matched)
}

/// The files of one mod in `mods/<name>/`, built into the binary: `mod.json`, `main.js` and
/// any extra files named after the mod (icons).
macro_rules! mod_files {
    ($name:literal $(, $extra:literal)*) => {
        &[
            (
                "mod.json",
                include_bytes!(concat!("../mods/", $name, "/mod.json")).as_slice(),
            ),
            (
                "main.js",
                include_bytes!(concat!("../mods/", $name, "/main.js")).as_slice(),
            ),
            $((
                $extra,
                include_bytes!(concat!("../mods/", $name, "/", $extra)).as_slice(),
            ),)*
        ]
    };
}

type ModFiles = &'static [(&'static str, &'static [u8])];

/// The bottom panel, which `up` needs, the optional agent board that `herdr-statusboard brief`
/// feeds, and the optional statusboard window that `env --json` feeds: (name, required, files).
const MODS: [(&str, bool, ModFiles); 3] = [
    ("statusboard-agents", true, mod_files!("statusboard-agents")),
    ("agent-board", false, mod_files!("agent-board")),
    (
        "statusboard",
        false,
        mod_files!("statusboard", "statusboard.svg"),
    ),
];

fn sync_mod(cfg: &Config) -> Result {
    let default = cfg.home().join(".config/herdr-app");
    let root = in_cwd(
        cfg,
        Path::new(cfg.default("HERDR_APP_HOME", &default.to_string_lossy())),
    );
    for (name, required, files) in MODS {
        let dest = root.join("mods").join(name);
        let marker = dest.join(".herdr-statusboard-managed");
        if dest.is_symlink() || (dest.exists() && !marker.is_file()) {
            // An optional mod leaves someone else's folder of that name as it is.
            if !required {
                continue;
            }
            return Err(Exit::new(
                1,
                format!(
                    "관리 대상이 아닌 패널 경로가 이미 있습니다: {} (직접 확인 후 옮기세요)",
                    dest.display()
                ),
            ));
        }
        fs::create_dir_all(&dest)
            .map_err(|err| Exit::new(1, format!("mkdir: {}: {err}", dest.display())))?;
        for &(file, content) in files {
            let path = dest.join(file);
            if !fs::read(&path).is_ok_and(|existing| existing == content) {
                let mut options = OpenOptions::new();
                #[cfg(unix)]
                options.mode(0o644);
                options
                    .create(true)
                    .truncate(true)
                    .write(true)
                    .open(&path)
                    .and_then(|mut file| file.write_all(content))
                    .map_err(|err| Exit::new(1, format!("cp: {}: {err}", path.display())))?;
            }
        }
        File::create(&marker)
            .map_err(|err| Exit::new(1, format!("{}: {err}", marker.display())))?;
    }
    Ok(())
}

enum Occupant {
    Board(String),
    Idle,
    /// The core has not reported the foreground program yet (a terminal still starting).
    Unknown(String),
    Busy(String),
}

struct App<'a> {
    cfg: &'a Config,
    config_path: &'a Path,
    executable: String,
    name: &'a str,
    tab: &'a str,
    bottom: &'a str,
    quota_side: bool,
    factory: bool,
}

impl App<'_> {
    fn call(&self, args: &[&str]) -> Result<String> {
        let output = self
            .cfg
            .command(&self.executable)
            .args(args)
            .stderr(Stdio::inherit())
            .output()
            .map_err(|err| {
                Exit::new(
                    if err.kind() == std::io::ErrorKind::NotFound {
                        127
                    } else {
                        126
                    },
                    format!("{}: {err}", self.executable),
                )
            })?;
        if !output.status.success() {
            return Err(Exit::new(exit_code(output.status), ""));
        }
        Ok(String::from_utf8_lossy(&output.stdout)
            .trim_end_matches('\n')
            .to_owned())
    }

    fn action(&self, args: &[&str]) -> Result<String> {
        let output = self.call(args)?;
        if let Ok(doc) = serde_json::from_str::<Value>(&output) {
            if !doc["error"].is_null() && doc["error"] != false {
                return Err(Exit::new(1, output));
            }
        }
        Ok(output)
    }

    fn list(&self) -> Result<Value> {
        let output = self.call(&["ls"])?;
        if output.trim().is_empty() {
            Ok(json!({"spaces": []}))
        } else {
            parse(&output)
        }
    }

    /// `ls` for polling a starting app: bounded in time, and its errors are not printed on
    /// every attempt.
    fn list_quietly(&self) -> Result<Value> {
        let mut ls = self.cfg.command(&self.executable);
        ls.arg("ls");
        let out = limited(
            &mut ls,
            Some(Duration::from_secs(10)),
            false,
            Duration::from_millis(200),
        )
        .map_err(|err| Exit::new(1, format!("{}: {err}", self.executable)))?;
        if out.timed_out || out.code != 0 {
            let reason = String::from_utf8_lossy(&out.stderr).trim().to_owned();
            return Err(Exit::new(
                1,
                format!("Herdr 앱이 응답하지 않습니다: {reason}"),
            ));
        }
        let output = String::from_utf8_lossy(&out.stdout);
        if output.trim().is_empty() {
            Ok(json!({"spaces": []}))
        } else {
            parse(output.trim_end_matches('\n'))
        }
    }

    #[cfg(unix)]
    fn argv(&self, command: &str) -> Result<String> {
        let path = std::env::current_exe()
            .and_then(fs::canonicalize)
            .map_err(|err| Exit::new(1, err.to_string()))?;
        Ok(json!([
            "/usr/bin/env",
            format!("HERDR_STATUSBOARD_CONFIG={}", self.config_path.display()),
            path,
            command
        ])
        .to_string())
    }

    /// Windows has no `env`: the config path goes in as `--config`. The path stays as started
    /// (canonicalize would give a `\\?\` path).
    #[cfg(windows)]
    fn argv(&self, command: &str) -> Result<String> {
        let path = std::env::current_exe().map_err(|err| Exit::new(1, err.to_string()))?;
        Ok(json!([
            path,
            crate::CONFIG_FLAG,
            self.config_path.display().to_string(),
            command
        ])
        .to_string())
    }

    fn top_count(&self) -> usize {
        1 + usize::from(self.quota_side) + usize::from(self.factory)
    }

    fn up(&self) -> Result {
        if self.bottom == "agents" {
            sync_mod(self.cfg)?;
        }
        let doc = self.list()?;
        let mut matching_space = None;
        for space in spaces(&doc)? {
            if field(space, "name")? == self.name {
                matching_space = matching_space.or(Some(space));
            }
        }
        if let Some(space) = matching_space {
            let first = raw(&space["tabs"][0]["terminals"][0]["terminal"]);
            if !first.is_empty() {
                self.call(&["do", "agent.focus", "--terminal", &first])?;
                println!("이미 있는 공간을 보여 줍니다: {}", self.name);
                if self.bottom == "agents"
                    && named_tab(&doc, self.name, self.tab)?
                        .is_some_and(|tab| items(&tab["terminals"]).len() > self.top_count())
                {
                    println!("참고: 하단 셸 칸을 에이전트 관제 표로 바꾸려면 'herdr-statusboard replace-bottom'을 실행하세요.");
                }
                return Ok(());
            }
        }
        let entry = self.argv(if self.factory { "factory" } else { "env" })?;
        let output = self.action(&[
            "do",
            "space.new",
            "--name",
            self.name,
            "--folder",
            self.cfg.default("WORK_FOLDER", self.cfg.get("HOME")),
            "--tab",
            self.tab,
            "--argv",
            &entry,
        ])?;
        let terminal = alternative(&parse(&output)?["terminal"]);
        let pane = self.pane_of(&terminal)?.ok_or_else(|| {
            Exit::new(
                1,
                format!("공간은 만들었지만 pane을 찾지 못했습니다: {output}"),
            )
        })?;
        let env = self.arrange(&pane)?;
        self.size(&pane, env.as_deref(), 0)?;
        println!("만들었습니다: {}", self.name);
        Ok(())
    }

    fn pane_of(&self, terminal: &str) -> Result<Option<String>> {
        let doc = self.list()?;
        let mut pane = None;
        for space in spaces(&doc)? {
            for tab in elements(field(space, "tabs")?)? {
                for item in elements(field(tab, "terminals")?)? {
                    if field(item, "terminal")? == terminal {
                        pane = pane.or(Some(raw(field(item, "pane")?)));
                    }
                }
            }
        }
        Ok(pane.filter(|pane| !pane.is_empty()))
    }

    /// Adds the bottom pane and the side boards next to the main board pane, then sizes them.
    /// Returns the env board pane when it sits beside the factory board.
    fn arrange(&self, pane: &str) -> Result<Option<String>> {
        match self.bottom {
            "agents" => {
                self.action(&[
                    "do",
                    "pane.split",
                    "--direction",
                    "down",
                    "--pane",
                    pane,
                    "--mod",
                    "statusboard-agents",
                ])?;
            }
            "shell" => {
                self.action(&["do", "pane.split", "--direction", "down", "--pane", pane])?;
            }
            _ => {}
        }
        let mut env = None;
        for (enabled, command) in [(self.quota_side, "quota"), (self.factory, "env")] {
            if enabled {
                let output = self.action(&[
                    "do",
                    "pane.split",
                    "--direction",
                    "right",
                    "--pane",
                    pane,
                    "--argv",
                    &self.argv(command)?,
                ])?;
                if command == "env" {
                    // Only ENV_PX needs this id; an odd reply just skips that resize.
                    env = serde_json::from_str::<Value>(&output)
                        .ok()
                        .map(|split| alternative(&split["pane"]))
                        .filter(|pane| !pane.is_empty());
                }
            }
        }
        Ok(env)
    }

    /// Sizes the main board pane. Herdr resizes only panes on screen; `retries` covers a tab
    /// that was just shown and is not drawn yet.
    fn size(&self, pane: &str, env: Option<&str>, retries: u32) -> Result {
        if self.bottom != "none" {
            let px = self.cfg.default("TOP_PX", "300");
            self.resize(pane, "down", px, retries)?;
        }
        if self.quota_side || self.factory {
            let px = self.cfg.default("MAIN_PX", "120");
            self.resize(pane, "right", px, retries)?;
        }
        // The env board splits off the main pane after the quota board, so it starts narrow.
        let env_px = self.cfg.default("ENV_PX", "0");
        // Without the quota board on its right, env is the last pane and cannot grow right.
        if let Some(env) = env.filter(|_| env_px != "0" && self.quota_side) {
            // Optional widening: the layout works without it.
            if self.resize(env, "right", env_px, retries).is_err() {
                println!("참고: ENV_PX만큼 환경 칸을 넓히지 못했습니다.");
            }
        }
        Ok(())
    }

    /// A refused resize changes nothing, so trying it again is safe.
    fn resize(&self, pane: &str, direction: &str, px: &str, retries: u32) -> Result {
        let args = [
            "do",
            "pane.resize",
            "--direction",
            direction,
            "--pane",
            pane,
            "--px",
            px,
        ];
        for attempt in 0.. {
            match self.call(&args) {
                Ok(_) => return Ok(()),
                Err(err) if attempt >= retries => return Err(err),
                Err(_) => std::thread::sleep(std::time::Duration::from_millis(100)),
            }
        }
        unreachable!()
    }

    fn roles(&self) -> Vec<&'static str> {
        let mut roles = if self.factory {
            vec!["factory", "env"]
        } else {
            vec!["env"]
        };
        if self.quota_side {
            roles.push("quota");
        }
        roles
    }

    /// What a board tab terminal runs: a board role, nothing (an idle shell), or something else.
    fn occupant(&self, hc: &Path, terminal: &str) -> Occupant {
        let mut get = self.cfg.command(&hc.to_string_lossy());
        get.args(["get", terminal, "--json"]);
        let info = limited(
            &mut get,
            Some(Duration::from_secs(5)),
            false,
            Duration::from_millis(200),
        )
        .ok()
        .filter(|out| !out.timed_out)
        .and_then(|out| serde_json::from_slice::<Value>(&out.stdout).ok());
        // The core may still be starting after a reboot; asking again later is safe.
        let Some(info) = info else {
            return Occupant::Unknown(format!("{terminal} 상태를 읽지 못함"));
        };
        // A terminal whose program has ended runs nothing. Its agent status may linger, so
        // decide by what runs, not by the status.
        let state = info["state"].as_str();
        if state == Some("finished")
            || !info["finished_ms"].is_null()
            || !info["exit_code"].is_null()
        {
            return Occupant::Idle;
        }
        if state.is_some_and(|state| state != "live") {
            return Occupant::Unknown(format!("{terminal} 상태 {}", raw(&info["state"])));
        }
        let fg = &info["foreground"];
        if !fg.is_object() {
            return Occupant::Unknown(format!("{terminal} 실행 프로그램을 아직 모름"));
        }
        let argv: Vec<&str> = items(&fg["argv"])
            .iter()
            .filter_map(Value::as_str)
            .collect();
        let program = argv.first().map_or("", |arg| program_name(arg));
        if program == "herdr-statusboard" {
            // Boards started on Windows name their config first: `--config <path> <role>`.
            let role = match argv.get(1) {
                Some(&crate::CONFIG_FLAG) => argv.get(3),
                role => role,
            };
            if let Some(role) = role.filter(|role| ["factory", "env", "quota"].contains(role)) {
                return Occupant::Board((*role).to_owned());
            }
        }
        let mut name = alternative(&fg["name"]);
        if name.is_empty() {
            if argv.is_empty() {
                return Occupant::Unknown(format!("{terminal} 실행 프로그램을 아직 모름"));
            }
            name = program.to_owned();
        }
        if !is_shell(&name)
            || !(own_shell(&info) || argv.iter().skip(1).all(|arg| arg.starts_with('-')))
        {
            return Occupant::Busy(format!("{terminal} '{name}' 실행 중"));
        }
        // A background job (`cmd &`) or a stopped one (Ctrl-Z) is a child of the shell.
        let pid = raw(if fg["pid"].is_null() {
            &info["pid"]
        } else {
            &fg["pid"]
        });
        match self.shell_has_children(&pid) {
            Some(false) => Occupant::Idle,
            Some(true) => Occupant::Busy(format!("{terminal} 셸에 작업이 남아 있음")),
            None => Occupant::Unknown(format!("{terminal} 셸의 작업을 확인하지 못함")),
        }
    }

    /// Whether the shell `pid` runs other programs; `None` when that cannot be told.
    #[cfg(unix)]
    fn shell_has_children(&self, pid: &str) -> Option<bool> {
        let mut pgrep = self.cfg.command("pgrep");
        pgrep.args(["-P", pid]);
        match limited(
            &mut pgrep,
            Some(Duration::from_secs(5)),
            false,
            Duration::from_millis(200),
        ) {
            Ok(out) if !out.timed_out && out.code == 1 && pid.parse::<u32>().is_ok() => Some(false),
            Ok(out) if !out.timed_out && out.code == 0 => Some(true),
            _ => None,
        }
    }

    #[cfg(windows)]
    fn shell_has_children(&self, pid: &str) -> Option<bool> {
        let pid: u32 = pid.parse().ok()?;
        let mut ps = self.cfg.command("powershell.exe");
        ps.args([
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            &format!("@(Get-CimInstance Win32_Process -Filter 'ParentProcessId={pid}').Count"),
        ]);
        let out = limited(
            &mut ps,
            Some(Duration::from_secs(10)),
            false,
            Duration::ZERO,
        )
        .ok()?;
        if out.timed_out || out.code != 0 {
            return None;
        }
        let count: u32 = String::from_utf8_lossy(&out.stdout).trim().parse().ok()?;
        Some(count > 0)
    }

    /// The board roles that are off in the tab: `None` when every board runs. When some
    /// are off, fails if another program runs in the tab, since a rebuild would end it.
    /// Terminals revived after a reboot may not report their program yet; asks those again
    /// until `deadline`.
    fn missing_roles(
        &self,
        tab: &Value,
        deadline: std::time::Instant,
    ) -> Result<Option<Vec<&'static str>>> {
        let hc = find_hc(self.cfg).ok_or_else(|| {
            Exit::new(
                1,
                "herdr-core(hc)를 찾지 못해 상황판 칸 상태를 확인할 수 없습니다.",
            )
        })?;
        let mut pending: Vec<String> = elements(field(tab, "terminals")?)?
            .into_iter()
            .map(|item| alternative(&item["terminal"]))
            .collect();
        let mut running = Vec::new();
        let mut busy = None;
        loop {
            let mut unknown = Vec::new();
            for terminal in pending {
                match self.occupant(&hc, &terminal) {
                    Occupant::Board(role) => running.push(role),
                    Occupant::Idle => {}
                    Occupant::Unknown(what) => unknown.push((terminal, what)),
                    Occupant::Busy(what) => busy = busy.or(Some(what)),
                }
            }
            let missing: Vec<_> = self
                .roles()
                .into_iter()
                .filter(|role| !running.iter().any(|run| run == role))
                .collect();
            if missing.is_empty() {
                return Ok(None);
            }
            if let Some(what) = busy {
                return Err(Exit::new(
                    1,
                    format!("상황판 탭에서 다른 작업이 실행 중이라 다시 만들지 않았습니다: {what}"),
                ));
            }
            let Some((_, what)) = unknown.first() else {
                return Ok(Some(missing));
            };
            if std::time::Instant::now() >= deadline {
                return Err(Exit::new(
                    1,
                    format!("상황판 탭 상태를 확인하지 못해 다시 만들지 않았습니다: {what}"),
                ));
            }
            std::thread::sleep(std::time::Duration::from_secs(1));
            pending = unknown.into_iter().map(|(terminal, _)| terminal).collect();
        }
    }

    /// Waits until the app answers and shows the board space (and its board tab), up to
    /// `wait` seconds.
    fn space_when_ready(&self, wait: u64) -> Result<Value> {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(wait);
        loop {
            // An app that is still starting may fail or answer with a partial document.
            let found = self.list_quietly().and_then(|doc| {
                Ok(spaces(&doc)?
                    .into_iter()
                    .find(|space| space["name"] == self.name)
                    .cloned())
            });
            let late = std::time::Instant::now() >= deadline;
            if let Ok(Some(space)) = &found {
                // The app may list a space before it restores the space's tabs. When waiting,
                // hold on until the board tab shows up, or the wait ends.
                let has_tab = items(&space["tabs"])
                    .iter()
                    .any(|tab| tab["name"] == self.tab);
                if wait == 0 || has_tab || late {
                    return Ok(space.clone());
                }
            }
            if late {
                return match found {
                    Ok(_) => Err(Exit::new(
                        1,
                        format!(
                            "상황판 공간이 없습니다: {} (처음이면 'herdr-statusboard up')",
                            self.name
                        ),
                    )),
                    Err(err) => Err(err),
                };
            }
            std::thread::sleep(std::time::Duration::from_secs(1));
        }
    }

    /// The old board tab's position, after checking it again on a fresh listing: `None`
    /// when every board runs; an error when it changed or something else runs in it.
    fn recheck(&self, space_id: &str, tab: &Value) -> Result<Option<usize>> {
        let id = raw(&tab["id"]);
        let doc = self.list()?;
        let mut found = None;
        for space in spaces(&doc)? {
            if raw(&space["id"]) != space_id {
                continue;
            }
            for (index, tab) in elements(field(space, "tabs")?)?.into_iter().enumerate() {
                if raw(&tab["id"]) == id {
                    found = found.or(Some((index, tab)));
                }
            }
        }
        let (index, fresh) = found
            .filter(|(_, fresh)| fresh["name"] == self.tab)
            .ok_or_else(|| Exit::new(1, "상황판 탭이 그사이 바뀌었습니다. 다시 실행하세요."))?;
        if items(&fresh["terminals"]).is_empty() && !items(&tab["terminals"]).is_empty() {
            return Err(Exit::new(
                1,
                "상황판 탭의 칸 목록이 그사이 비었습니다. 다시 실행하세요.",
            ));
        }
        let grace = std::time::Instant::now() + std::time::Duration::from_secs(5);
        Ok(self.missing_roles(fresh, grace)?.map(|_| index))
    }

    /// Restarts the boards in an existing space after a reboot left their panes as plain
    /// shells or closed them. Rebuilds the board tab only when nothing else runs in it.
    fn restore(&self, wait: u64) -> Result {
        // The login job and a manual run could otherwise both rebuild the tab. One lock per
        // user, in a folder that is always writable, whatever path names the config.
        let lock_path = self
            .cfg
            .home()
            .join(".cache/herdr-statusboard/restore.lock");
        if let Some(dir) = lock_path.parent() {
            fs::create_dir_all(dir)
                .map_err(|err| Exit::new(1, format!("mkdir: {}: {err}", dir.display())))?;
        }
        let busy = || {
            Exit::new(
                1,
                "다른 restore가 이미 실행 중입니다(로그인 예약일 수 있음). 끝난 뒤 다시 실행하세요.",
            )
        };
        #[cfg(unix)]
        let _lock = {
            let lock = File::create(&lock_path)
                .map_err(|err| Exit::new(1, format!("{}: {err}", lock_path.display())))?;
            // SAFETY: flock only reads the descriptor, which `lock` keeps open until return.
            if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
                return Err(busy());
            }
            lock
        };
        // Windows: a file opened with no sharing cannot be opened again until it is closed.
        #[cfg(windows)]
        let _lock = {
            use std::os::windows::fs::OpenOptionsExt;
            const ERROR_SHARING_VIOLATION: i32 = 32;
            OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(false)
                .share_mode(0)
                .open(&lock_path)
                .map_err(|err| {
                    if err.raw_os_error() == Some(ERROR_SHARING_VIOLATION) {
                        busy()
                    } else {
                        Exit::new(1, format!("{}: {err}", lock_path.display()))
                    }
                })?
        };
        if self.bottom == "agents" {
            sync_mod(self.cfg)?;
        }
        let mut space = self.space_when_ready(wait)?;
        // Terminals revived after a reboot may report their program a little after the app
        // answers; give them time from now, not from when the wait began.
        let settle = std::time::Duration::from_secs(if wait > 0 { 60 } else { 5 });
        // The app may list the board tab before it re-attaches the tab's terminals. A tab
        // with no terminals cannot be checked yet, so wait for them while settling.
        let attached = std::time::Instant::now() + settle;
        let count = |space: &Value| {
            items(&space["tabs"])
                .iter()
                .find(|tab| tab["name"] == self.tab)
                .map(|tab| items(&tab["terminals"]).len())
        };
        let mut seen = None;
        while wait > 0 && std::time::Instant::now() < attached {
            // Go on once the board tab lists terminals and the same number twice in a row.
            let now = count(&space);
            if now.is_some_and(|count| count > 0) && now == seen {
                break;
            }
            seen = now;
            std::thread::sleep(std::time::Duration::from_secs(1));
            let id = raw(&space["id"]);
            if let Some(fresh) = self.list_quietly().ok().and_then(|doc| {
                items(&doc["spaces"])
                    .iter()
                    .find(|space| raw(&space["id"]) == id)
                    .cloned()
            }) {
                space = fresh;
            }
        }
        let tabs = elements(field(&space, "tabs")?)?;
        if tabs.iter().filter(|tab| tab["name"] == self.tab).count() > 1 {
            return Err(Exit::new(
                1,
                format!(
                    "'{}' 탭이 여러 개입니다. 하나만 남기고 닫은 뒤 다시 실행하세요.",
                    self.tab
                ),
            ));
        }
        let old = tabs
            .iter()
            .position(|tab| tab["name"] == self.tab)
            .map(|index| (index, tabs[index]));
        if let Some((_, tab)) = old {
            if items(&tab["terminals"]).is_empty() {
                return Err(Exit::new(
                    1,
                    "상황판 탭의 칸을 아직 확인할 수 없어 다시 만들지 않았습니다. 잠시 뒤 다시 실행하세요. 빈 탭이면 직접 닫은 뒤 실행하세요.",
                ));
            }
            let Some(missing) = self.missing_roles(tab, std::time::Instant::now() + settle)? else {
                println!("상황판이 이미 켜져 있습니다: {} / {}", self.name, self.tab);
                return Ok(());
            };
            println!("꺼진 상황판: {}", missing.join(", "));
        }
        // What the person is looking at, to return to after sizing. A missing or odd status
        // reply only means there is no view to return to.
        let shown = self
            .call(&["status"])
            .ok()
            .and_then(|out| serde_json::from_str::<Value>(&out).ok())
            .map(|status| alternative(&status["tab"]))
            .unwrap_or_default();
        let entry = self.argv(self.roles()[0])?;
        let output = self.action(&[
            "do",
            "tab.new",
            "--space",
            &raw(&space["id"]),
            "--name",
            self.tab,
            "--folder",
            self.cfg.default("WORK_FOLDER", self.cfg.get("HOME")),
            "--argv",
            &entry,
            "--focus",
            "false",
        ])?;
        let created = parse(&output)?;
        let new_tab = alternative(&created["tab"]);
        let close = |id: &str| self.action(&["do", "tab.close", "--id", id, "--confirmed", "true"]);
        if new_tab.is_empty() {
            // Without its id the new tab cannot be swapped in; take it away again.
            if let Ok(Some(pane)) = self.pane_of(&alternative(&created["terminal"])) {
                let _ = self.action(&["do", "pane.close", "--pane", &pane]);
            }
            return Err(Exit::new(
                1,
                format!("새 탭의 id를 받지 못했습니다: {output}"),
            ));
        }
        // Lay out the new tab before the old one goes, so a failure here leaves the old tab.
        let terminal = alternative(&created["terminal"]);
        let built = self.pane_of(&terminal).and_then(|pane| {
            let pane = pane.ok_or_else(|| {
                Exit::new(
                    1,
                    format!("탭은 만들었지만 pane을 찾지 못했습니다: {output}"),
                )
            })?;
            let env = self.arrange(&pane)?;
            Ok((pane, env))
        });
        let (pane, env) = match built {
            Ok(built) => built,
            Err(err) => {
                if close(&new_tab).is_err() {
                    println!("참고: 새로 만든 상황판 탭을 닫지 못했습니다. 같은 이름의 탭 하나를 직접 닫으세요.");
                }
                return Err(err);
            }
        };
        if let Some((_, tab)) = old {
            // Check the old tab again, right before closing it, on a fresh listing: someone
            // may have started a program in it (or split it) meanwhile.
            let index = match self.recheck(&raw(&space["id"]), tab) {
                Ok(Some(index)) => index,
                done => {
                    if close(&new_tab).is_err() {
                        println!("참고: 새로 만든 상황판 탭을 닫지 못했습니다. 같은 이름의 탭 하나를 직접 닫으세요.");
                    }
                    if let Ok(None) = done {
                        println!("상황판이 이미 켜져 있습니다: {} / {}", self.name, self.tab);
                    }
                    return done.map(drop);
                }
            };
            if let Err(err) = close(&raw(&tab["id"])) {
                if close(&new_tab).is_err() {
                    println!("참고: 새로 만든 상황판 탭도 닫지 못했습니다. 같은 이름의 탭 하나를 직접 닫으세요.");
                }
                return Err(err);
            }
            // Herdr counts tab positions from 1. A tab left at the end still works.
            let index = (index + 1).to_string();
            if self
                .action(&["do", "tab.move", "--id", &new_tab, "--index", &index])
                .is_err()
            {
                println!("참고: 상황판 탭을 원래 자리로 옮기지 못했습니다.");
            }
        }
        // Herdr resizes only panes on screen: show the new tab while sizing it. A person who
        // was looking at the old board tab stays on the new one.
        let back = match old {
            Some((_, tab)) if raw(&tab["id"]) == shown => new_tab.clone(),
            _ => shown,
        };
        // Without a known view to return to, leave the screen alone and skip sizing.
        let sized = !new_tab.is_empty()
            && !back.is_empty()
            && self.action(&["do", "tab.select", "--id", &new_tab]).is_ok()
            && self.size(&pane, env.as_deref(), 20).is_ok();
        if !back.is_empty()
            && back != new_tab
            && self.action(&["do", "tab.select", "--id", &back]).is_err()
        {
            println!("참고: 보던 탭으로 돌아가지 못했습니다.");
        }
        if !sized {
            println!(
                "참고: 칸 크기를 맞추지 못했습니다. 상황판 탭을 연 뒤 칸 경계를 직접 조정하세요."
            );
        }
        println!("상황판을 다시 켰습니다: {} / {}", self.name, self.tab);
        Ok(())
    }

    fn replace_bottom(&self, no_focus: bool) -> Result {
        sync_mod(self.cfg)?;
        let doc = self.list()?;
        let tab = named_tab(&doc, self.name, self.tab)?.ok_or_else(|| {
            Exit::new(
                1,
                format!("상황판 탭을 찾지 못했습니다: {} / {}", self.name, self.tab),
            )
        })?;
        let terminals = items(&tab["terminals"]);
        if terminals.len() <= self.top_count() {
            println!(
                "하단 칸이 이미 교체되어 있습니다: {} / {}",
                self.name, self.tab
            );
            return Ok(());
        }
        let first = alternative(&terminals[0]["terminal"]);
        let last = terminals.last().expect("tab has more than one terminal");
        let bottom = alternative(&last["terminal"]);
        let pane = alternative(&last["pane"]);
        if pane.is_empty() {
            return Err(Exit::new(1, "하단 칸 pane을 찾지 못했습니다."));
        }

        let hc = find_hc(self.cfg).ok_or_else(|| Exit::new(1, format!("herdr-core(hc)를 찾지 못해 하단 터미널({bottom}) 상태를 확인할 수 없어 닫지 않았습니다.")))?;
        let info = self
            .cfg
            .command(&hc.to_string_lossy())
            .args(["get", &bottom, "--json"])
            .stderr(Stdio::null())
            .output()
            .map_or_else(
                |_| String::new(),
                |out| {
                    String::from_utf8_lossy(&out.stdout)
                        .trim_end_matches('\n')
                        .to_owned()
                },
            );
        if info.is_empty() {
            return Err(Exit::new(
                1,
                format!("하단 터미널({bottom}) 상태를 읽지 못해 닫지 않았습니다."),
            ));
        }
        let info = parse(&info)?;
        let raw_status = field(&info, "status")?;
        let state = field(raw_status, "state")?;
        let status = alternative(if state.is_null() || state == &Value::Bool(false) {
            raw_status
        } else {
            state
        });
        let fg = field(&info, "foreground")?;
        let foreground = alternative(field(fg, "name")?);
        let argv = field(fg, "argv")?;
        let mut non_flag = false;
        match argv {
            Value::Null | Value::Bool(false) => {}
            Value::Array(argv) => {
                for arg in argv.iter().skip(1) {
                    let arg = arg
                        .as_str()
                        .ok_or_else(|| diagnostic("startswith() requires string inputs"))?;
                    non_flag |= !arg.starts_with('-');
                }
            }
            Value::String(argv) => {
                let tail: String = argv.chars().skip(1).collect();
                return Err(diagnostic(format!("Cannot iterate over string ({tail:?})")));
            }
            _ => {
                return Err(diagnostic(format!(
                    "Cannot index {} with object",
                    json_type(argv)
                )))
            }
        }
        if !status.is_empty() {
            return Err(Exit::new(1, format!("하단 터미널({bottom})에 실행 중인 에이전트 상태({status})가 있어 닫지 않았습니다.")));
        }
        if !is_shell(&foreground) {
            return Err(Exit::new(1, format!("하단 터미널({bottom})에서 '{foreground}'가 실행 중이라 닫지 않았습니다. 종료한 뒤 다시 실행하세요.")));
        }
        if non_flag && !own_shell(&info) {
            return Err(Exit::new(
                1,
                format!("하단 터미널({bottom})에서 셸 스크립트가 실행 중이라 닫지 않았습니다."),
            ));
        }

        self.action(&[
            "do",
            "pane.split",
            "--direction",
            "down",
            "--pane",
            &pane,
            "--mod",
            "statusboard-agents",
        ])?;
        self.action(&["do", "pane.close", "--pane", &pane])?;
        if !no_focus && !first.is_empty() {
            self.call(&["do", "agent.focus", "--terminal", &first])?;
        }
        println!(
            "교체했습니다: {} / {} 하단 칸 ({bottom} → statusboard-agents)",
            self.name, self.tab
        );
        Ok(())
    }
}

/// A program's file name without folder, and on Windows without `.exe`.
fn program_name(path: &str) -> &str {
    let name = Path::new(path)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(path);
    if cfg!(windows) {
        let lower = name
            .len()
            .checked_sub(4)
            .filter(|at| name.is_char_boundary(*at));
        match lower {
            Some(at) if name[at..].eq_ignore_ascii_case(".exe") => &name[..at],
            _ => name,
        }
    } else {
        name
    }
}

/// Shells that count as "nothing running" in a pane that may be closed or replaced.
fn is_shell(name: &str) -> bool {
    if cfg!(windows) {
        let name = program_name(name).to_ascii_lowercase();
        return matches!(
            name.as_str(),
            "" | "powershell" | "pwsh" | "cmd" | "bash" | "sh" | "nu"
        );
    }
    matches!(
        name,
        "" | "zsh" | "bash" | "sh" | "fish" | "-zsh" | "-bash" | "-sh" | "-fish"
    )
}

/// Whether the foreground program is the terminal's own login shell. On Windows Herdr starts
/// that shell with a prompt script (`powershell -NoExit -Command …`), so its arguments are not
/// all flags; it is told by its process id instead.
fn own_shell(info: &Value) -> bool {
    cfg!(windows) && !info["pid"].is_null() && info["foreground"]["pid"] == info["pid"]
}

fn parse(output: &str) -> Result<Value> {
    if output.is_empty() {
        return Ok(Value::Null);
    }
    serde_json::from_str(output).map_err(|err| Exit::new(5, err.to_string()))
}

pub fn run(
    cfg: &Config,
    path: &Path,
    bottom: &str,
    quota_pane: &str,
    subcommand: &str,
    no_focus: bool,
    wait: u64,
) -> Result {
    if subcommand == "replace-bottom" && bottom != "agents" {
        return Err(Exit::new(1, format!("설정의 BOTTOM_PANE이 '{bottom}'입니다. 에이전트 관제 표로 교체하려면 agents(기본값)로 두세요.")));
    }
    let mac = if cfg!(windows) {
        PathBuf::from(cfg.get("LOCALAPPDATA")).join("Programs\\herdr-app\\herdr-app.exe")
    } else {
        PathBuf::from("/Applications/Herdr.app/Contents/MacOS/Herdr")
    };
    let mut executable_name = cfg.get("HERDR_APP").to_owned();
    if executable_name.is_empty() {
        let path = find_bin(cfg, "herdr-app", false)
            .or_else(|| executable(&mac).then(|| mac.clone()))
            .ok_or_else(|| {
                Exit::new(
                    1,
                    "Herdr 앱을 찾지 못했습니다. 설정에 HERDR_APP을 지정하세요.",
                )
            })?;
        executable_name = path.to_string_lossy().into_owned();
    }
    let app = App {
        cfg,
        config_path: path,
        executable: executable_name,
        name: cfg.default("SPACE_NAME", "상황판"),
        tab: cfg.default("TAB_NAME", "상황판"),
        bottom,
        quota_side: quota_pane == "side" && !cfg.get("QUOTA_PROVIDERS").is_empty(),
        factory: !cfg.get("FACTORY_FEED").is_empty(),
    };
    match subcommand {
        "up" => app.up(),
        "restore" => app.restore(wait),
        _ => app.replace_bottom(no_focus),
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn terminal(id: &str) -> Value {
        json!({"terminal": id, "pane": format!("p-{id}"), "status": null, "app": null, "name": null, "sub_agents": []})
    }

    fn space(id: &str, machine: Option<&str>, name: &str, tabs: Value) -> Value {
        json!({"id": id, "name": name, "folder": "/x", "machine": machine, "active": false, "tabs": tabs})
    }

    fn tab(id: &str, name: &str, terminals: &[&str]) -> Value {
        let terminals: Vec<_> = terminals.iter().map(|id| terminal(id)).collect();
        json!({"id": id, "name": name, "active": true, "settled": false, "terminals": terminals})
    }

    /// `herdr-app ls` on a computer connected to two other machines that both have a board.
    fn aggregated(local_board: bool) -> Value {
        let mut spaces = vec![space(
            "sp3b58",
            None,
            "공장",
            json!([tab("tb0748", "1", &["t3f9"])]),
        )];
        if local_board {
            spaces.push(space(
                "spLOCAL",
                None,
                "상황판",
                json!([tab("tbLOCAL", "상황판", &["tLocalTop", "tLocalBottom"])]),
            ));
        }
        spaces.push(space(
            "100.125.92.27/sp704d",
            Some("100.125.92.27"),
            "상황판",
            json!([tab(
                "100.125.92.27/tb0f0d",
                "상황판",
                &["100.125.92.27/t1r"]
            )]),
        ));
        spaces.push(space(
            "macbookpro/sp2b96",
            Some("macbookpro"),
            "상황판",
            json!([tab(
                "macbookpro/tb0f41",
                "상황판",
                &["macbookpro/t37", "macbookpro/t6r"]
            )]),
        ));
        json!({"spaces": spaces, "recent": []})
    }

    #[test]
    fn spaces_skips_other_machines() {
        let doc = aggregated(true);
        let ids: Vec<_> = spaces(&doc)
            .expect("spaces")
            .into_iter()
            .map(|space| raw(&space["id"]))
            .collect();
        assert_eq!(ids, ["sp3b58", "spLOCAL"]);
        assert!(named_tab(&aggregated(false), "상황판", "상황판")
            .expect("tab")
            .is_none());
        let local = aggregated(true);
        let found = named_tab(&local, "상황판", "상황판").expect("tab");
        assert_eq!(found.map(|tab| raw(&tab["id"])), Some("tbLOCAL".into()));
        // An app without the machine field still counts a bare id as local; a prefixed id
        // is remote even if the field is missing.
        assert!(is_local(&json!({"id": "sp1"})));
        assert!(!is_local(&json!({"id": "mac/sp1"})));
        assert!(!is_local(&json!({"id": "sp1", "machine": "mac"})));
    }

    struct Fake {
        dir: PathBuf,
        cfg: Config,
    }

    impl Fake {
        /// A stand-in `herdr-app` that answers `ls` with `doc` and logs every call.
        fn new(name: &str, doc: &Value) -> Self {
            let dir = std::env::temp_dir().join(format!("hsb-herdr-{name}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).expect("temp dir");
            fs::write(dir.join("ls.json"), doc.to_string()).expect("ls");
            let created = {
                let mut doc = doc.clone();
                doc["spaces"].as_array_mut().expect("spaces").push(space(
                    "spNEW",
                    None,
                    "상황판",
                    json!([tab("tbNEW", "상황판", &["tNew"])]),
                ));
                doc
            };
            fs::write(dir.join("created.json"), created.to_string()).expect("created");
            let app = dir.join("herdr-app");
            fs::write(
                &app,
                r#"#!/bin/bash
printf '%s\n' "$*" >> "$FAKE_DIR/log"
case "$1 $2" in
  "ls ") if [ -f "$FAKE_DIR/state" ]; then cat "$FAKE_DIR/created.json"; else cat "$FAKE_DIR/ls.json"; fi ;;
  "do space.new") : > "$FAKE_DIR/state"; echo '{"terminal":"tNew"}' ;;
  *) echo '{}' ;;
esac
"#,
            )
            .expect("fake app");
            fs::set_permissions(&app, fs::Permissions::from_mode(0o755)).expect("chmod");
            let mut cfg = Config::current();
            for (key, value) in [
                ("HERDR_APP", app.to_string_lossy().into_owned()),
                (
                    "HERDR_APP_HOME",
                    dir.join("app").to_string_lossy().into_owned(),
                ),
                ("HOME", dir.to_string_lossy().into_owned()),
                ("FAKE_DIR", dir.to_string_lossy().into_owned()),
                ("PATH", "/usr/bin:/bin".to_owned()),
                ("QUOTA_PROVIDERS", String::new()),
                ("FACTORY_FEED", String::new()),
            ] {
                cfg.set(key, &value);
            }
            Self { dir, cfg }
        }

        fn run(&self, subcommand: &str, bottom: &str) -> Result {
            run(
                &self.cfg,
                &self.dir.join("config"),
                bottom,
                "side",
                subcommand,
                true,
                0,
            )
        }

        fn log(&self) -> String {
            fs::read_to_string(self.dir.join("log")).unwrap_or_default()
        }
    }

    impl Drop for Fake {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    #[test]
    fn up_creates_a_local_board_when_only_other_machines_have_one() {
        let fake = Fake::new("up-remote", &aggregated(false));
        fake.run("up", "none").expect("up");
        let log = fake.log();
        assert!(log.contains("do space.new --name 상황판"), "{log}");
        assert!(!log.contains("--machine"), "{log}");
        assert!(!log.contains("agent.focus"), "{log}");
        assert!(
            !log.contains("macbookpro/") && !log.contains("100.125.92.27/"),
            "{log}"
        );
    }

    #[test]
    fn up_installs_the_statusboard_icon_with_its_mod() {
        let fake = Fake::new("up-icon", &aggregated(false));
        fake.run("up", "agents").expect("up");
        let mods = fake.dir.join("app/mods/statusboard");
        let icon = fs::read(mods.join("statusboard.svg")).expect("icon");
        assert_eq!(icon, include_bytes!("../mods/statusboard/statusboard.svg"));
        assert!(mods.join("main.js").is_file() && mods.join("mod.json").is_file());
        assert!(!fake
            .dir
            .join("app/mods/agent-board/statusboard.svg")
            .exists());
    }

    #[test]
    fn up_shows_the_local_board_not_a_remote_one() {
        // Remote spaces first, so a first-match lookup would pick one of them.
        let mut doc = aggregated(true);
        doc["spaces"].as_array_mut().expect("spaces").reverse();
        let fake = Fake::new("up-local", &doc);
        fake.run("up", "none").expect("up");
        let log = fake.log();
        assert!(log.contains("do agent.focus --terminal tLocalTop"), "{log}");
        assert!(!log.contains("space.new"), "{log}");
    }

    #[test]
    fn replace_bottom_and_restore_ignore_remote_boards() {
        let fake = Fake::new("remote-only", &aggregated(false));
        let err = fake
            .run("replace-bottom", "agents")
            .expect_err("replace-bottom");
        assert!(
            err.message.contains("상황판 탭을 찾지 못했습니다"),
            "{}",
            err.message
        );
        let err = fake.run("restore", "none").expect_err("restore");
        assert!(
            err.message.contains("상황판 공간이 없습니다"),
            "{}",
            err.message
        );
        let log = fake.log();
        assert!(!log.contains("do "), "{log}");
    }
}
