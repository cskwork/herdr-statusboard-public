use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime};

use base64::engine::general_purpose::{URL_SAFE, URL_SAFE_NO_PAD};
use base64::Engine;
use serde_json::{json, Value};

use crate::common::{items, limited, parse_ts, py_io_error, py_json_error, py_str, truth};

use super::{
    account, fmt_age, http_get_json, normalize_window, plan_name, quota_bin, result,
    shorten_accounts, Context,
};

const CLAUDE_USAGE_URL: &str = "https://api.anthropic.com/api/oauth/usage";
const CODEX_USAGE_URL: &str = "https://chatgpt.com/backend-api/wham/usage";

fn read_json(path: &Path) -> Result<Value, String> {
    let data = fs::read(path).map_err(|error| py_io_error(&error, path))?;
    let raw = std::str::from_utf8(&data).map_err(|error| {
        let start = error.valid_up_to();
        let length = error.error_len().unwrap_or(data.len() - start);
        let reason = if error.error_len().is_none() {
            "unexpected end of data"
        } else if !(0xc2..=0xf4).contains(&data[start]) {
            "invalid start byte"
        } else {
            "invalid continuation byte"
        };
        let position = if length == 1 {
            format!("byte 0x{:02x} in position {start}", data[start])
        } else {
            format!("bytes in position {start}-{}", start + length - 1)
        };
        format!("'utf-8' codec can't decode {position}: {reason}")
    })?;
    serde_json::from_str(raw).map_err(|error| py_json_error(raw, &error))
}

fn read_optional_json(path: &Path) -> Value {
    if path.is_file() {
        read_json(path).unwrap_or_default()
    } else {
        Value::Null
    }
}

