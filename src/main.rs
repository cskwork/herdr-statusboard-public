mod brief;
mod common;
mod conf;
mod east_asian_width;
mod envboard;
mod factory;
mod herdr;
mod quota;
mod services;

use common::{Config, Exit, Result};
use std::fs::{self, OpenOptions};
use std::io::Write;
#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};

include!(concat!(env!("OUT_DIR"), "/examples.rs"));

const VERSION: &str = env!("CARGO_PKG_VERSION");
// The inline collector inherits the sourced configuration without evaluating it again.
// Windows cannot set a child's argv[0], so there it goes first among the arguments instead.
const QUOTA_SECTION_ARG0: &str = "herdr-statusboard quota section";
/// Names the config file for a board started in a pane where no environment can be set
/// (Windows has no `/usr/bin/env`). Comes before the command: `--config <path> env`.
const CONFIG_FLAG: &str = "--config";
/// The example `init` copies by default. The others run bash commands Windows lacks.
const DEFAULT_EXAMPLE: &str = if cfg!(windows) { "windows" } else { "minimal" };

fn config_path(cfg: &Config) -> PathBuf {
    let xdg = cfg.home().join(".config");
    let path = Path::new(cfg.default("XDG_CONFIG_HOME", &xdg.to_string_lossy()))
        .join("herdr-statusboard")
        .join("config");
    let path =
        Path::new(cfg.default("HERDR_STATUSBOARD_CONFIG", &path.to_string_lossy())).to_owned();
    if path.is_absolute() {
        path
    } else {
        PathBuf::from(cfg.default("PWD", &cfg.cwd.to_string_lossy())).join(path)
    }
}

