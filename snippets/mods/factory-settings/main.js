// 공장 패널: 이 PC의 Herdr 공장을 켜고, 웹 보드·관제 화면으로 가고, 등록된 예약과
// 역할·모델·세부 운영 설정을 본다.
// 값은 공장 CLI(herdr-factory factory settings|setting)로만 읽고 쓴다. 저장 형식과
// 검사(허용 값, routes 고정, 이전 값 확인)는 공장 쪽 코드가 맡는다.
import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { checking, exec, focused, home, nextCommand, notify, panes, run, spaces, terminals, theme, window } from "herdr";

const LIVE_TAB = "공장 관제";
const SCHED_STATUS = { succeeded: ["성공", "done"], failed: ["실패", "blocked"], running: ["실행 중", "working"], skipped: ["건너뜀", "dim"], lost: ["끝 기록 없음", "blocked"] };

// 웹 보드: herdr-board-slice(@vercel/board). Herdr 터미널 안에서 돌아야 herdr-core 소켓을 받으므로
// The server tab contains logs. The interactive HTML viewer belongs beside the conversation.
const BOARD_TAB = "보드 서버";
const BOARD_PORT = 4311;
const BOARD_DIR = "projects/herdr-board-slice";

// IDs carry the role. Never join by position or translated label, and retain unmatched fields.
function roleRows(fields) {
  const byId = new Map(fields.map(f => [f.id, f]))
  const pairs = new Map()
  for (const model of fields) {
    if (!model.id.endsWith('_model')) continue
    const role = model.id.slice(0, -6)
    const effort = byId.get(role + '_effort') || byId.get(role + '_thinking')
    if (!effort) continue
    const row = { name: model.label.replace(/\s+(모델|model)$/i, ''), model, effort }
    pairs.set(model.id, row)
    pairs.set(effort.id, row)
  }
  return [...new Set(fields.map(f => pairs.get(f.id) || { field: f }))]
}

function two(n) { return String(n).padStart(2, "0"); }
function when(iso) {
  if (!iso) return "-";
  const d = new Date(iso), now = new Date();
  const time = `${two(d.getHours())}:${two(d.getMinutes())}`;
  if (d.toDateString() === now.toDateString()) return `오늘 ${time}`;
  if (d.toDateString() === new Date(now.getTime() + 86400000).toDateString()) return `내일 ${time}`;
  return `${d.getMonth() + 1}/${d.getDate()} ${time}`;
}
const STATE = {
  on: ["켜짐", "done"],
  paused: ["일시정지", "blocked"],
  partial: ["일부 꺼짐", "blocked"],
  off: ["꺼짐", "dim"],
  unknown: ["확인 중", "dim"],
};

function parse(r) {
  if (r.code !== 0) throw new Error((r.stderr || r.stdout || `exit ${r.code}`).trim().split("\n").pop());
  return JSON.parse(r.stdout);
}

export default class FactorySettings extends View {
  init(_props, cx) {
    this.state = "unknown";
    this.detail = "";
    this.device = "local";
    this.targets = [{ id: "local", label: "이 Mac" }];
    this.serial = 0;
    this.groups = [];
    this.jobs = [];
    this.otherSlots = [];
    this.error = "";
    this.outdated = false;
    this.busy = "";
    this.open = null; // 펼친 설정 id
    this.confirm = null; // { id, value }: 위험 설정의 두 번째 확인
    this.folded = {};
    this.decisions = null; // 이 Mac 보드의 결정 건수, 보드가 꺼져 있으면 null
    if (checking()) return;
    cx.spawn(async cx => {
      for (;;) {
        if (await nextCommand() === "open-board") this.openBoard(cx);
      }
    });
    try { this.folded = JSON.parse(localStorage.getItem("folded") ?? "{}") || {}; } catch { this.folded = {}; }
    const machine = spaces().find(s => s.active)?.machine;
    cx.spawn(async cx => {
      try {
        const items = parse(await this.profile(["list"])).targets;
        this.targets = items;
        this.device = items.find(t => t.machine === machine)?.id || "local";
      } catch (e) {
        this.error = String(e.message ?? e);
      }
      this.refresh(cx);
    });
    cx.timer.every(20000, (cx) => { if (window()?.visible && !this.busy && !this.reading) this.refresh(cx); });
  }

