mod agy_kiro;
mod claude_codex;

pub(crate) use agy_kiro::{exec_agy, AGY_PTY_ARG0};

use crate::common::{
    color, executable, find_bin, in_cwd, install_signals, iso_time, items, local_time, pad,
    parse_ts, py_int, py_json_error, py_repr, py_str, refresh, stop_signal, truncate, truth, width,
    Config, Exit, Result,
};
use chrono::{DateTime, FixedOffset};
use reqwest::Client;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::error::Error;
use std::io::{self, IsTerminal, Write};
use std::path::PathBuf;
use std::thread;
use std::time::Duration;

pub(super) struct Context<'a> {
    pub cfg: &'a Config,
    pub now: DateTime<FixedOffset>,
    pub timeout: u64,
    pub stale_min: u64,
    pub show_unsupported: bool,
    pub account_mode: &'a str,
}

fn account(number: i64, email: &str, alias: &str, plan: &str, active: bool) -> Value {
    json!({
        "number": number, "email": email, "alias": alias, "plan": plan, "active": active,
        "status": "ok", "error": null, "fiveHour": null, "sevenDay": null, "scoped": []
    })
}

fn result(
    provider: &str,
    label: &str,
    status: &str,
    source: &str,
    error: Option<&str>,
    accounts: Vec<Value>,
) -> Value {
    json!({
        "provider": provider, "label": label, "status": status, "source": source,
        "error": error, "accounts": accounts
    })
}

