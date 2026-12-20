// herdr-statusboard 에이전트 보드: 모든 에이전트를 내 차례 / 작업 중 / 쉬는 중 세 칸에 카드로 보여 준다.
// 카드마다 목표, 마지막 결과나 지금 하는 일, 에이전트가 묻는 질문을 한 번에 보여 주므로
// 에이전트를 하나씩 열어 보지 않아도 된다. 카드를 누르면 그 에이전트로 이동한다.
//
// 카드 내용의 출처(좋은 것부터):
//   브리핑       `herdr-statusboard brief`가 남긴 터미널 라벨 brief.* (hook 또는 scan)
//   에이전트 보고 에이전트가 Herdr에 보낸 상태 메시지 (OSC 7501 msg)
//   화면 추정     에이전트 화면의 마지막 줄 (hc read)

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { agents, terminals, panes, theme, run, hc, exec, home, checking, window } from "herdr";

const SCAN_MS = 30000;
const SCREEN_MS = 8000;
const NARROW_PX = 640;
const ANSI_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;
const CHROME_RE = /^(?:[─━═╌\-_·•\s]{6,}|[>❯›]\s*$|esc to |\? for shortcuts|Context\s|⏵⏵|accept-edits|plan-mode|\d+(?:\.\d+)?k? in\s*\|)/i;
const FOOTER_RE = /(?:for shortcuts|\? shortcuts|esc to |esc cancel|Context \d+% used|Ask Codex|focus sidebar|∞ Persistent|ctrl\+o|^└?\s*Tip:|^Compactions:\s*\d+|^⏱|auto mode on|shift\+tab to cycle)/i;
const LEAD_RE = /^[⏺●○∙⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏✻•⎿✓]\s*/;
const RECAP_RE = /^[※✻*]\s*recap:\s*/i;
const SHELLS_RE = /^\d+\s+shells?\s+still\s+running$/i;
const SOURCE_LABEL = { brief: "브리핑", agent: "에이전트 보고", screen: "화면 추정", none: "" };
const STATUS_LABEL = { blocked: "확인 필요", done: "완료 · 안 봄", working: "작업 중" };

const isChrome = (l) => CHROME_RE.test(l) || FOOTER_RE.test(l);

function alpha(color, hex2) {
  return typeof color === "string" && color.startsWith("#") && color.length === 7 ? color + hex2 : color;
}