  factory(args, timeout = 40000) {
    return exec(`${home()}/.local/bin/herdr-factory`, args, { timeout });
  }

  profile(args) {
    return exec("/bin/zsh", ["-lc", 'exec node "$@"', "herdr-settings", home() + "/" + BOARD_DIR + "/bin/factory-settings.mjs", ...args], {timeout: 76000});
  }

  selectDevice(id, cx) {
    if (this.busy) return;
    this.device = id;
    this.groups = [];
    this.open = this.confirm = null;
    this.otherSlots = [];
    this.error = "";
    this.refresh(cx);
    cx.notify();
  }

  refresh(cx) {
    const current = ++this.serial;
    this.reading = current;
    const device = this.device;
    this.countDecisions(cx);
    cx.spawn(async (cx) => {
      try {
        const [status, workers, settings, sched] = await Promise.all([
          this.factory(["factory", "status"]),
          this.factory(["workers", "status"]),
          // 보드에서 바꾼 값도 다음 갱신에 표시한다.
          this.profile([device]),
          exec(`${home()}/.local/bin/herdr-sched`, ["ls", "--json"], { timeout: 30000 }).catch(() => null),
        ]);
        if (current !== this.serial || device !== this.device) return;
        try { this.jobs = sched?.code === 0 ? JSON.parse(sched.stdout) : []; } catch { this.jobs = []; }
        const snap = parse(status);
        const local = (snap.hosts ?? []).find((h) => h.id === "local");
        const lines = (workers.stdout ?? "").trim().split("\n").filter(Boolean);
        const connected = lines.length > 0 && lines.every((l) => l.includes("연결됨") || l.includes("외부 관리"));
        const live = Boolean(local?.online && local?.fresh);
        this.state = snap.paused ? "paused" : live && connected ? "on" : live || connected ? "partial" : "off";
        this.detail = [`관제 ${live ? "켜짐" : "꺼짐"}`, `작업자 ${connected ? "연결됨" : "확인 필요"}`,
          snap.controller_version ? `v${snap.controller_version}` : ""].filter(Boolean).join(" · ");
        this.error = "";
        this.outdated = false;
        // 1.5.12 이하 공장에는 settings 명령이 없다: 켜기·관제는 그대로 쓰고 안내만 한다.
        if (settings && settings.code !== 0 && /invalid choice/.test(settings.stderr ?? "")) this.outdated = true;
        else if (settings) {
          const data = parse(settings);
          if (data.id !== device) throw new Error("설정 대상 불일치");
          this.targets = data.targets;
          if (this.confirm && data.groups.flatMap(g => g.fields).find(f => f.id === this.confirm.id)?.value !== this.confirm.old) this.confirm = null;
          this.groups = data.groups ?? [];
          this.otherSlots = data.other_slot_projects ?? [];
        }
      } catch (e) {
        if (current !== this.serial) return;
        this.groups = [];
        this.error = String(e.message ?? e);
      } finally {
        if (this.reading === current) this.reading = null;
      }
      cx.notify();
    });
  }

  // 결정 버튼의 건수: 이 Mac 보드의 결정 목록(GET /api/decisions)을 센다. 보드가 꺼져 있으면 건수 없이 둔다.
  countDecisions(cx) {
    cx.spawn(async (cx) => {
      let count = null;
      try {
        const r = await fetch(`http://127.0.0.1:${BOARD_PORT}/api/decisions`);
        const data = r.ok ? await r.json() : null;
        if (Array.isArray(data?.cards)) count = data.cards.length;
      } catch { /* 보드가 꺼져 있다. */ }
      if (count !== this.decisions) {
        this.decisions = count;
        cx.notify();
      }
    });
  }