fn shorten_accounts(accounts: &mut [Value]) {
    let mut locals = HashMap::<String, HashSet<String>>::new();
    for acct in accounts.iter().filter(|acct| !truth(&acct["alias"])) {
        if let Some((local, domain)) = text(&acct["email"]).split_once('@') {
            locals
                .entry(local.into())
                .or_default()
                .insert(domain.into());
        }
    }
    for acct in accounts {
        let alias = text(&acct["alias"]);
        let email = text(&acct["email"]);
        let display = if !alias.is_empty() {
            alias
        } else if email.is_empty() {
            "default"
        } else if let Some((local, _)) = email.split_once('@') {
            if locals.get(local).is_none_or(|domains| domains.len() <= 1) {
                local
            } else {
                email
            }
        } else {
            email
        };
        acct["displayName"] = json!(display);
    }
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

fn plan_name(value: &Value) -> String {
    if !truth(value) {
        return String::new();
    }
    let plan = py_str(value);
    match plan.to_lowercase().as_str() {
        "pro" => "Pro".into(),
        "prolite" => "Prolite".into(),
        "plus" => "Plus".into(),
        "team" => "Team".into(),
        "enterprise" => "Enterprise".into(),
        "free" => "Free".into(),
        "max" => "Max".into(),
        _ => plan,
    }
}

fn quota_bin(cfg: &Config, name: &str, override_var: &str) -> Option<PathBuf> {
    let value = cfg.get(override_var).trim();
    if value.is_empty() {
        return find_bin(cfg, name, true);
    }
    let expanded = cfg.expand(value);
    let exact = in_cwd(cfg, &expanded);
    executable(&exact)
        .then_some(exact)
        .or_else(|| find_bin(cfg, &expanded.to_string_lossy(), true))
}

fn round(value: f64, digits: usize) -> f64 {
    format!("{value:.digits$}").parse().unwrap_or(value)
}

fn number(value: &Value) -> Option<f64> {
    value
        .as_f64()
        .or_else(|| value.as_str()?.trim().parse().ok())
        .or_else(|| value.as_bool().map(|v| f64::from(u8::from(v))))
}

fn normalize_window(pct: &Value, resets: &Value, now: DateTime<FixedOffset>) -> Value {
    let Some(pct) = number(pct) else {
        return Value::Null;
    };
    let resets = parse_ts(resets);
    let used = if pct.is_nan() {
        100.0
    } else {
        round(pct, 1).clamp(0.0, 100.0)
    };
    let remaining = round(100.0 - used, 1).clamp(0.0, 100.0);
    json!({
        "usedPct": used, "remainingPct": remaining, "resetsAt": resets.map(iso_time),
        "expired": resets.is_some_and(|time| time <= now)
    })
}

fn fmt_age(seconds: f64) -> String {
    let mins = ((seconds / 60.0).floor() as i64).max(1);
    if mins < 60 {
        format!("{mins}분 전")
    } else if mins < 1440 {
        format!("{}시간 전", mins / 60)
    } else {
        format!("{}일 전", mins / 1440)
    }
}

fn http_get_json(
    url: &str,
    headers: &[(&str, &str)],
    timeout: f64,
) -> std::result::Result<Value, (String, Option<u16>)> {
    let proxy_configured = ["https_proxy", "HTTPS_PROXY", "all_proxy", "ALL_PROXY"]
        .iter()
        .any(|name| std::env::var_os(name).is_some_and(|value| !value.is_empty()));
    let network_error = |err: reqwest::Error, awaiting_response: bool| {
        let mut cause: &(dyn Error + 'static) = &err;
        let mut message = None;
        while let Some(next) = cause.source() {
            cause = next;
            if let Some(io) = next.downcast_ref::<io::Error>() {
                message = Some(match io.raw_os_error() {
                    Some(n) => format!(
                        "[Errno {n}] {}",
                        io.to_string()
                            .split(" (os error ")
                            .next()
                            .unwrap_or_default()
                    ),
                    None => io.to_string(),
                });
            }
        }
        let message =
            if err.is_timeout() && (err.is_connect() || (awaiting_response && proxy_configured)) {
                format!(
                    "<urlopen error {}>",
                    message
                        .as_deref()
                        .filter(|text| text.starts_with("[Errno "))
                        .unwrap_or("timed out")
                )
            } else if err.is_timeout() {
                "The read operation timed out".to_owned()
            } else {
                format!(
                    "<urlopen error {}>",
                    message.unwrap_or_else(|| cause.to_string())
                )
            };
        (message.chars().take(60).collect(), None)
    };
    let timeout = Duration::from_secs_f64(timeout.max(1.0));
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|err| (err.to_string(), None))?;
    let body = runtime.block_on(async {
        let client = Client::builder()
            .http1_only()
            .connect_timeout(timeout)
            .read_timeout(timeout)
            .user_agent("Python-urllib/3.9")
            .build()
            .map_err(|err| network_error(err, false))?;
        let mut request = client.get(url).header("Connection", "close");
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        let response = request
            .send()
            .await
            .map_err(|err| network_error(err, true))?;
        let code = response.status().as_u16();
        if !(200..300).contains(&code) {
            return Err((format!("HTTP {code}"), Some(code)));
        }
        response
            .bytes()
            .await
            .map_err(|err| network_error(err, false))
    })?;
    let source = String::from_utf8_lossy(&body);
    serde_json::from_str(&source).map_err(|err| {
        (
            format!("JSON 파싱 실패 ({})", py_json_error(&source, &err)),
            None,
        )
    })
}

struct Settings<'a> {
    title: &'a str,
    interval: u64,
    timeout: u64,
    stale_min: u64,
    warn: u64,
    crit: u64,
    accounts: String,
    metric: String,
    show_unsupported: bool,
    color: bool,
}