fn usage(path: &Path) -> String {
    let examples = EXAMPLES
        .iter()
        .map(|(name, _)| format!("{name} "))
        .collect::<String>();
    format!("herdr-statusboard {VERSION}

Usage:
  herdr-statusboard up                          Herdr에 상황판 공간을 만든다 (이미 있으면 보여 주기만 한다)
  herdr-statusboard replace-bottom [--no-focus] 이미 열려 있는 상황판의 하단 셸 칸을 에이전트 관제 표로 교체한다
  herdr-statusboard restore [--wait 초]         재부팅 등으로 꺼진 상황판 칸을 다시 켠다 (--wait: 앱이 뜰 때까지 기다림)
  herdr-statusboard env [--once|--json]         환경 상태판 (명령·HTTP·Jenkins·포트·구독 한도 · --json: 상황판 창용 한 번 점검)
  herdr-statusboard factory [--once]            공장 상황판 (FACTORY_FEED 피드와 herdr-sched 예약)
  herdr-statusboard quota [--once|--json]       개인 구독 한도 (Claude Code·Codex·AGY·Kiro · 기본 30분 주기)
  herdr-statusboard init [EXAMPLE]              예시 설정을 설정 파일로 복사한다 (기본: {DEFAULT_EXAMPLE})
  herdr-statusboard brief hook|scan             에이전트 보드의 브리핑을 Herdr 라벨로 남긴다 (hook: Claude Code·Codex hook, scan: 실행 중인 Claude Code)
  herdr-statusboard version

설정 파일: {}
예시: {examples}
", path.display())
}

fn init(path: &Path, example: &str) -> Result {
    let example = if example.is_empty() {
        DEFAULT_EXAMPLE
    } else {
        example
    };
    let Some((_, bytes)) = EXAMPLES.iter().find(|(name, _)| *name == example) else {
        return Err(Exit::new(
            1,
            format!(
                "예시가 없습니다: {example}\n{}",
                usage(path).trim_end_matches('\n')
            ),
        ));
    };
    let refuse = || {
        Exit::new(
            1,
            format!(
                "설정 파일이 이미 있습니다: {} (덮어쓰지 않습니다)",
                path.display()
            ),
        )
    };
    if path.exists() {
        return Err(refuse());
    }
    let parent = path.parent().unwrap_or_else(|| Path::new("/"));
    fs::create_dir_all(parent)
        .map_err(|err| Exit::new(1, format!("mkdir: {}: {err}", parent.display())))?;
    let mut options = OpenOptions::new();
    #[cfg(unix)]
    options.mode(0o644);
    let mut out = options
        .create_new(true)
        .write(true)
        .open(path)
        .map_err(|err| {
            if err.kind() == std::io::ErrorKind::AlreadyExists {
                refuse()
            } else {
                Exit::new(1, format!("cp: {}: {err}", path.display()))
            }
        })?;
    out.write_all(bytes)
        .map_err(|err| Exit::new(1, format!("cp: {}: {err}", path.display())))?;
    println!(
        "만들었습니다: {} ({example} 예시). 값을 고친 뒤 'herdr-statusboard up'을 실행하세요.",
        path.display()
    );
    Ok(())
}

fn validate_pane<'a>(cfg: &'a Config, key: &str, allowed: &[&'a str]) -> Result<&'a str> {
    let value = cfg.default(key, allowed[0]);
    if allowed.contains(&value) {
        return Ok(value);
    }
    Err(Exit::new(
        2,
        format!(
            "설정 오류: {key} 값은 {} 중 하나여야 합니다: '{value}'",
            allowed.join(", ")
        ),
    ))
}

fn restore_usage() -> Exit {
    Exit::new(2, "사용법: herdr-statusboard restore [--wait 초]")
}

fn run(args: &[String]) -> Result {
    let mut original = Config::current();
    let args = match args {
        [flag, config, rest @ ..] if flag == CONFIG_FLAG => {
            original.set("HERDR_STATUSBOARD_CONFIG", config);
            rest
        }
        [flag] if flag == CONFIG_FLAG => {
            return Err(Exit::new(
                2,
                format!("{CONFIG_FLAG} 옵션에 설정 파일 경로가 필요합니다."),
            ))
        }
        _ => args,
    };
    let path = config_path(&original);
    let mut wait = 0;
    let (cmd, flags) = args
        .split_first()
        .map_or(("", &[][..]), |(name, rest)| (name.as_str(), rest));
    match cmd {
        "" | "help" | "-h" | "--help" => {
            print!("{}", usage(&path));
            return Ok(());
        }
        "version" | "--version" | "-V" => {
            println!("herdr-statusboard {VERSION}");
            return Ok(());
        }
        "init" => return init(&path, flags.first().map_or(DEFAULT_EXAMPLE, String::as_str)),
        // Runs as an agent hook: needs no config file.
        "brief" => return brief::run(&original, flags),
        "replace-bottom" => {
            if let Some(arg) = flags.iter().find(|flag| *flag != "--no-focus") {
                return Err(Exit::new(2, format!("알 수 없는 옵션: {arg}")));
            }
        }
        "restore" => {
            wait = match flags {
                [] => 0,
                // One day at most; larger values overflow the deadline arithmetic.
                [flag, secs] if flag == "--wait" => secs
                    .parse()
                    .ok()
                    .filter(|secs| *secs <= 86_400)
                    .ok_or_else(restore_usage)?,
                _ => return Err(restore_usage()),
            };
        }
        "up" | "env" | "factory" | "quota" => {}
        _ => {
            return Err(Exit::new(
                2,
                format!(
                    "알 수 없는 명령: {cmd}\n{}",
                    usage(&path).trim_end_matches('\n')
                ),
            ))
        }
    }
    let source_args = if cmd == "up" {
        args
    } else if cmd == "replace-bottom" || cmd == "restore" {
        &[]
    } else {
        flags
    };
    let mut cfg = if path.is_file() {
        original.load(&path, source_args)?
    } else if cmd == "quota" {
        original
    } else {
        return Err(Exit::new(
            1,
            format!(
                "설정 파일이 없습니다: {}\n먼저 'herdr-statusboard init'을 실행하세요.",
                path.display()
            ),
        ));
    };
    if matches!(cmd, "env" | "quota" | "factory") {
        cfg.apply_library_environment();
    }
    match cmd {
        "quota" => quota::run(&cfg, flags),
        "factory" => factory::run(&cfg, flags),
        "env" => {
            let pane = validate_pane(&cfg, "QUOTA_PANE", &["side", "inline"])?;
            if pane == "side" {
                cfg.set("QUOTA_PROVIDERS", "");
            }
            envboard::run(&cfg, flags)
        }
        "up" | "replace-bottom" | "restore" => {
            let bottom = validate_pane(&cfg, "BOTTOM_PANE", &["agents", "shell", "none"])?;
            let pane = validate_pane(&cfg, "QUOTA_PANE", &["side", "inline"])?;
            let no_focus = cmd == "replace-bottom" && !flags.is_empty();
            herdr::run(&cfg, &path, bottom, pane, cmd, no_focus, wait)
        }
        _ => unreachable!(),
    }
}

/// Lets the Windows console draw the boards' colours and clear the screen (ANSI sequences).
#[cfg(windows)]
fn enable_ansi() {
    #[link(name = "kernel32")]
    extern "system" {
        fn GetStdHandle(handle: u32) -> isize;
        fn GetConsoleMode(console: isize, mode: *mut u32) -> i32;
        fn SetConsoleMode(console: isize, mode: u32) -> i32;
        fn SetConsoleOutputCP(page: u32) -> i32;
    }
    const STD_OUTPUT_HANDLE: u32 = -11i32 as u32;
    const ENABLE_VIRTUAL_TERMINAL_PROCESSING: u32 = 0x4;
    const UTF8: u32 = 65001;
    // SAFETY: plain console calls on this process's own output handle; failures change nothing.
    unsafe {
        let out = GetStdHandle(STD_OUTPUT_HANDLE);
        let mut mode = 0;
        if GetConsoleMode(out, &mut mode) != 0 {
            SetConsoleMode(out, mode | ENABLE_VIRTUAL_TERMINAL_PROCESSING);
            SetConsoleOutputCP(UTF8);
        }
    }
}

fn main() {
    #[cfg(windows)]
    enable_ansi();
    let mut argv = std::env::args_os();
    #[allow(unused_mut)]
    let mut program = argv.next();
    if program.as_deref() == Some(std::ffi::OsStr::new(quota::AGY_PTY_ARG0)) {
        std::process::exit(quota::exec_agy(argv.next().as_deref()));
    }
    let mut args = argv
        .map(|arg| arg.to_string_lossy().into_owned())
        .collect::<Vec<_>>();
    if cfg!(windows) && args.first().is_some_and(|arg| arg == QUOTA_SECTION_ARG0) {
        program = Some(args.remove(0).into());
    }
    let outcome = if program.as_deref() == Some(std::ffi::OsStr::new(QUOTA_SECTION_ARG0)) {
        quota::run(&Config::current(), &args)
    } else {
        run(&args)
    };
    if let Err(err) = outcome {
        if !err.message.is_empty() {
            eprintln!("{}", err.message);
        }
        std::process::exit(err.code);
    }
}