  // 결정 패널(factory-decisions 모드)을 지금 탭의 오른쪽에 연다. 이미 열려 있으면 그 패널로 간다.
  openDecisions() {
    const here = focused();
    const prior = panes().find((p) => p.mod === "factory-decisions" && p.tab === here?.tab);
    if (prior) {
      run("pane.focus", { pane: prior.pane });
      return;
    }
    if (!here?.pane) {
      notify({ title: "공장", body: "작업 탭에서 결정을 열어 주세요.", level: "error" });
      return;
    }
    run("pane.split", { pane: here.pane, direction: "right", mod: "factory-decisions" });
  }

  // 관제 화면(herdr-factory live)이 공장 상태를 모으고 작업을 배정한다. 없으면 이 PC의
  // 공간에 탭 하나를 열고, 있으면 그 탭을 보여 준다.
  liveTab() {
    for (const space of spaces()) {
      if (space.machine) continue;
      const tab = space.tabs.find((t) => t.name === LIVE_TAB);
      if (tab) return { space, tab };
    }
    return null;
  }

  openLive(focus) {
    const found = this.liveTab();
    if (found) {
      if (focus) run("tab.select", { id: found.tab.id });
      return;
    }
    const space = spaces().find((s) => !s.machine && s.name === "공장") ?? spaces().find((s) => !s.machine);
    run("tab.new", {
      name: LIVE_TAB,
      ...(space ? { space: space.id } : {}),
      folder: home(),
      argv: [`${home()}/.local/bin/herdr-factory`, "live"],
      focus,
    });
  }

  async boardUp(machine = null) {
    const r = await exec("curl", ["-fsS", "-m", "2", "-o", "/dev/null", "-w", "%{http_code}", `http://127.0.0.1:${BOARD_PORT}/api/snapshot`], { on: machine, timeout: 5000 });
    return r.code === 0 && r.stdout.trim() === "200";
  }

  boardTab(machine = null) {
    for (const space of spaces()) {
      if (space.machine !== machine) continue;
      const tab = space.tabs.find(t => t.name === BOARD_TAB || t.name === "공장 보드");
      if (tab) return tab;
    }
    return null;
  }

  startBoard(space = spaces().find(s => !s.machine && s.name === "공장") ?? spaces().find(s => !s.machine), retry = false) {
    if (!space || (!retry && this.boardTab(space.machine))) return;
    run("tab.new", {
      name: BOARD_TAB, space: space.id,
      argv: ["/bin/zsh", "-lc", `exec npm --prefix ~/${BOARD_DIR} run board -- --no-open`],
      focus: false,
    });
  }