impl<'a> Settings<'a> {
    fn new(cfg: &'a Config) -> Result<Self> {
        let interval = py_int(cfg, "QUOTA_INTERVAL", "1800", 1, None)?;
        let timeout = py_int(cfg, "QUOTA_TIMEOUT", "20", 1, None)?;
        let stale_default = (interval.saturating_mul(2) / 60).max(60).to_string();
        let stale_min = py_int(cfg, "QUOTA_STALE_MIN", &stale_default, 1, None)?;
        let warn = py_int(cfg, "QUOTA_WARN_PCT", "70", 1, Some(100))?;
        let crit = py_int(cfg, "QUOTA_CRIT_PCT", "90", 1, Some(100))?;
        let accounts = cfg.default("QUOTA_ACCOUNTS", "ok").trim().to_lowercase();
        if !matches!(accounts.as_str(), "ok" | "active" | "all") {
            return Err(Exit::new(
                1,
                format!(
                    "설정 오류: QUOTA_ACCOUNTS 값은 ok, active, all 중 하나여야 합니다: {}",
                    py_repr(&accounts)
                ),
            ));
        }
        let metric = cfg.default("QUOTA_METRIC", "used").trim().to_lowercase();
        if !matches!(metric.as_str(), "used" | "remaining") {
            return Err(Exit::new(
                1,
                format!(
                    "설정 오류: QUOTA_METRIC 값은 used, remaining 중 하나여야 합니다: {}",
                    py_repr(&metric)
                ),
            ));
        }
        Ok(Self {
            title: cfg.or("QUOTA_TITLE", "구독 한도"),
            interval,
            timeout,
            stale_min,
            warn,
            crit,
            accounts,
            metric,
            show_unsupported: matches!(
                cfg.get("QUOTA_SHOW_UNSUPPORTED")
                    .trim()
                    .to_lowercase()
                    .as_str(),
                "1" | "true" | "yes" | "on"
            ),
            color: false,
        })
    }

    fn collect(&self, cfg: &Config, now: DateTime<FixedOffset>) -> Vec<Value> {
        const AUTO: [&str; 4] = ["claude", "codex", "agy", "kiro"];
        let raw = cfg
            .or("QUOTA_PROVIDERS", "auto")
            .replace(',', " ")
            .to_lowercase();
        let automatic = raw.split_whitespace().any(|token| token == "auto");
        let mut providers = Vec::new();
        if automatic {
            providers.extend(AUTO);
        } else {
            for token in raw.split_whitespace() {
                let provider = match token {
                    "claude-code" | "claudecode" => "claude",
                    "antigravity" => "agy",
                    "kiro-cli" => "kiro",
                    _ => token,
                };
                if AUTO.contains(&provider) && !providers.contains(&provider) {
                    providers.push(provider);
                }
            }
        }
        let ctx = Context {
            cfg,
            now,
            timeout: self.timeout,
            stale_min: self.stale_min,
            show_unsupported: self.show_unsupported,
            account_mode: &self.accounts,
        };
        thread::scope(|scope| {
            let ctx = &ctx;
            providers
                .into_iter()
                .map(|provider| {
                    (
                        provider,
                        scope.spawn(move || match provider {
                            "claude" => claude_codex::claude(ctx, !automatic),
                            "codex" => claude_codex::codex(ctx, !automatic),
                            "agy" => agy_kiro::agy(ctx, !automatic),
                            "kiro" => agy_kiro::kiro(ctx, !automatic),
                            _ => unreachable!(),
                        }),
                    )
                })
                .collect::<Vec<_>>()
                .into_iter()
                .filter_map(|(provider, task)| {
                    task.join().unwrap_or_else(|_| {
                        Some(result(
                            provider,
                            provider,
                            "error",
                            "internal",
                            Some("조회 실패"),
                            vec![],
                        ))
                    })
                })
                .collect()
        })
    }

    fn style(&self, code: &str, value: impl AsRef<str>) -> String {
        color(self.color, code, value)
    }

