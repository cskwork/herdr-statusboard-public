use crate::common::{executable, exit_code, find_bin, in_cwd, items, Config, Exit, Result};
use serde_json::{json, Value};
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;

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

fn spaces(doc: &Value) -> Result<Vec<&Value>> {
    elements(field(doc, "spaces")?)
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

fn sync_mod(cfg: &Config) -> Result {
    let default = cfg.home().join(".config/herdr-app");
    let root = in_cwd(
        cfg,
        Path::new(cfg.default("HERDR_APP_HOME", &default.to_string_lossy())),
    );
    let dest = root.join("mods/statusboard-agents");
    let marker = dest.join(".herdr-statusboard-managed");
    if dest.is_symlink() || (dest.exists() && !marker.is_file()) {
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
    for (name, content) in [
        (
            "mod.json",
            include_bytes!("../mods/statusboard-agents/mod.json").as_slice(),
        ),
        (
            "main.js",
            include_bytes!("../mods/statusboard-agents/main.js").as_slice(),
        ),
    ] {
        let path = dest.join(name);
        if !fs::read(&path).is_ok_and(|existing| existing == content) {
            OpenOptions::new()
                .mode(0o644)
                .create(true)
                .truncate(true)
                .write(true)
                .open(&path)
                .and_then(|mut file| file.write_all(content))
                .map_err(|err| Exit::new(1, format!("cp: {}: {err}", path.display())))?;
        }
    }
    File::create(&marker).map_err(|err| Exit::new(1, format!("{}: {err}", marker.display())))?;
    Ok(())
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
        let doc = self.list()?;
        let mut pane = None;
        for space in spaces(&doc)? {
            for tab in elements(field(space, "tabs")?)? {
                for item in elements(field(tab, "terminals")?)? {
                    if field(item, "terminal")? == terminal.as_str() {
                        pane = pane.or(Some(raw(field(item, "pane")?)));
                    }
                }
            }
        }
        let pane = pane.filter(|pane| !pane.is_empty()).ok_or_else(|| {
            Exit::new(
                1,
                format!("공간은 만들었지만 pane을 찾지 못했습니다: {output}"),
            )
        })?;
        match self.bottom {
            "agents" => {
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
            }
            "shell" => {
                self.action(&["do", "pane.split", "--direction", "down", "--pane", &pane])?;
            }
            _ => {}
        }
        for (enabled, command) in [(self.quota_side, "quota"), (self.factory, "env")] {
            if enabled {
                self.action(&[
                    "do",
                    "pane.split",
                    "--direction",
                    "right",
                    "--pane",
                    &pane,
                    "--argv",
                    &self.argv(command)?,
                ])?;
            }
        }
        if self.bottom != "none" {
            self.call(&[
                "do",
                "pane.resize",
                "--direction",
                "down",
                "--pane",
                &pane,
                "--px",
                self.cfg.default("TOP_PX", "300"),
            ])?;
        }
        if self.quota_side || self.factory {
            self.call(&[
                "do",
                "pane.resize",
                "--direction",
                "right",
                "--pane",
                &pane,
                "--px",
                self.cfg.default("MAIN_PX", "120"),
            ])?;
        }
        println!("만들었습니다: {}", self.name);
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

        let hc = self.find_hc().ok_or_else(|| Exit::new(1, format!("herdr-core(hc)를 찾지 못해 하단 터미널({bottom}) 상태를 확인할 수 없어 닫지 않았습니다.")))?;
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
        if !matches!(
            foreground.as_str(),
            "" | "zsh" | "bash" | "sh" | "fish" | "-zsh" | "-bash" | "-sh" | "-fish"
        ) {
            return Err(Exit::new(1, format!("하단 터미널({bottom})에서 '{foreground}'가 실행 중이라 닫지 않았습니다. 종료한 뒤 다시 실행하세요.")));
        }
        if non_flag {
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

    fn find_hc(&self) -> Option<PathBuf> {
        let override_path = in_cwd(self.cfg, Path::new(self.cfg.get("HERDR_CORE")));
        let home = self.cfg.home().join(".local/bin/herdr-core");
        executable(&override_path)
            .then_some(override_path)
            .or_else(|| find_bin(self.cfg, "hc", false))
            .or_else(|| find_bin(self.cfg, "herdr-core", false))
            .or_else(|| executable(&home).then_some(home))
    }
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
) -> Result {
    if subcommand == "replace-bottom" && bottom != "agents" {
        return Err(Exit::new(1, format!("설정의 BOTTOM_PANE이 '{bottom}'입니다. 에이전트 관제 표로 교체하려면 agents(기본값)로 두세요.")));
    }
    let mac = Path::new("/Applications/Herdr.app/Contents/MacOS/Herdr");
    let mut executable_name = cfg.get("HERDR_APP").to_owned();
    if executable_name.is_empty() {
        let path = find_bin(cfg, "herdr-app", false)
            .or_else(|| executable(mac).then(|| mac.to_owned()))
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
    if subcommand == "up" {
        app.up()
    } else {
        app.replace_bottom(no_focus)
    }
}