  openBoard(cx) {
    if (this.busy) return;
    const here = focused();
    const space = spaces().find(s => s.id === here?.space);
    if (!here?.pane || !space) {
      notify({ title: "공장", body: "작업 탭에서 보드를 열어 주세요.", level: "error" });
      return;
    }
    this.busy = "보드 열기";
    cx.notify();
    cx.spawn(async cx => {
      try {
        let host = space;
        const script = BOARD_DIR + "/bin/workflow-side.cjs";
        // Probe using the target's shell and home. Never send the viewing Mac's paths to another host.
        if (space.machine) {
          const available = await exec("/bin/zsh", ["-lc", 'test -f "$HOME/$1" && command -v node', "herdr-workflow", script],
            { on: space.machine, timeout: 6000 }).catch(() => null);
          if (available?.code !== 0) {
            host = spaces().find(s => !s.machine && s.name === "공장") ?? spaces().find(s => !s.machine);
            if (!host) throw new Error("보드를 설치한 Mac이 필요합니다.");
          }
        }
        const localFallback = host !== space;
        let up = await this.boardUp(host.machine);
        if (!up && this.boardTab(host.machine)) {
          // A restored tab may be an idle shell. Never close it or type into it.
          await cx.sleep(1500);
          up = await this.boardUp(host.machine);
        }
        if (!up) this.startBoard(host, true);
        for (let i = 0; i < 20 && !up; i++) { await cx.sleep(1000); up = await this.boardUp(host.machine); }
        if (!up) throw new Error("보드 서버 탭의 실행 상태를 확인하세요.");
        if (focused()?.tab !== here.tab || !panes().some(p => p.pane === here.pane)) return;
        const argv = ["/bin/zsh","-lc",'exec node "$HOME/$1"',"herdr-workflow",script];
        const existing = () => {
          const live = new Map(terminals().filter(t => t.state === "live").map(t => [t.address, t]));
          return panes().find(p => {
            if (localFallback ? p.terminal?.includes("/") : p.tab !== here.tab) return false;
            const t = live.get(p.terminal);
            // Some core snapshots omit argv. The viewer sets its own OSC title on startup.
            return t && (t.argv?.some(a => a === script || a.endsWith("/" + script)) ||
              (!t.argv?.length && p.title === "Herdr Workflow"));
          });
        };
        const prior = existing();
        if (localFallback) {
          notify({ title: "보드", body: "원격 기기에 뷰어가 없어 이 Mac의 보드를 엽니다." });
          if (prior) run("tab.select", {id:prior.tab});
          else run("tab.new", {space:host.id, name:"보드", argv});
        }
        if (prior) {
          const zoomed = panes().find(p => p.tab === prior.tab && p.zoomed);
          if (zoomed) run("pane.zoom", {pane:zoomed.pane});
          run("pane.focus", {pane:prior.pane});
        }
        else if (!localFallback) {
          run("pane.split", {pane:here.pane, direction:"right", argv});
          let created;
          for (let i = 0; i < 20 && !created; i++) {
            await cx.sleep(250);
            created = existing();
          }
          if (!created) throw new Error("HTML 뷰어 실행을 확인하지 못했습니다.");
          run("pane.rename", {pane:created.pane, name:"보드"});
          if (focused()?.pane === created.pane) run("pane.focus", {pane:here.pane});
        }
      } catch (e) {
        notify({ title: "공장", body: "보드 열기 실패 · " + e.message, level: "error" });
      } finally {
        this.busy = "";
        cx.notify();
      }
    });
  }