    fn filter<'v>(&self, accounts: &'v [Value]) -> (Vec<&'v Value>, usize) {
        let mut ordered = accounts.iter().collect::<Vec<_>>();
        ordered.sort_by_key(|a| (!truth(&a["active"]), a["number"].as_i64().unwrap_or(0)));
        match self.accounts.as_str() {
            "all" => (ordered, 0),
            "active" => {
                ordered.retain(|a| truth(&a["active"]));
                (ordered, 0)
            }
            _ => {
                let len = ordered.len();
                ordered.retain(|a| {
                    truth(&a["active"]) || matches!(text(&a["status"]), "ok" | "stale")
                });
                let skipped = len - ordered.len();
                (ordered, skipped)
            }
        }
    }

    fn dot(&self, account: &Value) -> String {
        match text(&account["status"]) {
            "stale" => self.style("2", "·"),
            "ok" => {
                let peak = ["fiveHour", "sevenDay", "monthly"]
                    .into_iter()
                    .filter_map(|key| {
                        let win = &account[key];
                        (!truth(&win["expired"]))
                            .then(|| number(&win["usedPct"]))
                            .flatten()
                    })
                    .reduce(f64::max);
                match peak {
                    None => self.style("2", "·"),
                    Some(pct) if pct >= self.crit as f64 => self.style("31", "●"),
                    Some(pct) if pct >= self.warn as f64 => self.style("33", "●"),
                    _ => self.style("32", "●"),
                }
            }
            _ => self.style("31", "●"),
        }
    }

    fn percentage(&self, win: &Value) -> String {
        let used = number(&win["usedPct"]);
        let pct = if self.metric == "remaining" {
            number(&win["remainingPct"])
                .or_else(|| used.map(|pct| round(100.0 - pct, 1).clamp(0.0, 100.0)))
        } else {
            used
        };
        pct.map_or_else(
            || "-".into(),
            |val| {
                let integer = val.round_ties_even();
                if (val - integer).abs() < 0.05 {
                    format!("{integer:.0}%")
                } else {
                    format!("{val:.1}%")
                }
            },
        )
    }

    fn windows(&self, account: &Value, now: DateTime<FixedOffset>) -> String {
        let error = text(&account["error"]);
        match text(&account["status"]) {
            "stale" => return self.style("2", fallback(error, "갱신 대기")),
            "ok" => {}
            _ => return self.style("31", fallback(error, "오류")),
        }
        let mut parts = Vec::new();
        for (key, name) in [
            ("fiveHour", "5h"),
            ("sevenDay", "주간"),
            ("monthly", "월간"),
        ] {
            let window = &account[key];
            if !truth(window) || truth(&window["expired"]) {
                continue;
            }
            let mut label = format!("{name} {}", self.percentage(window));
            if let Some(time) = parse_ts(&window["resetsAt"]) {
                let fmt = if time.date_naive() == now.date_naive() {
                    "%H:%M"
                } else {
                    "%m/%d %H:%M"
                };
                label.push(' ');
                label.push_str(&self.style("2", format!("({})", time.format(fmt))));
            }
            if key == "monthly" {
                if let (Some(used), Some(limit)) =
                    (number(&window["used"]), number(&window["limit"]))
                {
                    let count = if self.metric == "remaining" {
                        format!(
                            "{}/{} 남음",
                            fmt_count((limit - used).max(0.0)),
                            fmt_count(limit)
                        )
                    } else {
                        format!("{}/{}", fmt_count(used), fmt_count(limit))
                    };
                    label.push(' ');
                    label.push_str(&self.style("2", count));
                }
            }
            parts.push(label);
        }
        for scoped in items(&account["scoped"]) {
            if number(&scoped["usedPct"]).is_some_and(|n| n > 0.0) {
                parts.push(self.style(
                    "2",
                    format!("{} {}", py_str(&scoped["name"]), self.percentage(scoped)),
                ));
            }
        }
        if parts.is_empty() {
            self.style("2", "한도 정보 없음")
        } else {
            parts.join(" · ")
        }
    }

    fn cell(&self, name: &str, plan: &str, active: bool, col: usize) -> String {
        let prefix = if active { "*" } else { " " };
        let badge = if active { " [활성]" } else { "" };
        let mut plan_label = plan_label(plan);
        let budget = col - width(prefix) - width(badge);
        let mut display = name.to_owned();
        let plan_width = width(&plan_label);
        if width(name) + plan_width > budget {
            if budget >= plan_width + 2 {
                display = ellipsis(name, budget - plan_width);
            } else {
                let name_budget = if budget >= 2 {
                    width(name).min((budget / 2).max(2))
                } else {
                    budget
                };
                display = ellipsis(name, name_budget);
                let remaining = budget - width(&display);
                if !plan.is_empty() && remaining >= 5 {
                    plan_label = format!(" ({})", ellipsis(plan, remaining - 3));
                } else {
                    plan_label.clear();
                    display = ellipsis(name, budget);
                }
            }
        }
        let gap =
            " ".repeat(col.saturating_sub(width(&format!("{prefix}{display}{plan_label}{badge}"))));
        if self.color && active {
            format!(
                "{}{plan_label} {}{gap}",
                self.style("1", format!("{prefix}{display}")),
                self.style("36", "[활성]")
            )
        } else {
            format!("{prefix}{display}{plan_label}{badge}{gap}")
        }
    }

    fn render(&self, results: &[Value], now: DateTime<FixedOffset>, section: bool) -> String {
        let metric = if self.metric == "remaining" {
            "남은 한도"
        } else {
            "사용률"
        };
        let interval = interval_label(self.interval);
        let title = self.style("1", self.title);
        let mut out = if section {
            format!(
                "\n{title}  {}\n",
                self.style(
                    "2",
                    format!("({metric} · {} 확인 · {interval})", now.format("%H:%M"))
                )
            )
        } else {
            format!(
                "{title}  {}\n\n",
                self.style(
                    "2",
                    format!(
                        "{} 갱신 · {interval} · {metric}",
                        now.format("%Y-%m-%d %H:%M:%S")
                    )
                )
            )
        };
        if results.is_empty() {
            out.push_str(&format!(
                "  {} 표시할 구독이 없습니다\n",
                self.style("2", "·")
            ));
            return out;
        }

        let mut widest = 24;
        let mut prepared = Vec::new();
        for res in results {
            if matches!(text(&res["status"]), "error" | "unsupported" | "missing") {
                prepared.push((res, vec![], 0, false));
                continue;
            }
            let (shown, skipped) = self.filter(items(&res["accounts"]));
            let grouped = !shown.is_empty() && shown.iter().all(|acct| truth(&acct["group"]));
            if grouped {
                let (name, plan) = grouped_name(&shown);
                widest = widest.max(width(&plain_cell(name, plan, true)));
            }
            for acct in &shown {
                let active = !grouped && show_active(res, acct);
                let plan = if grouped { "" } else { text(&acct["plan"]) };
                widest = widest.max(width(&plain_cell(display_name(acct), plan, active)));
            }
            prepared.push((res, shown, skipped, grouped));
        }
        let col = widest.min(36);
        for (res, shown, skipped, grouped) in prepared {
            let provider = padded_label(text(&res["label"]), 12);
            let empty_provider = " ".repeat(12);
            let status = text(&res["status"]);
            let error = text(&res["error"]);
            if status == "error" {
                out.push_str(&format!(
                    "  {} {provider} {}\n",
                    self.style("31", "●"),
                    self.style("31", format!("조회 실패: {error}"))
                ));
            } else if matches!(status, "unsupported" | "missing") {
                out.push_str(&format!(
                    "  {} {provider} {}\n",
                    self.style("2", "·"),
                    self.style("2", error)
                ));
            } else if shown.is_empty() {
                let (dot, message) = if self.accounts == "active" {
                    (self.style("2", "·"), "활성 계정 없음".to_owned())
                } else {
                    let message = if skipped > 0 {
                        format!("인증 필요 {skipped}개")
                    } else {
                        "등록된 계정 없음".into()
                    };
                    (self.style("33", "●"), message)
                };
                out.push_str(&format!(
                    "  {dot} {provider} {}\n",
                    self.style("2", message)
                ));
            } else {
                if grouped {
                    let (name, plan) = grouped_name(&shown);
                    out.push_str(&format!(
                        "    {provider} {}\n",
                        self.cell(name, plan, true, col)
                    ));
                }
                for (i, acct) in shown.iter().enumerate() {
                    let provider_col = if i == 0 && !grouped {
                        &provider
                    } else {
                        &empty_provider
                    };
                    let account_col = if grouped {
                        padded_label(&format!(" {}", display_name(acct)), col)
                    } else {
                        self.cell(
                            display_name(acct),
                            text(&acct["plan"]),
                            show_active(res, acct),
                            col,
                        )
                    };
                    out.push_str(&format!(
                        "  {} {provider_col} {account_col} {}\n",
                        self.dot(acct),
                        self.windows(acct, now)
                    ));
                }
                if skipped > 0 {
                    out.push_str(&format!(
                        "    {empty_provider}  {}\n",
                        self.style("2", format!("인증 만료/오류 계정 {skipped}개 숨김"))
                    ));
                }
            }
        }
        out
    }
}

