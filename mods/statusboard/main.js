// herdr-statusboard 상황판: 환경 점검, 서비스 헬스, 포트, 로컬 서비스, 구독 한도를 Herdr 앱 안의 창으로 보여 준다.
// 데이터는 `herdr-statusboard env --json`과 `quota --json`이 만든다. 이 mod는 그리기만 한다.
// 명령 팔레트의 "상황판"으로 연다. 창은 옮긴 자리를 기억하고, 닫기 전까지 앱을 다시 켜도 다시 열린다.

import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { theme, exec, home, checking, window, props, closeOverlay } from "herdr";

const TICK_MS = 10000;
const ENV_EVERY_S = 60;
const QUOTA_EVERY_S = 1800;
const ENV_TIMEOUT_MS = 90000;
const QUOTA_TIMEOUT_MS = 120000;
const CACHE = { env: "statusboard.env", quota: "statusboard.quota" };

const stop = (_e, cx) => cx.stop_propagation();

function windowsHome() {
  return /^[A-Za-z]:[\\/]/.test(home());
}

// herdr-statusboard as installed by install.sh / install.ps1; the Herdr app's PATH may lack it.
function statusboardBins() {
  const h = home();
  return [windowsHome() ? `${h}\\.local\\bin\\herdr-statusboard.exe` : `${h}/.local/bin/herdr-statusboard`, "herdr-statusboard"];
}