fn string(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

fn first<'a>(left: &'a Value, right: &'a Value) -> &'a Value {
    if truth(left) {
        left
    } else {
        right
    }
}

fn set_error(mut acct: Value, status: &str, error: Value) -> Value {
    acct["status"] = json!(status);
    acct["error"] = error;
    acct
}

fn current_account(
    email: &str,
    display_name: &str,
    plan: &str,
    error: Option<(&str, &str)>,
    five: Value,
    seven: Value,
) -> Value {
    let (status, error) = match error {
        Some((status, message)) => (status, Some(message)),
        None => ("ok", None),
    };
    json!({
        "number": 1,
        "email": email,
        "alias": "",
        "displayName": display_name,
        "plan": plan,
        "active": true,
        "status": status,
        "error": error,
        "fiveHour": five,
        "sevenDay": seven,
        "scoped": [],
    })
}

fn unexpired(window: Value) -> Value {
    if window["expired"] == true {
        Value::Null
    } else {
        window
    }
}

fn cswap_backup_dir(ctx: &Context<'_>) -> Option<PathBuf> {
    let override_dir = ctx.cfg.get("CSWAP_DIR").trim();
    if !override_dir.is_empty() {
        let path = ctx.cfg.expand(override_dir);
        return path.is_dir().then_some(path);
    }
    let home = ctx.cfg.home();
    let data_home = ctx.cfg.get("XDG_DATA_HOME");
    let data_home = if data_home.is_empty() {
        home.join(".local/share")
    } else {
        PathBuf::from(data_home)
    };

    [
        home.join(".claude-swap-backup"),
        data_home.join("claude-swap"),
    ]
    .into_iter()
    .find(|path| path.join("sequence.json").is_file())
}

fn claude_plan_label(plan: &Value) -> String {
    if truth(&plan["planDisplayName"]) {
        return py_str(&plan["planDisplayName"]);
    }
    match string(&plan["organizationType"])
        .to_ascii_lowercase()
        .as_str()
    {
        "claude_max" => "Max",
        "claude_pro" => "Pro",
        "claude_team" => "Team",
        "claude_enterprise" => "Enterprise",
        "claude_free" => "Free",
        _ => "",
    }
    .to_owned()
}

fn live_claude_profile(ctx: &Context<'_>) -> (String, String) {
    let doc = read_optional_json(&ctx.cfg.home().join(".claude.json"));
    let profile = &doc["oauthAccount"];
    (
        string(&profile["emailAddress"]).trim().to_lowercase(),
        string(&profile["organizationUuid"]).trim().to_owned(),
    )
}

fn cswap_row_matches(row: &Value, email: &str, org: &str) -> bool {
    if !row.is_object() || !truth(row) {
        return false;
    }
    let row_email = string(&row["email"]).trim().to_lowercase();
    let row_org = string(&row["organizationUuid"]).trim();
    (email.is_empty() || row_email.is_empty() || row_email == email.trim().to_lowercase())
        && (org.is_empty() || row_org.is_empty() || row_org == org.trim())
        && (email.is_empty() && org.is_empty() || !row_email.is_empty() || !row_org.is_empty())
}

fn cswap_account(ctx: &Context<'_>, mut acct: Value, row: &Value) -> Value {
    let last_error = &row["lastError"];
    if row["authDeadStrikes"].as_f64().unwrap_or_default() > 0.0
        || row["authDeadStrikes"] == true
        || matches!(
            last_error.as_str(),
            Some(
                "invalid_grant"
                    | "relogin_required"
                    | "http-401"
                    | "unauthorized"
                    | "token_expired"
            )
        )
    {
        return set_error(acct, "auth_error", json!("재로그인 필요"));
    }

    let last_good = &row["lastGood"];
    if !last_good.is_object() || !truth(last_good) {
        return if truth(last_error) {
            set_error(acct, "error", last_error.clone())
        } else {
            set_error(acct, "stale", json!("캐시 없음 (cswap 갱신 대기)"))
        };
    }

    if let Some(fetched) = parse_ts(&row["fetchedAt"]) {
        let elapsed = ctx.now - fetched;
        let age = elapsed.num_seconds() as f64 + f64::from(elapsed.subsec_nanos()) / 1e9;
        if age > ctx.stale_min as f64 * 60.0 {
            return set_error(
                acct,
                "stale",
                json!(format!("캐시 오래됨 ({})", fmt_age(age))),
            );
        }
    }

    let cache_window = |snake: &str, camel: &str| {
        let window = first(&last_good[snake], &last_good[camel]);
        normalize_window(
            &window["pct"],
            first(&window["resets_at"], &window["resetsAt"]),
            ctx.now,
        )
    };
    let five = cache_window("five_hour", "fiveHour");
    let seven = cache_window("seven_day", "sevenDay");
    let had_windows = !five.is_null() || !seven.is_null();
    let five = unexpired(five);
    let seven = unexpired(seven);
    if had_windows && five.is_null() && seven.is_null() {
        return set_error(acct, "stale", json!("리셋됨 (캐시 갱신 대기)"));
    }

    let scoped: Vec<Value> = items(&last_good["scoped"])
        .iter()
        .filter(|scope| truth(&scope["name"]) && !scope["pct"].is_null())
        .filter_map(|scope| {
            let window = normalize_window(
                &scope["pct"],
                first(&scope["resets_at"], &scope["resetsAt"]),
                ctx.now,
            );
            if window.is_null() || window["expired"] == true {
                return None;
            }
            Some(json!({
                "name": scope["name"],
                "usedPct": window["usedPct"],
                "remainingPct": window["remainingPct"],
                "resetsAt": window["resetsAt"],
            }))
        })
        .collect();
    acct["fiveHour"] = five;
    acct["sevenDay"] = seven;
    acct["scoped"] = json!(scoped);
    acct
}

fn claude_cswap_cache(ctx: &Context<'_>, path: &Path) -> Result<Vec<Value>, String> {
    let seq = read_json(&path.join("sequence.json"))
        .map_err(|error| format!("sequence.json 읽기 실패 ({error})"))?;
    let usage_doc = read_optional_json(&path.join("cache/usage.json"));
    let usage = if usage_doc["schemaVersion"].as_f64() == Some(2.0) {
        &usage_doc["accounts"]
    } else {
        &Value::Null
    };
    let plans = read_optional_json(&path.join("cache/subscription_plans.json"));
    let seq_accounts = &seq["accounts"];

    let mut order = Vec::new();
    for number in items(&seq["sequence"]) {
        let key = py_str(number);
        if seq_accounts.get(&key).is_some() && !order.contains(&key) {
            order.push(key);
        }
    }
    if let Some(accounts) = seq_accounts.as_object() {
        for key in accounts.keys() {
            if !order.contains(key) {
                order.push(key.clone());
            }
        }
    }

    let (live_email, live_org) = live_claude_profile(ctx);
    let active_key = if live_email.is_empty() {
        (!seq["activeAccountNumber"].is_null()).then(|| py_str(&seq["activeAccountNumber"]))
    } else {
        order
            .iter()
            .find(|key| {
                let meta = &seq_accounts[key.as_str()];
                let email = string(&meta["email"]).trim().to_lowercase();
                let org = string(&meta["organizationUuid"]).trim();
                email == live_email && (live_org.is_empty() || org.is_empty() || org == live_org)
            })
            .cloned()
    };

    let mut accounts: Vec<Value> = order
        .into_iter()
        .map(|key| {
            let meta = &seq_accounts[&key];
            let email = string(&meta["email"]);
            let org = string(&meta["organizationUuid"]);
            let alias = string(first(&meta["alias"], &seq["aliases"][&key]));
            let plan = claude_plan_label(&plans[format!("{email}\n{org}")]["plan"]);
            let acct = account(
                key.trim().parse().unwrap_or_default(),
                email,
                alias,
                &plan,
                Some(&key) == active_key.as_ref(),
            );
            let row = &usage[&key];
            let row = if cswap_row_matches(row, email, org) {
                row
            } else {
                &Value::Null
            };
            cswap_account(ctx, acct, row)
        })
        .collect();
    shorten_accounts(&mut accounts);
    Ok(accounts)
}

fn claude_credentials(ctx: &Context<'_>) -> Option<Value> {
    let creds = read_optional_json(&ctx.cfg.home().join(".claude/.credentials.json"));
    if truth(&creds["claudeAiOauth"]["accessToken"]) {
        return Some(creds["claudeAiOauth"].clone());
    }

    if cfg!(target_os = "macos") {
        let mut command = ctx.cfg.worker_command("security").ok()?;
        command.args([
            "find-generic-password",
            "-s",
            "Claude Code-credentials",
            "-w",
        ]);
        let capture = limited(
            &mut command,
            Some(Duration::from_secs(ctx.timeout.min(5))),
            false,
            Duration::ZERO,
        )
        .ok()?;
        if capture.code == 0 {
            let creds: Value = serde_json::from_slice(&capture.stdout).ok()?;
            if truth(&creds["claudeAiOauth"]["accessToken"]) {
                return Some(creds["claudeAiOauth"].clone());
            }
        }
    }
    None
}

fn claude_oauth(ctx: &Context<'_>) -> Option<Value> {
    let creds = claude_credentials(ctx)?;
    let (email, _) = live_claude_profile(ctx);
    let display = if email.is_empty() {
        "현재 계정"
    } else {
        email.split('@').next().unwrap_or_default()
    };
    let plan = plan_name(&creds["subscriptionType"]);
    let email = if email.is_empty() { "current" } else { &email };
    let authorization = format!("Bearer {}", py_str(&creds["accessToken"]));
    let response = http_get_json(
        CLAUDE_USAGE_URL,
        &[
            ("Authorization", &authorization),
            ("anthropic-beta", "oauth-2025-04-20"),
            ("Accept", "application/json"),
        ],
        ctx.timeout as f64,
    );
    let acct = match response {
        Ok(payload) => {
            let usage = |slot: &str| {
                let window = &payload[slot];
                normalize_window(&window["utilization"], &window["resets_at"], ctx.now)
            };
            current_account(
                email,
                display,
                &plan,
                None,
                usage("five_hour"),
                usage("seven_day"),
            )
        }
        Err((_, Some(401))) => current_account(
            email,
            display,
            &plan,
            Some(("auth_error", "재로그인 필요 (401)")),
            Value::Null,
            Value::Null,
        ),
        Err((error, _)) => {
            return Some(result(
                "claude",
                "Claude Code",
                "error",
                "oauth",
                Some(&error),
                vec![],
            ));
        }
    };
    Some(result(
        "claude",
        "Claude Code",
        "ok",
        "oauth",
        None,
        vec![acct],
    ))
}

fn claude_with_cache(ctx: &Context<'_>, mut accounts: Vec<Value>) -> Value {
    if let Some(active) = accounts.iter_mut().find(|acct| acct["active"] == true) {
        if active["status"] == "stale" {
            if let Some(live) = claude_oauth(ctx) {
                let live_account = &live["accounts"][0];
                if live["status"] == "ok" && live_account["status"] == "ok" {
                    active["status"] = json!("ok");
                    active["error"] = Value::Null;
                    active["fiveHour"] = live_account["fiveHour"].clone();
                    active["sevenDay"] = live_account["sevenDay"].clone();
                    if !truth(&active["plan"]) && truth(&live_account["plan"]) {
                        active["plan"] = live_account["plan"].clone();
                    }
                }
            }
        }
    } else {
        let (email, _) = live_claude_profile(ctx);
        if !email.is_empty() {
            let live = claude_oauth(ctx);
            let active = match live {
                Some(live) if live["status"] == "ok" && truth(&live["accounts"]) => {
                    live["accounts"][0].clone()
                }
                live => {
                    let status = if live.is_some() { "error" } else { "stale" };
                    let error = live
                        .as_ref()
                        .map(|doc| string(&doc["error"]))
                        .filter(|message| !message.is_empty())
                        .unwrap_or("로그인 정보 없음");
                    set_error(account(0, &email, "", "", true), status, json!(error))
                }
            };
            accounts.insert(0, active);
            shorten_accounts(&mut accounts);
        }
    }
    result("claude", "Claude Code", "ok", "cswap-cache", None, accounts)
}

pub(super) fn claude(ctx: &Context<'_>, explicit: bool) -> Option<Value> {
    if let Some(path) = cswap_backup_dir(ctx) {
        return Some(match claude_cswap_cache(ctx, &path) {
            Ok(accounts) => claude_with_cache(ctx, accounts),
            Err(error) => result(
                "claude",
                "Claude Code",
                "error",
                "cswap-cache",
                Some(&error),
                vec![],
            ),
        });
    }
    claude_oauth(ctx).or_else(|| {
        if quota_bin(ctx.cfg, "claude", "CLAUDE_BIN").is_some()
            && (explicit || ctx.show_unsupported)
        {
            Some(result(
                "claude",
                "Claude Code",
                "unsupported",
                "cli",
                Some("로그인 정보 없음 (claude /usage 또는 cswap 필요)"),
                vec![],
            ))
        } else {
            explicit.then(|| {
                result(
                    "claude",
                    "Claude Code",
                    "missing",
                    "none",
                    Some("미설치"),
                    vec![],
                )
            })
        }
    })
}

#[derive(Default)]
struct CodexAuth {
    access_token: Value,
    account_id: Value,
    owner_id: Value,
    email: String,
}

fn jwt_payload(token: &Value) -> Value {
    let mut segments = string(token).split('.');
    let (Some(_), Some(payload), Some(_), None) = (
        segments.next(),
        segments.next(),
        segments.next(),
        segments.next(),
    ) else {
        return Value::Null;
    };
    URL_SAFE_NO_PAD
        .decode(payload)
        .or_else(|_| URL_SAFE.decode(payload))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

fn read_codex_auth(path: &Path) -> CodexAuth {
    let Ok(doc) = read_json(path) else {
        return CodexAuth::default();
    };
    let tokens = &doc["tokens"];
    let claims = jwt_payload(&tokens["id_token"]);
    let auth = &claims["https://api.openai.com/auth"];
    CodexAuth {
        access_token: tokens["access_token"].clone(),
        account_id: first(&tokens["account_id"], &auth["chatgpt_account_id"]).clone(),
        owner_id: auth["chatgpt_user_id"].clone(),
        email: string(&claims["email"]).trim().to_owned(),
    }
}

fn split_codex_windows(ctx: &Context<'_>, rate_limit: &Value, session: bool) -> (Value, Value) {
    let (slots, length, resets, short, long) = if session {
        (
            ["primary", "secondary"],
            "window_minutes",
            "resets_at",
            360.0,
            1440.0,
        )
    } else {
        (
            ["primary_window", "secondary_window"],
            "limit_window_seconds",
            "reset_at",
            21600.0,
            86400.0,
        )
    };
    let mut five = Value::Null;
    let mut seven = Value::Null;
    for (index, slot_name) in slots.iter().enumerate() {
        let slot = &rate_limit[*slot_name];
        let pct = &slot["used_percent"];
        if pct.is_null() {
            continue;
        }
        let length = slot[length].as_f64().or_else(|| {
            slot[length]
                .as_bool()
                .map(|value| f64::from(u8::from(value)))
        });
        let window = normalize_window(pct, &slot[resets], ctx.now);
        if length.is_some_and(|length| length <= short) {
            five = window;
        } else if length.is_some_and(|length| length >= long) {
            seven = window;
        } else if index == 0 && five.is_null() {
            five = window;
        } else if seven.is_null() {
            seven = window;
        }
    }
    (five, seven)
}

struct CodexTask {
    number: i64,
    email: String,
    alias: String,
    plan: String,
    active: bool,
    auth_path: PathBuf,
    account_id: Value,
}

fn fetch_codex_account(ctx: &Context<'_>, task: &CodexTask, started: Instant) -> Value {
    let auth = read_codex_auth(&task.auth_path);
    let account_id = first(&auth.account_id, &task.account_id);
    let email = if task.email.is_empty() {
        &auth.email
    } else {
        &task.email
    };
    let mut acct = account(task.number, email, &task.alias, &task.plan, task.active);

    if !truth(&auth.access_token) {
        return set_error(acct, "auth_error", json!("토큰 없음"));
    }
    let remaining = Duration::from_secs(ctx.timeout)
        .saturating_sub(started.elapsed())
        .as_secs_f64();
    if remaining <= 0.5 {
        return set_error(
            acct,
            "error",
            json!(format!("시간 초과 ({}초)", ctx.timeout)),
        );
    }

    let authorization = format!("Bearer {}", py_str(&auth.access_token));
    let mut headers = vec![
        ("Authorization", authorization.as_str()),
        ("Accept", "application/json"),
        ("User-Agent", "codex-cli"),
    ];
    let account_header;
    if truth(account_id) {
        account_header = py_str(account_id);
        headers.push(("ChatGPT-Account-Id", &account_header));
    }

    match http_get_json(CODEX_USAGE_URL, &headers, remaining) {
        Ok(payload) => {
            let (five, seven) = split_codex_windows(ctx, &payload["rate_limit"], false);
            let plan = plan_name(&payload["plan_type"]);
            if !plan.is_empty() {
                acct["plan"] = json!(plan);
            }
            if truth(&payload["email"]) {
                acct["email"] = payload["email"].clone();
            }
            acct["fiveHour"] = five;
            acct["sevenDay"] = seven;
            acct
        }
        Err((_, Some(401 | 403))) => set_error(acct, "auth_error", json!("토큰 만료")),
        Err((error, _)) => set_error(acct, "error", json!(error)),
    }
}

fn codex_live_matches_entry(live: &CodexAuth, entry: &Value) -> bool {
    let entry_account = &entry["chatgpt_account_id"];
    let entry_owner = &entry["chatgpt_user_id"];
    truth(entry_account)
        && live.account_id == *entry_account
        && (!truth(&live.owner_id) || !truth(entry_owner) || live.owner_id == *entry_owner)
}

fn parallel_codex_accounts(ctx: &Context<'_>, tasks: &[CodexTask]) -> Vec<Value> {
    if tasks.is_empty() {
        return vec![];
    }
    use std::sync::atomic::{AtomicUsize, Ordering};
    let started = Instant::now();
    let next = AtomicUsize::new(0);
    let mut accounts = std::thread::scope(|scope| {
        let workers: Vec<_> = (0..tasks.len().min(16))
            .map(|_| {
                scope.spawn(|| {
                    let mut accounts = Vec::new();
                    loop {
                        let index = next.fetch_add(1, Ordering::Relaxed);
                        let Some(task) = tasks.get(index) else {
                            break;
                        };
                        accounts.push((index, fetch_codex_account(ctx, task, started)));
                    }
                    accounts
                })
            })
            .collect();
        workers
            .into_iter()
            .flat_map(|worker| worker.join().unwrap())
            .collect::<Vec<_>>()
    });
    accounts.sort_unstable_by_key(|(index, _)| *index);
    accounts.into_iter().map(|(_, acct)| acct).collect()
}

fn mtime(path: &Path) -> std::io::Result<f64> {
    let modified = fs::metadata(path)?.modified()?;
    Ok(match modified.duration_since(SystemTime::UNIX_EPOCH) {
        Ok(elapsed) => elapsed.as_secs_f64(),
        Err(error) => -error.duration().as_secs_f64(),
    })
}

fn use_live_auth(live: &Path, backup: &Path) -> bool {
    live.is_file()
        && (!backup.is_file()
            || matches!((mtime(live), mtime(backup)), (Ok(live), Ok(backup)) if live >= backup))
}

fn codex_registry(ctx: &Context<'_>, home: &Path) -> Option<Value> {
    let accounts_dir = home.join("accounts");
    let path = accounts_dir.join("registry.json");
    if !path.is_file() {
        return None;
    }
    let reg = match read_json(&path) {
        Ok(reg) => reg,
        Err(error) => {
            return Some(result(
                "codex",
                "Codex",
                "error",
                "codex-wham",
                Some(&format!("registry.json 읽기 실패 ({error})")),
                vec![],
            ));
        }
    };

    let raw_accounts = items(&reg["accounts"]);
    let live_path = home.join("auth.json");
    let live = if live_path.is_file() {
        read_codex_auth(&live_path)
    } else {
        CodexAuth::default()
    };
    let live_identified = truth(&live.access_token) && truth(&live.account_id);
    let matched = if live_identified {
        raw_accounts
            .iter()
            .position(|entry| codex_live_matches_entry(&live, entry))
    } else {
        None
    };

    let mut tasks = Vec::new();
    if live_identified && matched.is_none() {
        tasks.push(CodexTask {
            number: 0,
            email: String::new(),
            alias: String::new(),
            plan: String::new(),
            active: true,
            auth_path: live_path.clone(),
            account_id: live.account_id,
        });
    }
    for (index, raw) in raw_accounts.iter().enumerate() {
        let key = string(&raw["account_key"]);
        let matched_live = Some(index) == matched;
        let active = if live_identified {
            matched_live
        } else {
            !key.is_empty() && raw["account_key"] == reg["active_account_key"]
        };
        if ctx.account_mode == "active" && !active {
            continue;
        }

        let key_encoded = URL_SAFE_NO_PAD.encode(key.as_bytes());
        let backup_path = accounts_dir.join(format!("{key_encoded}.auth.json"));
        let auth_path = if matched_live && use_live_auth(&live_path, &backup_path) {
            live_path.clone()
        } else {
            backup_path
        };
        tasks.push(CodexTask {
            number: index as i64 + 1,
            email: string(&raw["email"]).to_owned(),
            alias: string(&raw["alias"]).to_owned(),
            plan: plan_name(&raw["plan"]),
            active,
            auth_path,
            account_id: raw["chatgpt_account_id"].clone(),
        });
    }
    let mut accounts = parallel_codex_accounts(ctx, &tasks);
    shorten_accounts(&mut accounts);
    Some(result("codex", "Codex", "ok", "codex-wham", None, accounts))
}

fn codex_single_auth(ctx: &Context<'_>, home: &Path) -> Option<Value> {
    let auth_path = home.join("auth.json");
    if !auth_path.is_file() {
        return None;
    }
    let task = CodexTask {
        number: 1,
        email: String::new(),
        alias: String::new(),
        plan: String::new(),
        active: true,
        auth_path,
        account_id: Value::Null,
    };
    let mut acct = fetch_codex_account(ctx, &task, Instant::now());
    if acct["status"] == "auth_error" && acct["error"] == "토큰 없음" {
        return None;
    }
    if !truth(&acct["email"]) {
        acct["displayName"] = json!("현재 계정");
    } else {
        shorten_accounts(std::slice::from_mut(&mut acct));
    }
    Some(result(
        "codex",
        "Codex",
        "ok",
        "codex-wham",
        None,
        vec![acct],
    ))
}

fn session_paths(dir: &Path, paths: &mut Vec<(f64, PathBuf)>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut children = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if entry.file_name().to_string_lossy().ends_with(".jsonl") {
            paths.push((mtime(&path).unwrap_or_default(), path.clone()));
        }
        if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            children.push(path);
        }
    }
    for child in children {
        session_paths(&child, paths);
    }
}