fn fallback<'a>(value: &'a str, fallback: &'a str) -> &'a str {
    if value.is_empty() {
        fallback
    } else {
        value
    }
}

fn fmt_count(value: f64) -> String {
    let integer = value.round_ties_even();
    let formatted = if value >= 100.0 || (value - integer).abs() < 0.05 {
        format!("{integer:.0}")
    } else {
        format!("{value:.1}")
    };
    let (whole, fraction) = formatted
        .split_once('.')
        .map_or((formatted.as_str(), ""), |(a, b)| (a, b));
    let (sign, digits) = whole
        .strip_prefix('-')
        .map_or(("", whole), |digits| ("-", digits));
    let mut out = String::from(sign);
    for (i, ch) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(ch);
    }
    if !fraction.is_empty() {
        out.push('.');
        out.push_str(fraction);
    }
    out
}

fn interval_label(seconds: u64) -> String {
    if seconds >= 3600 && seconds % 3600 == 0 {
        format!("{}시간마다", seconds / 3600)
    } else if seconds >= 60 && seconds % 60 == 0 {
        format!("{}분마다", seconds / 60)
    } else {
        format!("{seconds}초마다")
    }
}

fn ellipsis(s: &str, max: usize) -> String {
    if max == 0 {
        return String::new();
    }
    if width(s) <= max {
        s.to_owned()
    } else {
        format!("{}…", truncate(s, max - 1))
    }
}