function ago(ms) {
  if (!ms || ms < 0) return "";
  const m = Math.floor(ms / 60000);
  if (m < 1) return "방금";
  if (m < 60) return `${m}분`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}시간` : `${Math.floor(h / 24)}일`;
}

// A guess from the screen, for agents that report nothing: { line, req }.
function screenGuess(raw) {
  const all = (raw || "")
    .replace(ANSI_RE, "")
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*│\s?/, "").replace(/\s*│\s*$/, "").trim());
  const lines = all.filter((l) => l && !l.startsWith("[hc]") && !l.startsWith("... (repeated"));
  const strip = (l) => l.replace(LEAD_RE, "").trim();
  let req = "";
  // Claude Code writes its own progress summary: "※ recap: …", wrapped over several lines.
  const recapAt = all.findLastIndex((l) => RECAP_RE.test(l));
  if (recapAt >= 0) {
    const parts = [all[recapAt].replace(RECAP_RE, "")];
    for (const l of all.slice(recapAt + 1)) {
      if (!l || isChrome(l) || LEAD_RE.test(l)) break;
      parts.push(l);
    }
    return { line: parts.join(" ").replace(/\s*✔ Update installed.*$/, "").trim(), req };
  }
  // Codex: "› request", "▸ Worked for 25s", then "• the answer's first line".
  const worked = lines.findLastIndex((l) => /^[▸─]?\s*Worked\b/.test(l));
  if (worked >= 0) {
    for (let i = worked - 1; i >= 0; i--) {
      if (lines[i].startsWith("› ")) {
        req = lines[i].slice(2).trim();
        break;
      }
    }
    const answer = lines.slice(worked + 1).find((l) => l.startsWith("• "));
    if (answer) return { line: strip(answer), req };
  }
  // Step lists (Antigravity, Claude Code): "4/7 steps", then "● the current step".
  const stepAt = lines.findLastIndex((l) => /\d+\/\d+\s*steps?\b/i.test(l));
  if (stepAt >= 0) {
    const ratio = lines[stepAt].match(/(\d+\/\d+)/)[1];
    const current = lines.slice(stepAt + 1).find((l) => /^●\s/.test(l) && !/^●\s+Ran\b/.test(l));
    if (current) return { line: `[${ratio}] ${strip(current)}`, req };
  }
  const rest = lines.filter((l) => l.length >= 4 && !isChrome(l) && !l.startsWith("› "));
  const last = rest.length ? strip(rest[rest.length - 1]) : "";
  // Antigravity's background shell: "[22:40:06] <command> running".
  const shell = last.match(/^\[\d{2}:\d{2}:\d{2}\]\s*(.+?)\s+running$/);
  return { line: shell ? `실행 중: ${shell[1]}` : last, req };
}

// A terminal title worth showing as the goal: not the program, a path, the address or a status line.
function usefulTitle(title, app, address) {
  const s = (title || "").trim();
  if (!s || s === app || s === "agy" || /^[~/]/.test(s) || s.includes(" | ") || address.endsWith(s)) return "";
  return s.replace(/^[^\p{L}\p{N}]+/u, "");
}

// Higher comes first. 3 and up is "내 차례": it waits for the person.
function rank(card) {
  if (card.status === "blocked") return 5;
  if (card.status === "done") return 4;
  if (card.status === "idle" && card.question) return 3;
  if (card.status === "working") return 2;
  return 1;
}

// herdr-statusboard as installed by install.sh / install.ps1; the Herdr app's PATH may lack it.
function statusboardBins() {
  const h = home();
  const windows = /^[A-Za-z]:[\\/]/.test(h);
  return [windows ? `${h}\\.local\\bin\\herdr-statusboard.exe` : `${h}/.local/bin/herdr-statusboard`, "herdr-statusboard"];
}

export default class AgentBoard extends View {
  init(_props, cx) {
    this.screens = {};
    this.width = 1000;
    this.scanError = "";
    if (checking()) return;
    this.scan(cx);
    this.readScreens(cx);
    cx.timer.every(SCAN_MS, (cx) => {
      if (window()?.visible) this.scan(cx);
    });
    cx.timer.every(SCREEN_MS, (cx) => {
      if (window()?.visible) this.readScreens(cx);
    });
  }

  // Fills briefs from transcripts for this computer's Claude Code agents. The scan leaves
  // sessions whose hook already writes their brief as they are.
  scan(cx) {
    const needed = agents().some((a) => a.app === "claude-code" && !a.address.includes("/"));
    if (!needed || this.scanning) return;
    this.scanning = true;
    cx.spawn(async (cx) => {
      let error = "";
      try {
        // Once a binary starts, later scans use it first.
        for (const bin of this.bin ? [this.bin] : statusboardBins()) {
          try {
            const r = await exec(bin, ["brief", "scan"], { timeout: 20000 });
            this.bin = bin;
            error = r.code === 0 ? "" : (r.stderr || r.stdout || `종료 코드 ${r.code}`).trim().split("\n")[0];
            break;
          } catch (e) {
            if (bin === this.bin) this.bin = "";
            error = String(e?.message ?? e);
          }
        }
      } finally {
        this.scanning = false;
      }
      if (error !== this.scanError) {
        this.scanError = error;
        cx.notify();
      }
    });
  }

  readScreens(cx) {
    const targets = this.collect()
      .filter((c) => c.needsScreen)
      .map((c) => c.address)
      .slice(0, 8);
    if (!targets.length || this.reading) return;
    this.reading = true;
    cx.spawn(async (cx) => {
      try {
        await Promise.all(
          targets.map(async (address) => {
            try {
              const r = await hc(["read", "--lines", "25", address]);
              if (r.code === 0) this.screens[address] = screenGuess(r.stdout);
            } catch {
              // The terminal may have ended between the listing and the read.
            }
          }),
        );
      } finally {
        this.reading = false;
      }
      cx.notify();
    });
  }

  collect() {
    const now = Date.now();
    const termMap = new Map(terminals().map((t) => [t.address, t]));
    const cards = agents().map((a) => {
      const term = termMap.get(a.address) || {};
      const labels = term.labels || {};
      // A brief that another kind of agent left in this terminal is not this agent's.
      const L = labels["brief.app"] && labels["brief.app"] !== a.app ? {} : labels;
      const report = term.report || {};
      const guess = this.screens[a.address] || { line: "", req: "" };
      const req = L["brief.req"] || guess.req;
      const where = `${a.space_name || ""} / ${a.tab_name || ""}`;
      const liveMsg = SHELLS_RE.test(report.msg || "") ? "" : report.msg || "";
      const goal = L["brief.goal"] || a.pane_name || usefulTitle(report.title || a.title, a.app, a.address) || req || where;

      let line = "";
      let source = "none";
      const pick = (text, from) => {
        if (!line && text) {
          line = text;
          source = from;
        }
      };
      if (a.status === "blocked") {
        // The agent's own report names the tool and command; the hook's notice is generic.
        pick(liveMsg, "agent");
        pick(L["brief.wait"], "brief");
        pick(guess.line, "screen");
        if (!line) line = "확인 또는 입력을 기다립니다";
      } else if (a.status === "working") {
        pick(liveMsg, "agent");
        pick(guess.line, "screen");
        pick(L["brief.req"] && `지시: ${L["brief.req"]}`, "brief");
      } else {
        pick(L["brief.err"] && `오류: ${L["brief.err"]}`, "brief");
        pick(L["brief.result"], "brief");
        pick(liveMsg, "agent");
        pick(guess.line, "screen");
      }

      const card = {
        address: a.address,
        pane: a.pane,
        status: a.status,
        app: a.program?.name || a.app || "agent",
        goal,
        line,
        sub: a.status === "working" && req && !line.startsWith("지시:") ? `지시: ${req}` : "",
        question: a.status === "working" ? "" : L["brief.q"] || "",
        source,
        where,
        machine: a.address.includes("/") ? a.address.split("/")[0] : "",
        at: Number(L["brief.at"]) || a.since || 0,
        elapsed: a.since ? now - a.since : 0,
        needsScreen: !liveMsg && (a.status === "working" || !(L["brief.result"] || L["brief.wait"] || L["brief.err"])),
      };
      card.rank = rank(card);
      return card;
    });
    const live = new Set(cards.map((c) => c.address));
    for (const address of Object.keys(this.screens)) {
      if (!live.has(address)) delete this.screens[address];
    }
    return cards.sort((x, y) => y.rank - x.rank || y.at - x.at);
  }

  jump(card) {
    if (card.pane && panes().some((p) => p.pane === card.pane)) run("pane.focus", { pane: card.pane });
    else run("agent.focus", { terminal: card.address });
  }

  chip(t, card) {
    const c = { blocked: t.blocked, working: t.working, done: t.done }[card.status] ?? t.dim;
    const label = STATUS_LABEL[card.status] ?? (card.question ? "답 기다림" : "쉬는 중");
    return h_flex()
      .gap(4)
      .items_center()
      .flex_none()
      .px(6)
      .h(19)
      .rounded(5)
      .bg(alpha(c, "22"))
      .when(card.status === "working", (el) =>
        el.child(svg("mods/workspace-chrome/spinner.svg").size(10).flex_none().text_color(c).spin(900)),
      )
      .child(div().text_size(10.5).font_semibold().text_color(card.rank === 3 ? t.accent : c).child(label));
  }

  renderCard(t, card) {
    const mine = card.rank >= 3;
    return v_flex()
      .id(`card-${card.address}`)
      .p(8)
      .gap(4)
      .flex_none()
      .rounded(6)
      .bg(t.background)
      .border(1)
      .border_color(card.status === "blocked" ? t.blocked : t.border)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_click(() => this.jump(card))
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .min_w(0)
          .child(this.chip(t, card))
          .child(div().flex_1())
          .child(div().text_size(10.5).text_color(t.dim).child(ago(card.elapsed))),
      )
      .child(div().text_size(12.5).font_semibold().text_color(t.foreground).child(card.goal))
      .when(Boolean(card.line), (el) =>
        el.child(div().text_size(12).text_color(mine ? t.foreground : t.muted).max_h(64).overflow_hidden().child(card.line)),
      )
      .when(Boolean(card.sub), (el) => el.child(div().truncate().text_size(11).text_color(t.dim).child(card.sub)))
      .when(Boolean(card.question), (el) => el.child(div().text_size(12).text_color(t.accent).child(`질문: ${card.question}`)))
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .min_w(0)
          .when(Boolean(card.machine), (el) =>
            el.child(div().flex_none().px(4).rounded(3).bg(t.hover).text_size(10).text_color(t.dim).child(card.machine)),
          )
          .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(`${card.where} · ${card.app}`))
          .child(
            div()
              .flex_none()
              .text_size(10)
              .text_color(card.source === "brief" ? t.accent : t.dim)
              .child(SOURCE_LABEL[card.source]),
          ),
      );
  }

  renderColumn(t, col, narrow) {
    return v_flex()
      .id(`col-${col.key}`)
      .when(!narrow, (el) => el.flex_1().min_w(0).h_full().overflow_y_scrollbar())
      .gap(6)
      .p(6)
      .rounded(8)
      .bg(t.surface)
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .px(4)
          .flex_none()
          .child(div().w(8).h(8).rounded(4).bg(col.color))
          .child(div().text_size(12).font_semibold().text_color(t.foreground).child(`${col.title} ${col.cards.length}`)),
      )
      .when(col.cards.length === 0 && Boolean(col.empty), (el) =>
        el.child(div().px(4).py(6).text_size(11.5).text_color(t.dim).child(col.empty)),
      )
      .children(col.cards.map((card) => this.renderCard(t, card)));
  }

  render() {
    const t = theme();
    const cards = this.collect();
    const narrow = this.width < NARROW_PX;
    const columns = [
      { key: "mine", title: "내 차례", color: t.blocked, cards: cards.filter((c) => c.rank >= 3), empty: "지금 확인할 에이전트가 없습니다." },
      { key: "working", title: "작업 중", color: t.working, cards: cards.filter((c) => c.rank === 2), empty: "작업 중인 에이전트가 없습니다." },
      { key: "idle", title: "쉬는 중", color: t.dim, cards: cards.filter((c) => c.rank === 1), empty: "" },
    ];
    const briefed = cards.some((c) => c.source === "brief");
    const note = this.scanError
      ? `브리핑 scan 실패: ${this.scanError}`
      : cards.length && !briefed
        ? "결과 줄을 바로 보려면 브리핑 hook을 등록하세요 (README의 '에이전트 보드')."
        : "";

    return v_flex()
      .id("root")
      .size_full()
      .bg(t.canvas)
      .on_size_change((size, cx) => {
        const flips = size.width < NARROW_PX !== this.width < NARROW_PX;
        this.width = size.width;
        if (flips) cx.notify();
      })
      .child(
        h_flex()
          .px(14)
          .h(36)
          .flex_none()
          .gap(8)
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .child(div().flex_none().text_size(13).font_semibold().text_color(t.foreground).child("에이전트 보드"))
          .child(div().flex_none().text_size(11).text_color(t.dim).child(`에이전트 ${cards.length} · 내 차례 ${columns[0].cards.length}`))
          .child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(this.scanError ? t.blocked : t.dim).child(note)),
      )
      .child(
        cards.length === 0
          ? div().p(16).text_size(12).text_color(t.dim).child("에이전트가 없습니다.")
          : (narrow ? v_flex().overflow_y_scrollbar() : h_flex().items_start())
              .id("board")
              .flex_1()
              .min_h(0)
              .gap(8)
              .p(8)
              .children(
                columns
                  .filter((col) => !narrow || col.cards.length || col.key === "mine")
                  .map((col) => this.renderColumn(t, col, narrow)),
              ),
      );
  }
}
