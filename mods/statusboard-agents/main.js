// herdr-statusboard 하단 에이전트 관제 표(3안):
// 실행 중인 모든 에이전트의 목표·실시간 동작을 고밀도 표로 보여 주고,
// 행 클릭으로 해당 스페이스·터미널에 즉시 이동하거나 인라인 제어 서랍에서 출력 확인·전송·중단을 수행한다.

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { agents, terminals, panes, spaces, focused, hc, checking, notify, run, theme, window } from "herdr";

const RANK = { blocked: 4, working: 3, done: 2, idle: 1 };
const STATUS_META = {
  blocked: { label: "확인 필요", glyph: "!" },
  working: { label: "작업 중", glyph: "●" },
  done: { label: "완료", glyph: "●" },
  idle: { label: "대기", glyph: "○" },
};
const GENERIC_TAB_NAMES = new Set(["상황판", "Claude Code", "Antigravity", "Codex", "Kiro", "zsh", "bash", "fish"]);
const ANSI_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;
const DIVIDER_RE = /^[\s─━═\-_·•]{8,}$/;
const SPINNER_LEAD_RE = /^(?:\[ [!.] \] |[✋⏳]\uFE0F?(?=\s)|(?!(?:\p{Emoji}\uFE0F|[#*]\u20E3))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u;

function alpha(color, hex2) {
  if (typeof color === "string" && color.startsWith("#") && color.length === 7) return color + hex2;
  return color;
}

function cleanText(s) {
  return (s ?? "").replace(ANSI_RE, "").replace(SPINNER_LEAD_RE, "").trim();
}

function duration(ms) {
  if (!ms || ms < 0) return "";
  const m = Math.floor(ms / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

function shortSpace(name) {
  const s = (name || "").trim();
  if (!s) return "스페이스";
  const cut = s.split(" · ")[0];
  return cut.length > 26 ? cut.slice(0, 25) + "…" : cut;
}

function isChromeLine(line) {
  const s = line.trim();
  if (!s || DIVIDER_RE.test(s)) return true;
  if (/^\d+(?:\.\d+)?k?\s+in\s*\|/i.test(s)) return true;
  if (/^(?:esc to cancel|\? for shortcuts|Context\s+[█░]|✓ Skills|⏵⏵|✔ Update installed)/i.test(s)) return true;
  if (/^\[(?:Opus|Sonnet|Haiku|Claude|Gemini|Codex)/i.test(s) && s.includes("│")) return true;
  if (/^(?:accept-edits|plan-mode)\s*·/i.test(s)) return true;
  if (s === ">" || s === "❯") return true;
  return false;
}

function extractModel(rawLines, fallback) {
  for (let i = rawLines.length - 1; i >= Math.max(0, rawLines.length - 12); i--) {
    const line = rawLines[i];
    const claudeMatch = line.match(/\[((?:Opus|Sonnet|Haiku)[^\]]*?)\]/i);
    if (claudeMatch) return claudeMatch[1].replace(/[◕◑◔●○]/g, "").trim();
    const agyMatch = line.match(/(Gemini\s+\d+\s+\w+|GPT-[\d.]+\s+\w+)/i);
    if (agyMatch) return agyMatch[1].trim();
  }
  return fallback;
}

function parseScreen(raw, term, agent, tab, subTasks) {
  const rawLines = (raw || "").replace(ANSI_RE, "").split(/\r?\n/).map((l) => l.trimEnd());
  const nonEmpty = rawLines.map((l) => l.trim()).filter(Boolean);
  const cleanTail = nonEmpty.filter((l) => !isChromeLine(l)).slice(-8);

  let stepRatio = "";
  let stepItem = "";
  let inStepsBlock = false;
  let runningCmd = "";
  let lastPrompt = "";
  let lastSpeech = "";

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i].trim();
    if (!line || DIVIDER_RE.test(line)) {
      inStepsBlock = false;
      continue;
    }

    const stepHead = line.match(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⡿⢿⣻⣽⣾⣷]\s*(\d+\/\d+)\s*steps?\s*·\s*(.+)/i);
    if (stepHead) {
      stepRatio = stepHead[1];
      inStepsBlock = true;
      continue;
    }

    const bgRun = line.match(/^●\s*\[\d{2}:\d{2}:\d{2}\]\s*(.+?)\s+running\s*$/);
    if (bgRun) {
      runningCmd = bgRun[1].trim();
      inStepsBlock = false;
      continue;
    }

    const toolCall = line.match(/^●\s+([A-Za-z0-9_]+\(.+)$/);
    if (toolCall) {
      runningCmd = toolCall[1].replace(/\s*\(ctrl\+o to expand\)\s*$/i, "").trim();
      continue;
    }

    if (inStepsBlock) {
      const checkItem = line.match(/^(?:⎿\s*)?●\s+(.+)$/);
      if (checkItem && !checkItem[1].startsWith("[")) {
        stepItem = checkItem[1].trim();
        continue;
      }
      if (/^(?:⎿\s*)?[✓○]\s+/.test(line)) continue;
      inStepsBlock = false;
    }

    const spinLine = line.match(/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⡿⢿⣻⣽⣾⣷✻]\s+(.+)$/);
    if (spinLine) {
      const txt = spinLine[1].trim();
      if (!runningCmd || !txt.startsWith("Worked for")) runningCmd = txt;
      continue;
    }

    const promptMatch = line.match(/^[>❯]\s+(.+)$/);
    if (promptMatch && promptMatch[1].trim().length > 2) {
      lastPrompt = promptMatch[1].trim();
      continue;
    }

    if (line.startsWith("⏺ ")) {
      lastSpeech = line.slice(2).trim();
    } else if (!isChromeLine(line) && !line.startsWith("✓ ") && !line.startsWith("○ ") && !line.startsWith("⎿") && !line.startsWith("Ran ") && line.length >= 6) {
      lastSpeech = line;
    }
  }

  const rawTitle = term?.title || agent.title || "";
  const cleanedTitle = cleanText(rawTitle);
  const isPathTitle = /^[~/]|^[A-Za-z]:\\/.test(rawTitle.replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const progName = agent.program?.name || agent.app || "";
  const usefulTitle =
    cleanedTitle &&
    !isPathTitle &&
    cleanedTitle !== agent.address &&
    cleanedTitle !== progName &&
    !cleanedTitle.includes("@")
      ? cleanedTitle
      : "";
  const usefulTab =
    tab?.named && !/^\d+$/.test(tab.name) && !GENERIC_TAB_NAMES.has(tab.name) ? tab.name : "";

  const goal = usefulTitle || stepItem || usefulTab || lastPrompt || agent.space_name || agent.address;
  const reportMsg = term?.report?.msg || "";
  const firstSub = subTasks[0]?.title || "";

  let doing = "";
  if (agent.status === "blocked") {
    doing = reportMsg || lastSpeech || "사용자 확인 또는 입력을 기다리고 있습니다";
  } else if (agent.status === "working") {
    if (stepRatio && stepItem) {
      doing = `[${stepRatio}] ${stepItem}${runningCmd ? ` · ${runningCmd}` : ""}`;
    } else if (reportMsg && !/^\d+\s+shells?\s+still\s+running$/i.test(reportMsg)) {
      doing = reportMsg;
    } else if (firstSub) {
      doing = reportMsg ? `${reportMsg} · ${firstSub}` : firstSub;
    } else if (runningCmd) {
      doing = runningCmd;
    } else if (lastSpeech) {
      doing = lastSpeech;
    } else {
      doing = "응답 생성 및 도구 실행 중…";
    }
  } else if (agent.status === "done") {
    doing = lastSpeech || "방금 작업을 완료했습니다 (클릭해 확인)";
  } else {
    doing = lastSpeech || "다음 지시 대기 중";
  }

  const appLabel = extractModel(nonEmpty, agent.program?.name || agent.app || "Agent");
  return { goal, doing, cleanTail, appLabel };
}

function appIcon(program, size, color) {
  if (!program?.icon) return null;
  return program.tint
    ? svg(program.icon).size(size).flex_none().text_color(color)
    : image(program.icon).w(size).h(size).flex_none();
}

function readFlag(key) {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

function writeFlag(key, value) {
  try {
    localStorage.setItem(key, value ? "1" : "0");
  } catch {
    // Ignore storage failures in ephemeral contexts.
  }
}

export default class StatusboardAgents extends View {
  init(_props, cx) {
    this.groupBySpace = readFlag("groupBySpace");
    this.onlyActive = readFlag("onlyActive");
    this.openAddr = null;
    this.confirmStopAddr = null;
    this.sending = false;
    this.polling = false;
    this.screens = {};
    this.changedAt = {};
    this.drafts = {};
    this.width = 1200;

    this.replyInput = InputState.new({
      placeholder: "이 에이전트에 바로 지시·답장 보내기 (Enter)…",
    });
    this.replyInput.on("change", (_e, cx) => {
      if (this.openAddr) this.drafts[this.openAddr] = this.replyInput.value();
      cx.notify();
    });
    this.replyInput.on("submit", (_e, cx) => this.sendReply(cx));

    if (checking()) return;
    this.pollScreens(cx);
    cx.timer.every(4000, (cx) => {
      if (window()?.visible) this.pollScreens(cx);
    });
  }

  async readOne(addr) {
    try {
      const res = await hc(["read", "--lines", "25", addr]);
      if (res.code === 0 && typeof res.stdout === "string") {
        this.screens[addr] = res.stdout;
      }
    } catch {
      // Terminal may have exited between listing and read.
    }
  }

  pollOne(addr, cx) {
    cx.spawn(async (cx) => {
      await this.readOne(addr);
      cx.notify();
    });
  }

  pollScreens(cx) {
    if (this.polling) return;
    const liveAgents = agents();
    const seen = new Set();
    const targets = [];
    for (const a of liveAgents) {
      if (a.status === "blocked" || a.status === "working" || a.status === "done" || a.address === this.openAddr) {
        targets.push(a.address);
      }
      seen.add(a.address);
    }
    for (const k of Object.keys(this.screens)) {
      if (!seen.has(k)) delete this.screens[k];
    }
    for (const k of Object.keys(this.changedAt)) {
      if (!seen.has(k)) delete this.changedAt[k];
    }
    for (const k of Object.keys(this.drafts)) {
      if (!seen.has(k)) delete this.drafts[k];
    }
    const batch = targets.slice(0, 10);
    if (!batch.length) return;
    this.polling = true;
    cx.spawn(async (cx) => {
      try {
        for (const addr of batch) {
          await this.readOne(addr);
        }
      } finally {
        this.polling = false;
      }
      cx.notify();
    });
  }

  collectAgents() {
    const now = Date.now();
    const allTerms = terminals();
    const termMap = new Map(allTerms.map((t) => [t.address, t]));
    const tabMap = new Map(spaces().flatMap((s) => s.tabs).map((tb) => [tb.id, tb]));
    const focusAddr = focused()?.terminal || null;

    return agents().map((a) => {
      const term = termMap.get(a.address);
      const tab = tabMap.get(a.tab);
      const stKey = a.status === "done" ? "idle" : a.status;
      if (this.changedAt[a.address]?.s !== stKey) {
        this.changedAt[a.address] = { s: stKey, at: term?.status_ms || now };
      }

      const kids = allTerms
        .filter((k) => k.parent === a.address && k.state === "live")
        .map((k) => ({
          title: k.name || k.template || k.program?.name || k.address,
          state: k.status || "working",
          address: k.address,
        }));
      const records = Object.values(term?.records || {}).map((r) => ({
        title: r?.title || r?.app || "백그라운드 작업",
        state: r?.state || "working",
        address: null,
      }));
      const subTasks = [...kids, ...records];
      const parsed = parseScreen(this.screens[a.address] || "", term, a, tab, subTasks);
      const since = term?.status_ms || this.changedAt[a.address]?.at || now;
      const machine = a.address.includes("/") ? a.address.split("/")[0] : null;

      return {
        address: a.address,
        pane: a.pane,
        space_name: a.space_name || "스페이스",
        tab_name: tab?.name || a.tab_name || "",
        machine,
        status: a.status,
        appLabel: parsed.appLabel,
        program: a.program,
        goal: parsed.goal,
        doing: parsed.doing,
        subTasks,
        elapsedMs: Math.max(0, now - since),
        focused: a.focused || focusAddr === a.address,
        cleanTail: parsed.cleanTail,
      };
    });
  }

  jumpTo(a) {
    const hasPane = a.pane && panes().some((p) => p.pane === a.pane);
    if (hasPane) run("pane.focus", { pane: a.pane });
    else run("agent.focus", { terminal: a.address });
  }

  peekAgent(addr) {
    run("terminal.peek", { terminal: addr });
  }

  sendReply(cx) {
    const addr = this.openAddr;
    const text = this.replyInput.value().trim();
    if (!addr || !text || this.sending) return;
    this.sending = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const res = await hc(["send", "--", addr, text]);
        if (res.code === 0) {
          delete this.drafts[addr];
          if (this.openAddr === addr) this.replyInput.set_value("");
          notify({ title: "전송 완료", body: `${addr}로 메시지를 보냈습니다.` });
          await cx.sleep(600);
          await this.readOne(addr);
        } else {
          const detail = (res.stderr || res.stdout || `종료 코드 ${res.code}`).trim();
          notify({ title: "전송 실패", body: detail, level: "error" });
        }
      } catch (e) {
        notify({ title: "전송 실패", body: String(e?.message ?? e), level: "error" });
      } finally {
        this.sending = false;
        cx.notify();
      }
    });
  }

  requestStop(addr, cx) {
    this.confirmStopAddr = addr;
    cx.notify();
    cx.spawn(async (cx) => {
      await cx.sleep(4000);
      if (this.confirmStopAddr === addr) {
        this.confirmStopAddr = null;
        cx.notify();
      }
    });
  }

  confirmStop(addr, cx) {
    this.confirmStopAddr = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const res = await hc(["interrupt", addr]);
        if (res.code === 0) {
          notify({ title: "중단 신호 전송", body: `${addr}에 중단 키를 보냈습니다.` });
          await cx.sleep(500);
          await this.readOne(addr);
        } else {
          const detail = (res.stderr || res.stdout || `종료 코드 ${res.code}`).trim();
          notify({ title: "중단 실패", body: detail, level: "error" });
        }
      } catch (e) {
        notify({ title: "중단 실패", body: String(e?.message ?? e), level: "error" });
      }
      cx.notify();
    });
  }

  statusColor(t, status) {
    if (status === "blocked") return t.blocked;
    if (status === "working") return t.working;
    if (status === "done") return t.done;
    return t.dim;
  }

  statusBadge(t, status) {
    const color = this.statusColor(t, status);
    const meta = STATUS_META[status] || STATUS_META.idle;
    if (status === "working") {
      return h_flex()
        .gap(4)
        .items_center()
        .flex_none()
        .px(6)
        .h(19)
        .rounded(5)
        .bg(alpha(color, "20"))
        .child(svg("mods/workspace-chrome/spinner.svg").size(11).flex_none().text_color(color).spin(900))
        .child(div().text_size(10.5).font_semibold().text_color(color).child(meta.label));
    }
    return h_flex()
      .gap(4)
      .items_center()
      .flex_none()
      .px(6)
      .h(19)
      .rounded(5)
      .bg(alpha(color, status === "blocked" ? "26" : "1c"))
      .child(div().text_size(10.5).font_semibold().text_color(color).child(meta.label));
  }

  btn(t, id, label, onClick, style = "secondary") {
    const primary = style === "primary";
    const active = style === "active";
    const danger = style === "danger";
    const dangerSolid = style === "danger-solid";
    return div()
      .id(id)
      .px(8)
      .h(23)
      .flex()
      .items_center()
      .justify_center()
      .flex_none()
      .rounded(5)
      .text_size(11)
      .font_medium()
      .cursor_pointer()
      .text_color(primary || dangerSolid ? t.solid_foreground : active ? t.accent : danger ? t.blocked : t.foreground)
      .when(primary, (el) => el.bg(t.solid))
      .when(dangerSolid, (el) => el.bg(t.blocked))
      .when(active, (el) => el.bg(t.selected))
      .when(style === "secondary", (el) => el.bg(t.raised).border(1).border_color(t.border))
      .when(danger, (el) => el.bg(alpha(t.blocked, "1c")))
      .hover((s) => (primary || dangerSolid ? s.opacity(0.88) : s.bg(t.hover)))
      .on_click((e, cx) => {
        cx.stop_propagation();
        onClick(e, cx);
      })
      .child(label);
  }

  renderDrawer(t, a) {
    const confirming = this.confirmStopAddr === a.address;
    const canStop = a.status === "working" || a.status === "blocked";
    const tail = a.cleanTail.slice(-6);

    return v_flex()
      .id(`c-drawer-${a.address}`)
      .px(14)
      .py(8)
      .gap(6)
      .bg(t.background)
      .border_b(1)
      .border_color(t.border)
      .on_click((_e, cx) => cx.stop_propagation())
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .child(div().text_size(11).font_semibold().text_color(t.dim).child(`최근 출력 (${a.address})`))
          .when(a.subTasks.length > 0, (el) =>
            el.child(
              h_flex()
                .gap(4)
                .items_center()
                .flex_wrap()
                .children(
                  a.subTasks.slice(0, 3).map((sub, i) =>
                    div()
                      .id(`sub-pill-${a.address}-${i}`)
                      .px(6)
                      .h(19)
                      .flex()
                      .items_center()
                      .rounded(4)
                      .bg(t.raised)
                      .text_size(10.5)
                      .text_color(t.muted)
                      .when(Boolean(sub.address), (p) =>
                        p.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => {
                          cx.stop_propagation();
                          this.peekAgent(sub.address);
                        }),
                      )
                      .child(sub.address ? `하위: ${sub.title} ↗` : `백그라운드: ${sub.title}`),
                  ),
                ),
            ),
          )
          .child(div().flex_1())
          .child(this.btn(t, `d-refresh-${a.address}`, "새로고침", (_e, cx) => this.pollOne(a.address, cx), "secondary"))
          .when(canStop && !confirming, (el) =>
            el.child(this.btn(t, `d-stop-${a.address}`, "중단", (_e, cx) => this.requestStop(a.address, cx), "danger")),
          )
          .when(canStop && confirming, (el) =>
            el
              .child(this.btn(t, `d-stop-ok-${a.address}`, "중단 확인", (_e, cx) => this.confirmStop(a.address, cx), "danger-solid"))
              .child(
                this.btn(
                  t,
                  `d-stop-no-${a.address}`,
                  "취소",
                  (_e, cx) => {
                    this.confirmStopAddr = null;
                    cx.notify();
                  },
                  "secondary",
                ),
              ),
          ),
      )
      .child(
        v_flex()
          .px(10)
          .py(6)
          .gap(2)
          .rounded(6)
          .bg(t.surface)
          .border(1)
          .border_color(t.border)
          .children(
            (tail.length ? tail : ["(최근 출력을 불러오는 중입니다…)"]).map((line, i) =>
              div()
                .id(`d-ln-${a.address}-${i}`)
                .text_size(11.5)
                .text_color(i === tail.length - 1 ? t.foreground : t.muted)
                .child(line),
            ),
          ),
      )
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .child(
            Input.new(this.replyInput)
              .flex_1()
              .min_w(0)
              .h(26)
              .px(8)
              .rounded(5)
              .border(1)
              .border_color(t.input)
              .bg(t.surface)
              .text_size(12)
              .text_color(t.foreground),
          )
          .child(
            this.btn(
              t,
              `d-send-${a.address}`,
              this.sending ? "전송 중…" : "전송",
              (_e, cx) => this.sendReply(cx),
              "primary",
            ),
          ),
      );
  }

  render() {
    const t = theme();
    const all = this.collectAgents();
    const counts = { blocked: 0, working: 0, done: 0, idle: 0 };
    for (const a of all) counts[a.status] = (counts[a.status] || 0) + 1;

    let list = this.onlyActive ? all.filter((a) => a.status !== "idle") : all;
    list = [...list].sort((x, y) => {
      if (this.groupBySpace) {
        return x.space_name.localeCompare(y.space_name) || (RANK[y.status] ?? 0) - (RANK[x.status] ?? 0) || x.elapsedMs - y.elapsedMs;
      }
      return (RANK[y.status] ?? 0) - (RANK[x.status] ?? 0) || x.elapsedMs - y.elapsedMs;
    });

    if (this.openAddr && !list.some((a) => a.address === this.openAddr)) {
      this.openAddr = null;
      this.replyInput.set_value("");
    }

    const compact = this.width < 880;
    const spaceColW = compact ? 148 : 196;

    const rows = list.flatMap((a) => {
      const open = this.openAddr === a.address;
      const color = this.statusColor(t, a.status);
      const pic = appIcon(a.program, 13, t.foreground);
      const whereLabel = `${shortSpace(a.space_name)} · ${a.tab_name}${a.focused ? " (현재)" : ""}`;

      const mainRow = h_flex()
        .id(`c-row-${a.address}`)
        .h(32)
        .px(10)
        .gap(10)
        .flex_none()
        .items_center()
        .border_b(1)
        .border_color(t.border)
        .cursor_pointer()
        .when(a.status === "blocked", (el) => el.bg(alpha(color, "12")))
        .when(open && a.status !== "blocked", (el) => el.bg(t.raised))
        .hover((s) => s.bg(t.hover))
        .on_click(() => this.jumpTo(a))
        .child(div().w(68).flex_none().child(this.statusBadge(t, a.status)))
        .child(
          h_flex()
            .w(spaceColW)
            .flex_none()
            .gap(5)
            .items_center()
            .min_w(0)
            .when(Boolean(a.machine), (el) =>
              el.child(div().px(4).rounded(4).bg(t.hover).text_size(10).text_color(t.dim).child(a.machine)),
            )
            .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(a.status === "idle" ? t.muted : t.foreground).child(whereLabel)),
        )
        .when(!compact, (el) =>
          el.child(
            h_flex()
              .w(108)
              .flex_none()
              .gap(5)
              .items_center()
              .min_w(0)
              .when(Boolean(pic), (x) => x.child(pic))
              .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.muted).child(a.appLabel)),
          ),
        )
        .child(
          h_flex()
            .flex_1()
            .min_w(0)
            .gap(6)
            .items_center()
            .child(div().max_w(compact ? 180 : 250).truncate().text_size(12).font_semibold().text_color(t.foreground).child(a.goal))
            .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(a.status === "blocked" ? color : t.muted).child(`— ${a.doing}`))
            .when(a.subTasks.length > 0, (x) =>
              x.child(div().flex_none().px(5).h(17).flex().items_center().rounded(4).bg(t.raised).text_size(10).text_color(t.dim).child(`+${a.subTasks.length}`)),
            ),
        )
        .child(div().w(44).flex_none().text_right().text_size(11).text_color(t.dim).child(duration(a.elapsedMs)))
        .child(
          h_flex()
            .w(156)
            .flex_none()
            .gap(4)
            .justify_end()
            .child(this.btn(t, `c-go-${a.address}`, "이동 ↗", () => this.jumpTo(a), "secondary"))
            .child(this.btn(t, `c-peek-${a.address}`, "엿보기", () => this.peekAgent(a.address), "secondary"))
            .child(
              this.btn(
                t,
                `c-ctrl-${a.address}`,
                open ? "접기 ▴" : "제어 ▾",
                (_e, cx) => {
                  if (this.openAddr) this.drafts[this.openAddr] = this.replyInput.value();
                  this.openAddr = open ? null : a.address;
                  this.confirmStopAddr = null;
                  this.replyInput.set_value(this.openAddr ? (this.drafts[this.openAddr] ?? "") : "");
                  if (!open) this.pollOne(a.address, cx);
                  cx.notify();
                },
                open ? "active" : "secondary",
              ),
            ),
        );

      return open ? [mainRow, this.renderDrawer(t, a)] : [mainRow];
    });

    return v_flex()
      .id("statusboard-agents-root")
      .size_full()
      .min_h(0)
      .bg(t.surface)
      .on_size_change((sz, cx) => {
        const w = Math.round(sz.width);
        if (Math.abs(w - this.width) >= 24) {
          this.width = w;
          cx.notify();
        }
      })
      .child(
        h_flex()
          .h(32)
          .px(10)
          .gap(10)
          .flex_none()
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .child(div().text_size(12.5).font_semibold().text_color(t.foreground).child("에이전트 관제"))
          .when(counts.blocked > 0, (el) =>
            el.child(div().text_size(11.5).font_semibold().text_color(t.blocked).child(`확인 필요 ${counts.blocked}`)),
          )
          .child(div().text_size(11.5).text_color(t.working).child(`작업 중 ${counts.working}`))
          .when(counts.done > 0, (el) =>
            el.child(div().text_size(11.5).text_color(t.done).child(`완료 ${counts.done}`)),
          )
          .child(div().text_size(11.5).text_color(t.dim).child(`대기 ${counts.idle}`))
          .child(div().flex_1())
          .child(
            this.btn(
              t,
              "tb-sort",
              this.groupBySpace ? "스페이스순" : "우선순위순",
              (_e, cx) => {
                this.groupBySpace = !this.groupBySpace;
                writeFlag("groupBySpace", this.groupBySpace);
                cx.notify();
              },
              "secondary",
            ),
          )
          .child(
            this.btn(
              t,
              "tb-filter",
              this.onlyActive ? "활성만" : "전체 표시",
              (_e, cx) => {
                this.onlyActive = !this.onlyActive;
                writeFlag("onlyActive", this.onlyActive);
                cx.notify();
              },
              this.onlyActive ? "active" : "secondary",
            ),
          )
          .child(this.btn(t, "tb-refresh", "↻", (_e, cx) => this.pollScreens(cx), "secondary")),
      )
      .child(
        h_flex()
          .h(24)
          .px(10)
          .gap(10)
          .flex_none()
          .items_center()
          .bg(t.chrome)
          .border_b(1)
          .border_color(t.border)
          .text_size(11)
          .text_color(t.dim)
          .child(div().w(68).flex_none().child("상태"))
          .child(div().w(spaceColW).flex_none().child("스페이스 · 탭"))
          .when(!compact, (el) => el.child(div().w(108).flex_none().child("도구·모델")))
          .child(div().flex_1().child("작업 목표 — 현재 실행 동작"))
          .child(div().w(44).flex_none().text_right().child("경과"))
          .child(div().w(156).flex_none().text_right().child("이동·제어")),
      )
      .child(
        v_flex()
          .id("c-table-scroll")
          .flex_1()
          .min_h(0)
          .overflow_y_scrollbar()
          .when(all.length === 0, (el) =>
            el.child(
              div()
                .p(14)
                .text_size(12)
                .text_color(t.dim)
                .child("실행 중인 에이전트가 없습니다. 다른 스페이스에서 Claude Code·Antigravity·Codex 등을 시작하면 여기에 실시간으로 표시됩니다."),
            ),
          )
          .when(all.length > 0 && list.length === 0, (el) =>
            el.child(
              h_flex()
                .p(14)
                .gap(10)
                .items_center()
                .child(div().text_size(12).text_color(t.dim).child("현재 작업 중이거나 확인이 필요한 에이전트가 없습니다."))
                .child(
                  this.btn(
                    t,
                    "empty-show-all",
                    "대기 중인 에이전트 보기",
                    (_e, cx) => {
                      this.onlyActive = false;
                      writeFlag("onlyActive", false);
                      cx.notify();
                    },
                    "secondary",
                  ),
                ),
            ),
          )
          .when(list.length > 0, (el) => el.children(rows)),
      );
  }
}