fn padded_label(s: &str, max: usize) -> String {
    pad(&ellipsis(s, max), max)
}

fn display_name(acct: &Value) -> &str {
    fallback(text(&acct["displayName"]), "default")
}

fn show_active(res: &Value, acct: &Value) -> bool {
    truth(&acct["active"]) && res["source"] != "sessions"
}

fn plan_label(plan: &str) -> String {
    if plan.is_empty() {
        String::new()
    } else {
        format!(" ({plan})")
    }
}

fn plain_cell(name: &str, plan: &str, active: bool) -> String {
    let (prefix, badge) = if active {
        ("*", " [활성]")
    } else {
        (" ", "")
    };
    format!("{prefix}{name}{}{badge}", plan_label(plan))
}

fn grouped_name<'a>(shown: &[&'a Value]) -> (&'a str, &'a str) {
    let email = shown
        .iter()
        .map(|a| text(&a["email"]))
        .find(|s| !s.is_empty())
        .unwrap_or("현재 계정");
    let name = email.split_once('@').map_or(email, |(name, _)| name);
    let plan = shown
        .iter()
        .map(|a| text(&a["plan"]))
        .find(|s| !s.is_empty())
        .unwrap_or_default();
    (name, plan)
}

#[derive(Default)]
struct Options {
    once: bool,
    section: bool,
    json: bool,
    color: String,
}