function readCache(key) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function clock(iso) {
  const d = iso ? new Date(iso) : null;
  if (!d || Number.isNaN(d.getTime())) return "";
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function resetDay(iso) {
  const d = iso ? new Date(iso) : null;
  if (!d || Number.isNaN(d.getTime())) return "";
  return `${d.getMonth() + 1}/${d.getDate()} ${clock(iso)}`;
}

function ageSeconds(iso) {
  const d = iso ? new Date(iso).getTime() : NaN;
  return Number.isNaN(d) ? Infinity : (Date.now() - d) / 1000;
}

// Success green from the terminal palette; themes without it fall back to "done".
function good(t) {
  return t.ansi2 || t.done;
}

function pctColor(t, pct) {
  return pct >= 90 ? t.blocked : pct >= 70 ? t.working : good(t);
}

// What needs a look, from both reports: failed checks, failed health checks, scan errors, quota errors.
export function problems(env, quota) {
  const out = [];
  for (const c of env?.checks ?? []) if (c.ok === false) out.push(`${c.section} · ${c.name}: ${c.line || `종료 코드 ${c.code}`}`);
  for (const h of env?.http?.items ?? []) if (!h.ok) out.push(`${h.group} · ${h.name}: ${h.error}`);
  if (env?.services?.error) out.push(`${env.services.title}: ${env.services.error}`);
  for (const j of env?.jenkins?.items ?? []) if (j.error) out.push(`${j.name}: ${j.error}`);
  for (const p of quota?.providers ?? []) if (p.status !== "ok" && p.error) out.push(`${p.label}: ${p.error}`);
  return out;
}

export default class Statusboard extends View {
  init(_props, cx) {
    this.env = readCache(CACHE.env);
    this.quota = readCache(CACHE.quota);
    this.errors = { env: "", quota: "" };
    this.running = { env: false, quota: false };
    this.tried = { env: 0, quota: 0 };
    if (checking()) return;
    this.refresh("env", cx);
    if (this.due("quota")) this.refresh("quota", cx);
    cx.timer.every(TICK_MS, (cx) => {
      if (!window()?.visible) return;
      if (this.due("env")) this.refresh("env", cx);
      if (this.due("quota")) this.refresh("quota", cx);
    });
  }

  // Due when both the last report and the last attempt are one interval old, so a failing
  // command waits a full interval before the next try.
  due(kind) {
    const every = this[kind]?.intervalSeconds ?? (kind === "env" ? ENV_EVERY_S : QUOTA_EVERY_S);
    const sinceTry = (Date.now() - this.tried[kind]) / 1000;
    return Math.min(ageSeconds(this[kind]?.checkedAt), sinceTry) >= every;
  }

  // Runs `herdr-statusboard env --json` or `quota --json` and keeps the last good report.
  refresh(kind, cx) {
    if (this.running[kind]) return;
    this.running[kind] = true;
    this.tried[kind] = Date.now();
    cx.notify();
    cx.spawn(async (cx) => {
      let error = "";
      try {
        const args = kind === "env" ? ["env", "--json"] : ["quota", "--json"];
        const timeout = kind === "env" ? ENV_TIMEOUT_MS : QUOTA_TIMEOUT_MS;
        for (const bin of this.bin ? [this.bin] : statusboardBins()) {
          let r;
          try {
            r = await exec(bin, args, { timeout });
          } catch (e) {
            // Not installed there, or it timed out: try the next place.
            if (bin === this.bin) this.bin = "";
            error = String(e?.message ?? e);
            continue;
          }
          this.bin = bin;
          error = "";
          if (r.code !== 0) {
            error = (r.stderr || r.stdout || `종료 코드 ${r.code}`).trim().split("\n")[0];
          } else {
            try {
              this[kind] = JSON.parse(r.stdout);
              localStorage.setItem(CACHE[kind], r.stdout);
            } catch (e) {
              error = `결과를 읽지 못했습니다: ${e?.message ?? e}`;
            }
          }
          break;
        }
      } finally {
        this.running[kind] = false;
      }
      this.errors[kind] = error;
      cx.notify();
    });
  }

  open(url) {
    if (windowsHome()) exec("cmd", ["/c", "start", "", url]).catch(() => {});
    else exec("open", [url]).catch(() => {});
  }

  dot(color) {
    return div().w(7).h(7).flex_none().rounded(4).bg(color);
  }

  section(t, title, note) {
    return h_flex()
      .gap(6)
      .items_center()
      .pt(10)
      .pb(3)
      .child(div().text_size(12).font_semibold().text_color(t.foreground).child(title))
      .when(Boolean(note), (el) => el.child(div().text_size(11).text_color(t.dim).child(note)));
  }

  textButton(t, id, label, onClick) {
    return div()
      .id(id)
      .px(8)
      .h(22)
      .flex()
      .items_center()
      .rounded(5)
      .text_size(11.5)
      .text_color(t.muted)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_mouse_down("left", stop)
      .on_click(onClick)
      .child(label);
  }

  renderChecks(t, env) {
    const rows = [];
    let section = null;
    for (const [i, c] of (env.checks ?? []).entries()) {
      if (c.section !== section) {
        section = c.section;
        rows.push(this.section(t, section));
      }
      const color = c.ok === true ? good(t) : c.ok === false ? t.blocked : t.dim;
      rows.push(
        h_flex()
          .id(`check-${i}`)
          .gap(8)
          .items_start()
          .py(2)
          .child(div().pt(5).child(this.dot(color)))
          .child(div().w(84).flex_none().text_size(12).text_color(t.foreground).child(c.name))
          .child(
            div()
              .flex_1()
              .min_w(0)
              .text_size(12)
              .text_color(c.ok === false ? t.blocked : t.muted)
              .child(c.line ?? "확인 중"),
          ),
      );
    }
    return rows;
  }

  renderHttp(t, env) {
    const items = env.http?.items ?? [];
    if (!items.length) return [];
    return [
      this.section(t, env.http.title),
      h_flex()
        .flex_wrap()
        .gap(10)
        .children(
          items.map((h, i) =>
            h_flex()
              .id(`http-${i}`)
              .gap(5)
              .items_center()
              .child(this.dot(h.ok ? good(t) : t.blocked))
              .child(div().text_size(12).text_color(h.ok ? t.foreground : t.blocked).child(h.ok ? `${h.group} ${h.name}` : `${h.group} ${h.name} · ${h.error}`)),
          ),
        ),
    ];
  }

  renderPorts(t, env) {
    const ports = env.ports ?? [];
    if (!ports.length) return [];
    return [
      this.section(t, "포트", "초록 = 열림"),
      h_flex()
        .flex_wrap()
        .gap(6)
        .children(
          ports.map((p) =>
            div()
              .px(6)
              .rounded(4)
              .bg(t.hover)
              .text_size(11.5)
              .text_color(p.open ? good(t) : t.dim)
              .child(p.port),
          ),
        ),
    ];
  }

  renderServices(t, env) {
    const services = env.services;
    if (!services) return [];
    const head = this.section(t, services.title, services.items?.length ? `포트 ${services.items.length}개` : "");
    if (services.error) return [head, div().text_size(12).text_color(t.blocked).child(services.error)];
    if (!services.items?.length) return [head, div().text_size(12).text_color(t.dim).child("켜진 서비스 없음")];
    return [
      head,
      ...services.items.map((s, i) => {
        const address = s.url ?? `:${s.port}`;
        const place = s.place ? s.place.split("/").slice(-2).join("/") : "";
        return h_flex()
          .id(`svc-${i}`)
          .gap(8)
          .items_center()
          .py(1)
          .rounded(4)
          .when(Boolean(s.url), (el) =>
            el
              .cursor_pointer()
              .hover((st) => st.bg(t.hover))
              .on_mouse_down("left", stop)
              .on_click(() => this.open(s.url)),
          )
          .child(this.dot(s.url ? good(t) : t.dim))
          .child(div().w(150).min_w(0).flex_shrink_1().truncate().text_size(12).text_color(s.url ? t.accent : t.dim).child(address))
          .child(div().flex_1().min_w(56).truncate().text_size(12).text_color(t.foreground).child(s.label || s.name))
          .when(Boolean(place), (el) => el.child(div().max_w(110).min_w(0).flex_shrink_1().truncate().text_size(11).text_color(t.dim).child(place)));
      }),
    ];
  }

  renderQuota(t) {
    const quota = this.quota;
    const head = this.section(
      t,
      "구독 한도",
      quota ? `${clock(quota.checkedAt)} 확인` : this.running.quota ? "확인 중" : "",
    );
    if (!quota) return [head, div().text_size(12).text_color(this.errors.quota ? t.blocked : t.dim).child(this.errors.quota || "확인 중")];
    const rows = [head];
    for (const p of quota.providers ?? []) {
      const ok = (p.accounts ?? []).filter((a) => a.status === "ok");
      const hidden = (p.accounts ?? []).filter((a) => a.status !== "ok");
      rows.push(
        h_flex()
          .gap(6)
          .items_center()
          .pt(4)
          .child(div().text_size(12).font_semibold().text_color(t.foreground).child(p.label))
          .when(hidden.length > 0, (el) =>
            el.child(div().text_size(11).text_color(t.dim).child(`재로그인 필요 ${hidden.length}개: ${hidden.map((a) => a.displayName).join(", ")}`)),
          ),
      );
      if (p.status !== "ok" && p.error) rows.push(div().text_size(12).text_color(t.blocked).child(p.error));
      for (const a of ok) {
        const week = a.sevenDay?.usedPct;
        const five = a.fiveHour?.usedPct;
        const pct = typeof week === "number" ? week : 0;
        rows.push(
          v_flex()
            .gap(2)
            .py(2)
            .child(
              h_flex()
                .gap(6)
                .items_center()
                .child(div().w(7).text_size(10).text_color(t.accent).child(a.active ? "●" : ""))
                .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.foreground).child(a.displayName))
                .when(typeof five === "number", (el) => el.child(div().text_size(11).text_color(t.dim).child(`5시간 ${five}%`)))
                .child(div().text_size(12).text_color(pctColor(t, pct)).child(typeof week === "number" ? `주간 ${week}%` : "주간 -"))
                .when(Boolean(a.sevenDay?.resetsAt), (el) => el.child(div().text_size(11).text_color(t.dim).child(resetDay(a.sevenDay.resetsAt)))),
            )
            .child(
              div()
                .relative()
                .ml(13)
                .h(4)
                .rounded(2)
                .bg(t.hover)
                .child(div().absolute().left(0).top(0).h_full().w(`${Math.max(0, Math.min(100, pct))}%`).rounded(2).bg(pctColor(t, pct))),
            ),
        );
      }
    }
    return rows;
  }

  renderJenkins(t, env) {
    const jenkins = env.jenkins;
    if (!jenkins) return [];
    return [
      this.section(t, jenkins.title, "Jenkins 최근 실행 1건"),
      ...jenkins.items.map((j, i) => {
        const running = !j.error && j.status !== "completed";
        const color = j.error ? t.blocked : running ? t.working : j.result === "SUCCESS" ? good(t) : t.blocked;
        const text = j.error ?? `#${j.number} ${running ? "진행 중" : j.result} ${j.start}`;
        return h_flex()
          .id(`job-${i}`)
          .gap(8)
          .items_center()
          .child(this.dot(color))
          .child(div().w(150).flex_none().truncate().text_size(12).text_color(t.foreground).child(j.name))
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(text));
      }),
    ];
  }

  render() {
    const t = theme();
    const env = this.env;
    const overlay = props()?.overlay;
    const found = problems(env, this.quota);
    const busy = this.running.env || this.running.quota;
    const status = busy ? "갱신 중" : env ? `${clock(env.checkedAt)} 갱신` : "";
    const error = [this.errors.env && `환경 점검 실패: ${this.errors.env}`, this.errors.quota && `한도 조회 실패: ${this.errors.quota}`]
      .filter(Boolean)
      .join(" · ");

    const body = v_flex()
      .id("statusboard-body")
      .flex_1()
      .min_h(0)
      .px(14)
      .pb(14)
      .overflow_y_scrollbar()
      .when(Boolean(error), (el) => el.child(div().pt(8).text_size(11.5).text_color(t.blocked).child(error)))
      .when(found.length > 0, (el) =>
        el.child(
          v_flex()
            .mt(10)
            .p(8)
            .gap(3)
            .rounded(6)
            .border(1)
            .border_color(t.blocked)
            .child(div().text_size(12).font_semibold().text_color(t.blocked).child(`확인 필요 ${found.length}`))
            .children(found.map((line) => div().text_size(12).text_color(t.foreground).child(line))),
        ),
      );
    const content = env
      ? [
          ...this.renderChecks(t, env),
          ...this.renderHttp(t, env),
          ...this.renderPorts(t, env),
          ...this.renderServices(t, env),
          ...this.renderJenkins(t, env),
          ...this.renderQuota(t),
        ]
      : [
          div().pt(12).text_size(12).text_color(t.dim).child(this.running.env ? "첫 점검 중입니다." : "점검 결과가 없습니다."),
          ...this.renderQuota(t),
        ];

    return v_flex()
      .id("statusboard")
      .size_full()
      .bg(t.background)
      .child(
        h_flex()
          .flex_none()
          .h(38)
          .px(14)
          .gap(8)
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .child(div().text_size(13).font_semibold().text_color(t.foreground).child(env?.title || "상황판"))
          .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(status))
          .child(
            this.textButton(t, "refresh", "새로고침", (_e, cx) => {
              this.refresh("env", cx);
              this.refresh("quota", cx);
            }),
          )
          .when(Boolean(overlay), (el) => el.child(this.textButton(t, "close", "닫기", () => closeOverlay(overlay)))),
      )
      .child(body.children(content));
  }
}