  act(cx, label, steps, after) {
    if (this.busy) return;
    this.busy = label;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        for (const args of steps) {
          const r = await this.factory(args, 60000);
          if (r.code !== 0) throw new Error((r.stderr || r.stdout || `exit ${r.code}`).trim().split("\n").pop());
        }
        if (after) after();
      } catch (e) {
        notify({ title: "공장", body: `${label} 실패: ${e.message ?? e}`, level: "error" });
      }
      this.busy = "";
      this.refresh(cx);
    });
  }

  turnOn(cx) {
    this.act(cx, "켜기", [["workers", "start"]], () => {
      this.openLive(false);
      this.startBoard();
      notify({ title: "공장", body: "작업자를 켜고 관제 화면과 보드를 띄웠습니다" });
    });
  }

  choose(cx, field, value) {
    if (value === field.value || this.busy) return;
    // 선택한 PC와 이전 값을 확인한 뒤 적용한다.
    const confirmed = this.confirm?.id === field.id && this.confirm.value === value;
    if (!confirmed) {
      this.confirm = { id: field.id, value, old: field.value };
      cx.notify();
      return;
    }
    const target = value;
    const device = this.device;
    this.serial++;
    this.confirm = null;
    this.busy = "저장";
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await this.profile([device, field.id, String(field.value), String(target), "confirmed"]);
        if (r.code === 3) notify({ title: "공장", body: `${field.label}: 다른 곳에서 먼저 바뀌어 다시 불러왔습니다`, level: "warning" });
        else parse(r);
      } catch (e) {
        notify({ title: "공장", body: `${field.label} 저장 실패: ${e.message ?? e}`, level: "error" });
      }
      this.busy = "";
      this.refresh(cx);
    });
  }

  button(id, label, onClick, strong = false) {
    const t = theme();
    const off = Boolean(this.busy);
    return div().id(id).px(10).py(4).rounded(6).border(1).text_size(12)
      .border_color(strong ? t.done : t.border).text_color(off ? t.dim : t.foreground)
      .when(strong, (el) => el.font_semibold())
      .when(!off, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click(onClick))
      .child(label);
  }

  header() {
    const t = theme();
    const [label, color] = STATE[this.state];
    const on = this.state === "on";
    return v_flex().gap(8).p(12).rounded(8).bg(t.raised)
      .child(h_flex().gap(8).items_center()
        .child(div().size(9).rounded(5).bg(t[color] ?? t.dim))
        .child(div().flex_1().font_semibold().text_color(t.foreground).child(`이 Mac 공장 ${label}`))
        .when(Boolean(this.busy), (el) => el.child(div().text_size(12).text_color(t.working).child(`${this.busy} 중…`))))
      .when(Boolean(this.detail), (el) => el.child(div().text_size(12).text_color(t.muted).child(this.detail)))
      .child(h_flex().gap(6).flex_wrap()
        .when(!on && this.state !== "paused", (el) => el.child(this.button("turn-on", "공장 켜기", (_e, cx) => this.turnOn(cx), true)))
        .when(this.state === "paused", (el) => el.child(this.button("resume", "다시 가동", (_e, cx) => this.act(cx, "다시 가동", [["factory", "resume"]]), true)))
        .when(on, (el) => el.child(this.button("pause", "일시정지", (_e, cx) => this.act(cx, "일시정지", [["factory", "pause"]]))))
        .when(window()?.platform === "macos", (el) => el.child(this.button("board", "보드", (_e, cx) => this.openBoard(cx))))
        .child(this.button("decisions", this.decisions ? `결정 ${this.decisions}` : "결정", () => this.openDecisions(), Boolean(this.decisions)))
        .child(this.button("live", "관제 화면", () => this.openLive(true)))
        .child(this.button("refresh", "새로고침", (_e, cx) => this.refresh(cx))));
  }

  roleHeading() {
    const t = theme();
    return h_flex().px(6).py(3).gap(6).items_center().text_color(t.muted).text_size(11.5)
      .child(div().flex_1().child("역할"))
      .child(div().w(104).px(7).child("모델"))
      .child(div().w(89).px(7).child("추론"));
  }

  role(row) {
    const t = theme();
    const active = [row.model, row.effort].find(f => f.id === this.open);
    const cell = (f, width) => {
      const open = active?.id === f.id;
      return h_flex().id("role-" + f.id).w(width).gap(3).px(6).py(5).items_center().rounded(5)
        .border(1).border_color(open ? t.done : t.border).bg(open ? t.selected : t.chrome)
        .when(!this.busy, el => el.cursor_pointer().hover(s => s.bg(t.hover))
          .on_click((_e, cx) => { this.open = open ? null : f.id; this.confirm = null; cx.notify(); }))
        .child(div().flex_1().truncate().text_size(12).text_color(f.locked ? t.muted : t.foreground)
          .child(f.labels?.[f.value] ?? f.value))
        .when(!!f.locked, el => el.child(div().text_size(10).text_color(t.dim).child("고정")))
        .when(!f.locked, el => el.child(svg("mods/files/" + (open ? "chevron-down" : "chevron-right") + ".svg").size(11).text_color(t.dim)));
    };
    return v_flex().id("pair-" + row.model.id).gap(5).px(6).py(3).rounded(6)
      .when(!!active, el => el.bg(t.raised))
      .child(h_flex().gap(6).items_center()
        .child(div().flex_1().min_w(0).text_size(12.5).text_color(t.foreground).child(row.name))
        .child(cell(row.model, 104))
        .child(cell(row.effort, 89)))
      .when(!!active, el => el.child(this.editor(active)));
  }

  field(f) {
    const t = theme();
    const open = this.open === f.id;

    return v_flex().id(`f-${f.id}`).gap(6).px(10).py(7).rounded(6).when(open, (el) => el.bg(t.raised))
      .child(h_flex().id(`fh-${f.id}`).gap(8).items_center().cursor_pointer()
        .on_click((_e, cx) => { this.open = open ? null : f.id; this.confirm = null; cx.notify(); })
        .child(div().flex_1().truncate().text_size(12.5).text_color(t.foreground).child(f.label))
        .when(Boolean(f.locked), (el) => el.child(div().text_size(11).text_color(t.dim).child("고정")))
        .child(div().text_size(12).text_color(open ? t.foreground : t.muted).child(f.labels?.[f.value] ?? f.value))
        .child(svg(`mods/files/${open ? "chevron-down" : "chevron-right"}.svg`).size(12).text_color(t.dim)))
      .when(open, (el) => el.child(this.editor(f)));
  }

  editor(f) {
    const t = theme();
    const pending = this.confirm?.id === f.id ? this.confirm.value : null;
    const hint = div().text_size(11.5).text_color(t.muted).child(f.locked || f.hint);
    if (f.locked) return hint;
    return v_flex().gap(6).pb(4)
        .child(h_flex().gap(5).flex_wrap().children(f.values.map((v) => {
          const on = v === f.value, picked = v === pending;
          return div().id(`v-${f.id}-${v}`).px(8).py(3).rounded(5).border(1).text_size(12)
            .border_color(on ? t.done : picked ? t.blocked : t.border)
            .bg(on ? t.selected : t.chrome).text_color(on ? t.foreground : t.muted)
            .when(!on && !f.locked && !this.busy, (c) => c.cursor_pointer().hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => this.choose(cx, f, v)))
            .child(f.labels?.[v] ?? v);
        })))
        .when(pending !== null, (c) => c.child(h_flex().gap(6).items_center()
          .child(div().flex_1().text_size(12).text_color(t.blocked).child(`${this.targets.find(d => d.id === this.device)?.label} · ${f.labels?.[pending] ?? pending}(으)로 바꿀까요?`))
          .child(this.button(`ok-${f.id}`, "적용", (_e, cx) => this.choose(cx, f, pending), true))
          .child(this.button(`no-${f.id}`, "취소", (_e, cx) => { this.confirm = null; cx.notify(); }))))
        .child(hint);
  }

  schedules() {
    const t = theme();
    const title = "예약";
    const folded = this.folded[title] ?? false;
    const bad = this.jobs.filter((j) => j.loaded && !j.paused && ["failed", "lost"].includes(j.last?.status)).length;
    const row = (j) => {
      const [label, color] = j.paused ? ["일시정지", "dim"] : !j.loaded ? ["미설치", "dim"] : SCHED_STATUS[j.last?.status] ?? ["기록 없음", "dim"];
      return h_flex().id(`job-${j.id}`).gap(8).items_center().px(10).py(5)
        .child(div().size(7).rounded(4).flex_none().bg(t[color] ?? t.dim))
        .child(div().flex_1().truncate().text_size(12.5).text_color(t.foreground).child(j.name))
        .child(div().text_size(11.5).text_color(color === "blocked" ? t.blocked : t.muted).child(label))
        .child(div().w(78).text_size(11.5).text_color(t.dim).child(j.paused || !j.loaded ? "-" : when(j.next)));
    };
    return v_flex().id("g-schedules").gap(2)
      .child(h_flex().id("gh-schedules").gap(6).items_center().px(4).py(4).cursor_pointer()
        .on_click((_e, cx) => {
          this.folded[title] = !folded;
          localStorage.setItem("folded", JSON.stringify(this.folded));
          cx.notify();
        })
        .child(svg(`mods/files/${folded ? "chevron-right" : "chevron-down"}.svg`).size(12).text_color(t.dim))
        .child(div().flex_1().text_size(12).font_semibold().text_color(t.muted).child(`${title} (herdr-sched)`))
        .when(bad > 0, (el) => el.child(div().text_size(11).text_color(t.blocked).child(`문제 ${bad}`)))
        .child(div().text_size(11).text_color(t.dim).child(`${this.jobs.length}`)))
      .when(!folded, (el) => el
        .when(this.jobs.length === 0, (c) => c.child(div().px(10).text_size(12).text_color(t.dim).child("등록된 예약이 없거나 불러오지 못했습니다")))
        .children(this.jobs.map(row))
        .child(h_flex().px(10).pt(4).child(this.button("schedules-all", "예약 자세히 · 실행 · 로그", () => run("mod.open", { name: "schedules" })))));
  }

  group(g) {
    const t = theme();
    const rows = roleRows(g.fields);
    const grouped = rows.some(r => r.model);
    const folded = this.folded[g.title] ?? g.title !== "역할 배정";
    return v_flex().id(`g-${g.title}`).gap(2)
      .child(h_flex().id(`gh-${g.title}`).gap(6).items_center().px(4).py(4).cursor_pointer()
        .on_click((_e, cx) => {
          this.folded[g.title] = !folded;
          localStorage.setItem("folded", JSON.stringify(this.folded));
          cx.notify();
        })
        .child(svg(`mods/files/${folded ? "chevron-right" : "chevron-down"}.svg`).size(12).text_color(t.dim))
        .child(div().flex_1().text_size(12).font_semibold().text_color(t.muted).child(g.title))
        .child(div().text_size(11).text_color(t.dim).child(`${rows.length}`)))
      .when(!folded, (el) => el
        .when(grouped, c => c.child(this.roleHeading()))
        .children(rows.map(row => row.field ? this.field(row.field) : this.role(row))));
  }

  render() {
    const t = theme();
    return v_flex().id("factory-settings").size_full().min_h(0).p(12).gap(10).bg(t.background).text_size(13)
      .overflow_y_scrollbar()
      .child(div().font_semibold().text_color(t.foreground).child("공장"))
      .child(this.header())
      .child(div().text_size(12).font_semibold().child("설정할 PC · 역할과 모델"))
      .child(h_flex().gap(6).flex_wrap().children(this.targets.map(d => this.button("device-" + d.id, d.label, (_e,cx) => this.selectDevice(d.id,cx), d.id === this.device))))
      .when(Boolean(this.error), (el) => el.child(div().text_size(12).text_color(t.blocked).child(`조회 실패: ${this.error}`)))
      .when(Boolean(this.outdated), (el) => el.child(div().text_size(12).text_color(t.muted)
        .child("세부 설정은 공장 1.5.13부터 이 패널에 표시됩니다. 그 전에는 관제 화면의 역할·모델 메뉴를 쓰세요.")))
      .when(!this.error && !this.outdated && this.groups.length === 0, (el) => el.child(div().text_size(12).text_color(t.dim).child("설정을 불러오는 중…")))
      .when(this.otherSlots.length > 0, (el) => el.child(div().text_size(12).text_color(t.blocked)
        .child(`${this.otherSlots.join(", ")}은(는) 다른 설정 묶음을 씁니다. 그 프로젝트는 관제 화면에서 바꾸세요.`)))
      .when(this.groups.length > 0, (el) => el
        .child(div().text_size(11.5).text_color(t.dim).child("바꾼 값은 다음 작업 배정부터 적용됩니다. 실행 중인 작업은 그대로 둡니다."))
        .children(this.groups.map((g) => this.group(g))))
      .when(this.device === "local", el => el.child(this.schedules()));
  }
}