fn options(args: &[String]) -> Result<Options> {
    const FLAGS: [&str; 4] = ["--once", "--section", "--json", "--color"];
    let fail = |reason: String| {
        Exit::new(2, format!("usage: quotaboard.py [--once] [--section] [--json]\n                     [--color {{auto,always,never}}]\nquotaboard.py: error: {reason}"))
    };
    let mut opts = Options::default();
    let mut unknown = Vec::new();
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        if arg == "--" {
            unknown.push(arg);
            unknown.extend(args);
            break;
        }
        let (key, value) = arg
            .split_once('=')
            .map_or((arg.as_str(), None), |(k, v)| (k, Some(v)));
        let matches = FLAGS
            .iter()
            .copied()
            .filter(|flag| flag.starts_with(key))
            .collect::<Vec<_>>();
        let Some(&flag) = matches.first().filter(|_| key.starts_with("--")) else {
            unknown.push(arg);
            continue;
        };
        if matches.len() > 1 {
            return Err(fail(format!(
                "ambiguous option: {arg} could match {}",
                matches.join(", ")
            )));
        }
        if flag == "--color" {
            let value = value
                .or_else(|| {
                    args.next()
                        .filter(|s| !s.starts_with('-') || s.as_str() == "-")
                        .map(String::as_str)
                })
                .ok_or_else(|| fail("argument --color: expected one argument".into()))?;
            if !matches!(value, "auto" | "always" | "never") {
                return Err(fail(format!(
                    "argument --color: invalid choice: {} (choose from 'auto', 'always', 'never')",
                    py_repr(value)
                )));
            }
            opts.color = value.to_owned();
        } else if let Some(value) = value {
            return Err(fail(format!(
                "argument {flag}: ignored explicit argument {}",
                py_repr(value)
            )));
        } else {
            match flag {
                "--once" => opts.once = true,
                "--section" => opts.section = true,
                "--json" => opts.json = true,
                _ => unreachable!(),
            }
        }
    }
    if unknown.is_empty() {
        Ok(opts)
    } else {
        let unknown = unknown
            .into_iter()
            .map(String::as_str)
            .collect::<Vec<_>>()
            .join(" ");
        Err(fail(format!("unrecognized arguments: {unknown}")))
    }
}

pub fn run(cfg: &Config, args: &[String]) -> Result {
    let mut settings = Settings::new(cfg)?;
    install_signals(false);
    let options = options(args)?;
    let tty = io::stdout().is_terminal();
    settings.color = match options.color.as_str() {
        "always" => true,
        "never" => false,
        _ => tty,
    };
    if options.section && cfg.or("QUOTA_PROVIDERS", "auto").trim().is_empty() {
        return Ok(());
    }

    if options.json || options.section || options.once {
        let now = local_time();
        let mut results = settings.collect(cfg, now);
        if stop_signal() != 0 {
            return Err(Exit::new(128 + stop_signal(), ""));
        }
        if options.json {
            if settings.accounts == "active" {
                for row in &mut results {
                    let accounts = items(&row["accounts"]);
                    if !accounts.is_empty() {
                        let (shown, _) = settings.filter(accounts);
                        row["accounts"] = Value::Array(shown.into_iter().cloned().collect());
                    }
                }
            }
            let payload = json!({"checkedAt": iso_time(now), "intervalSeconds": settings.interval, "metric": settings.metric, "providers": results});
            println!(
                "{}",
                serde_json::to_string_pretty(&payload).expect("serialize quota")
            );
        } else {
            let frame = settings.render(&results, now, options.section);
            let mut stdout = io::stdout().lock();
            stdout.write_all(frame.as_bytes()).ok();
            stdout.flush().ok();
        }
        return Ok(());
    }

    refresh(settings.interval, tty, || {
        let now = local_time();
        settings.render(&settings.collect(cfg, now), now, false)
    })
}