fn codex_sessions(ctx: &Context<'_>, home: &Path) -> Option<Value> {
    let mut paths = Vec::new();
    session_paths(&home.join("sessions"), &mut paths);
    paths.sort_by(|left, right| right.0.total_cmp(&left.0));

    for (_, path) in paths.iter().take(10) {
        let Ok(data) = fs::read(path) else {
            continue;
        };
        let contents = String::from_utf8_lossy(&data);
        let line_breaks = [
            '\n', '\r', '\x0b', '\x0c', '\x1c', '\x1d', '\x1e', '\u{85}', '\u{2028}', '\u{2029}',
        ];
        for line in contents.rsplit(line_breaks) {
            if !line.contains("rate_limits") {
                continue;
            }
            let Ok(doc) = serde_json::from_str::<Value>(line) else {
                continue;
            };
            let payload = if doc["payload"].is_object() {
                &doc["payload"]
            } else {
                &doc
            };
            let limits = &payload["rate_limits"];
            let limit_id = &limits["limit_id"];
            if !limits.is_object()
                || !matches!(limit_id, Value::Null) && limit_id != "" && limit_id != "codex"
            {
                continue;
            }

            let (five, seven) = split_codex_windows(ctx, limits, true);
            if five.is_null() && seven.is_null() {
                continue;
            }

            let five = unexpired(five);
            let seven = unexpired(seven);
            let error =
                (five.is_null() && seven.is_null()).then_some(("stale", "리셋됨 (새 세션 대기)"));
            let acct = current_account(
                "local",
                "최근 세션",
                &plan_name(&limits["plan_type"]),
                error,
                five,
                seven,
            );
            return Some(result("codex", "Codex", "ok", "sessions", None, vec![acct]));
        }
    }
    None
}

pub(super) fn codex(ctx: &Context<'_>, explicit: bool) -> Option<Value> {
    let path = ctx.cfg.get("CODEX_HOME").trim();
    let home = if path.is_empty() {
        ctx.cfg.home().join(".codex")
    } else {
        ctx.cfg.expand(path)
    };
    codex_registry(ctx, &home)
        .or_else(|| codex_single_auth(ctx, &home))
        .or_else(|| codex_sessions(ctx, &home))
        .or_else(|| {
            if quota_bin(ctx.cfg, "codex", "CODEX_BIN").is_some()
                && (explicit || ctx.show_unsupported)
            {
                Some(result(
                    "codex",
                    "Codex",
                    "unsupported",
                    "cli",
                    Some("인증·세션 기록 없음 (codex 로그인 필요)"),
                    vec![],
                ))
            } else {
                explicit
                    .then(|| result("codex", "Codex", "missing", "none", Some("미설치"), vec![]))
            }
        })
}
