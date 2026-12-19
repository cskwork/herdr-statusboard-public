// 결정 패널: 공장 보드(herdr-board-slice)가 지금 사람에게 묻는 결정을 Herdr 안에서 보여 주고 답을 보낸다.
// 목록, 권장 답, 허용 동작과 검사는 보드 서버가 맡는다(GET/POST /api/decisions, src/decisions.mjs).
// 이 패널은 서버가 준 답과 동작만 보낸다. 답을 고르기만 해서는 보내지 않는다. 보내기 버튼이 보낼 답을 그대로 보여 준다.
// 서버는 패널이 읽은 뒤에 바뀐 질문에 대한 답을 거절한다(revision).
import { View, div } from "gpui-kit";
import { h_flex, v_flex, InputState, Input } from "gpui-base";
import { checking, exec, focused, notify, panes, props, run, spaces, terminals, theme, window } from "herdr";

const BOARD = "http://127.0.0.1:4311";
// The board viewer inside Herdr (the 공장 panel's 보드 button starts the same one).
const VIEWER = "projects/herdr-board-slice/bin/workflow-side.cjs";
const POLL = 5000;
const KIND = { needs_input: "응답 필요", awaiting_approval: "승인 필요", recheck: "재확인" };
const ACTION = { approve: "승인 (이번만)", reject: "거절", complete: "완료 처리", retry: "다시 실행" };
const SOURCE = { worker: "작업자 권장", gate: "권장 조치", rule: "보낼 수 있는 답" };
const HOLD = /^(보류|hold)$/i;

function ago(iso) {
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (!Number.isFinite(s)) return "";
  if (s < 60) return "방금";
  if (s < 3600) return `${Math.floor(s / 60)}분 전`;
  if (s < 86400) return `${Math.floor(s / 3600)}시간 전`;
  return `${Math.floor(s / 86400)}일 전`;
}

// A task title can be the whole task text. "보드에서 보기" shows all of it.
function short(text, limit = 90) {
  return text.length > limit ? text.slice(0, limit - 1).trimEnd() + "…" : text;
}

function button(id, label, action, style = "secondary") {
  const t = theme(), primary = style === "primary";
  return h_flex().id(id).h(30).px(12).flex_none().items_center().justify_center().rounded(6)
    .text_size(12).text_color(primary ? t.solid_foreground : style === "quiet" ? t.muted : t.foreground)
    .when(primary, el => el.bg(t.solid))
    .when(style === "secondary", el => el.bg(t.raised).border(1).border_color(t.border))
    .when(Boolean(action), el => el.cursor_pointer().hover(s => primary ? s.opacity(0.88) : s.bg(t.hover))
      .on_click((_e, cx) => action(cx)))
    .when(!action, el => el.opacity(0.5))
    .child(label);
}

function tag(text, color) {
  const t = theme();
  return div().flex_none().px(6).h(18).flex().items_center().rounded(4).bg(t.raised).text_color(color).child(text);
}

export default class FactoryDecisions extends View {
  init(_props, cx) {
    // props.base is for tests against another local board, e.g. { "base": "http://127.0.0.1:4391" }.
    const base = props()?.base;
    this.base = typeof base === "string" && /^http:\/\/127\.0\.0\.1:\d{2,5}$/.test(base) ? base : BOARD;
    this.cards = [];
    this.peers = [];
    this.error = "";
    this.loaded = false;
    this.loading = false;
    this.again = null; // a refresh asked for while one runs: false, or true for fresh paired data
    this.picked = {}; // card key -> { question, answer } the person chose for that question
    this.writing = null; // card key whose reply box is open
    this.busy = {}; // card key -> true while its POST runs
    this.sent = {}; // card key -> { text, question }: question is the card's hold key (older boards: its headline)
    this.failed = {}; // card key -> message
    this.ids = {}; // card key -> { body, id }: a retry of the same send reuses its client id
    this.opened = {}; // card key -> what 보드에서 보기 or Jira 열기 did
    this.launched = 0; // when this panel last started a viewer (ms)
    this.input = InputState.new({ placeholder: "직접 답변을 쓰고 Enter" });
    this.input.on("change", (_e, cx) => cx.notify());
    this.input.on("submit", (_e, cx) => {
      const card = this.cards.find(c => c.key === this.writing);
      if (card) this.sendText(card, this.input.value(), cx);
    });
    if (checking()) return;
    this.refresh(cx);
    cx.timer.every(POLL, cx => { if (window()?.visible) this.refresh(cx); });
  }

  refresh(cx, fresh = false) {
    if (this.loading) {
      this.again = Boolean(this.again) || fresh;
      return;
    }
    this.loading = true;
    cx.spawn(async cx => {
      try {
        let r;
        try {
          r = await fetch(this.base + "/api/decisions" + (fresh ? "?fresh=1" : ""));
        } catch {
          throw new Error("보드 서버가 꺼져 있습니다. 공장 패널에서 보드를 켜세요.");
        }
        const data = await r.json().catch(() => null);
        if (r.status === 404) throw new Error("보드 서버가 이전 버전입니다. 보드 서버를 다시 시작하세요.");
        if (!r.ok || !Array.isArray(data?.cards)) throw new Error(data?.error || `보드 서버 오류 (HTTP ${r.status})`);
        this.cards = data.cards;
        this.peers = Array.isArray(data.peers) ? data.peers : [];
        this.peerError = typeof data.peerError === "string" ? data.peerError : "";
        this.error = "";
        const keys = new Set(this.cards.map(c => c.key));
        // "Sent" stays until the agent takes the reply: the card leaves or asks something new.
        for (const key of Object.keys(this.sent)) {
          const card = this.cards.find(c => c.key === key);
          if (!card || (card.hold ?? card.headline) !== this.sent[key].question) delete this.sent[key];
        }
        for (const key of Object.keys(this.picked)) if (!keys.has(key)) delete this.picked[key];
        if (this.writing && !keys.has(this.writing)) this.writing = null;
      } catch (e) {
        this.error = String(e.message ?? e);
      } finally {
        this.loading = false;
        this.loaded = true;
        this.name();
        cx.notify();
        if (this.again !== null) {
          const fresh = this.again;
          this.again = null;
          this.refresh(cx, fresh);
        }
      }
    });
  }

  // A mod pane shows its folder name in its header. Name the unnamed decision panes "결정".
  name() {
    for (const p of panes()) if (p.mod === "factory-decisions" && !p.name) run("pane.rename", { pane: p.pane, name: "결정" });
  }

  // The choice the send button sends: the person's pick, else the recommended one.
  chosen(card) {
    // A pick belongs to one question: a re-asked question starts from its own recommended reply.
    const p = this.picked[card.key];
    const picked = p?.question === (card.hold ?? card.headline) ? p.answer : undefined;
    return card.choices.find(c => c.answer === picked) || card.choices.find(c => c.recommended) || null;
  }

  post(card, body, label, cx) {
    const key = card.key;
    if (this.busy[key]) return;
    // A retry of the same body for the same revision reuses its id, so the board saves it once.
    const same = JSON.stringify(body) + "\n" + card.revision;
    const prior = this.ids[key];
    const clientId = prior?.body === same ? prior.id : `herdr-${key}-${Date.now().toString(36)}`;
    this.ids[key] = { body: same, id: clientId };
    this.busy[key] = true;
    this.failed[key] = "";
    cx.notify();
    cx.spawn(async cx => {
      try {
        let r;
        try {
          r = await fetch(`${this.base}/api/decisions/${key}`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-hbs-client": "herdr-decisions" },
            body: JSON.stringify({ ...body, revision: card.revision, clientId }),
          });
        } catch {
          throw new Error("보드 서버에 닿지 못했습니다. 전달 여부를 보드에서 확인하세요.");
        }
        const data = await r.json().catch(() => ({}));
        if (!r.ok) {
          if (data.code === "stale") delete this.ids[key];
          throw new Error(data.error || `보내지 못했습니다 (HTTP ${r.status})`);
        }
        delete this.ids[key];
        this.sent[key] = { text: label, question: card.hold ?? card.headline };
        if (this.writing === key) {
          this.writing = null;
          this.input.set_value("");
          this.input.blur();
        }
      } catch (e) {
        this.failed[key] = String(e.message ?? e);
      } finally {
        this.busy[key] = false;
        cx.notify();
        this.refresh(cx, !key.startsWith("local:"));
      }
    });
  }

  sendText(card, text, cx) {
    const value = String(text || "").trim();
    if (!value) return;
    if (card.reply === "hold" && !HOLD.test(value)) {
      this.failed[card.key] = "이전 요청에는 보류만 보낼 수 있습니다.";
      cx.notify();
      return;
    }
    this.post(card, { text: value }, value, cx);
  }

  toggleWrite(card, cx) {
    if (this.writing === card.key) {
      this.writing = null;
      this.input.blur();
    } else {
      this.writing = card.key;
      this.input.set_value("");
      this.input.focus();
    }
    cx.notify();
  }

  // Shows the task in the Herdr board viewer: the one in this tab (for a tab on another machine, any
  // viewer on this Mac) moves to it, else a new viewer opens on it. The request names the viewer's
  // terminal, so other viewers stay where they are. Node runs in a Herdr terminal, which has the
  // person's PATH; this app's own exec does not.
  openBoard(card, cx) {
    const id = card.key.startsWith("local:") ? card.task : card.key;
    // c: the context of the call that reports; a spawned task passes its own (a click's cx ends at its first await).
    const done = (text, c = cx) => { this.opened[card.key] = text; c.notify(); };
    const here = focused();
    const own = panes().filter(p => p.mod === "factory-decisions");
    const me = own.find(p => p.tab === here?.tab) ?? own[0];
    if (!me) return done("이 패널의 위치를 찾지 못했습니다.");
    const all = spaces();
    const spaceOf = (tab) => all.find(s => s.tabs.some(t => t.id === tab));
    const remote = Boolean(spaceOf(me.tab)?.machine);
    const live = new Map(terminals().filter(t => t.state === "live").map(t => [t.address, t]));
    const viewers = panes().filter(p => {
      const t = live.get(p.terminal);
      return t && /^[A-Za-z0-9_-]{1,40}$/.test(p.terminal) && !spaceOf(p.tab)?.machine && (t.argv?.some(a => a === VIEWER || a.endsWith("/" + VIEWER)) || (!t.argv?.length && p.title === "Herdr Workflow"));
    });
    const viewer = viewers.find(p => p.tab === me.tab) ?? (remote ? viewers[0] : null);
    if (viewer) {
      if (viewer.tab !== here?.tab) run("tab.select", { id: viewer.tab });
      run("pane.focus", { pane: viewer.pane });
      done("보드 뷰어에서 이 작업을 엽니다.");
      // Exit 3: the viewer has no ready mark. A viewer this panel started moments ago may still be
      // starting, so that case tries once more; otherwise it is an older viewer that cannot follow.
      const request = `${id} ${Date.now()}`;
      const send = () => exec("/bin/sh", ["-c", 'd="$HOME/.local/state/herdr-board"; test -f "$d/side-ready-$2" || exit 3; printf "%s\\n" "$1" > "$d/side-goto-$2.tmp" && mv "$d/side-goto-$2.tmp" "$d/side-goto-$2"',
        "herdr-decision", request, viewer.terminal], { timeout: 5000 }).then(r => r.code, () => -1);
      cx.spawn(async task => {
        let code = await send();
        if (code === 3 && Date.now() - this.launched < 20000) { await task.sleep(1500); code = await send(); }
        if (code === 3) done("이 보드 뷰어는 이전 버전이라 작업을 따라가지 않습니다. 뷰어 창을 닫고 다시 누르세요.", task);
        else if (code !== 0) done("보드 뷰어에 작업을 넘기지 못했습니다.", task);
      });
      return;
    }
    // The click time lets the new viewer accept a second click made while it is still starting.
    const argv = ["/bin/zsh", "-lc", 'exec node "$HOME/$1" "$2" "$3"', "herdr-workflow", VIEWER, id, String(Date.now())];
    if (remote) {
      // The viewer and the board run on this Mac; a remote tab's terminal would start on the other machine.
      const host = all.find(s => !s.machine && s.name === "공장") ?? all.find(s => !s.machine);
      if (!host) return done("보드를 설치한 Mac의 공간이 없습니다.");
      run("tab.new", { space: host.id, name: "보드", argv });
    } else run("pane.split", { pane: me.pane, direction: "right", argv });
    this.launched = Date.now();
    done("보드 뷰어를 여는 중입니다. 몇 초 걸립니다.");
  }

  openLink(card, cx) {
    cx.spawn(async task => {
      const r = await exec("/usr/bin/open", [card.link], { timeout: 10000 }).catch(() => null);
      this.opened[card.key] = r?.code === 0 ? "브라우저에서 Jira를 열었습니다." : "Jira를 열지 못했습니다.";
      task.notify();
    });
  }

  background(card) {
    const t = theme();
    if (!card.background?.length) return null;
    return v_flex().p(10).gap(4).rounded(6).bg(t.raised)
      .children(card.background.map((row, i) => h_flex().id(`bg-${card.key}-${i}`).gap(8).items_start()
        .child(div().flex_none().w(64).text_size(11).text_color(t.dim).line_height("18px").child(row.label))
        .child(div().flex_1().min_w(0).text_size(12).line_height("18px").child(row.text))));
  }

  choice(card, item, i, pick) {
    const t = theme(), on = pick?.answer === item.answer && pick?.label === item.label;
    return h_flex().id(`choice-${card.key}-${i}`).min_h(34).px(10).py(6).gap(8).items_center().rounded(6).border(1)
      .border_color(on ? t.accent : t.border).when(on, el => el.bg(t.selected))
      .cursor_pointer().hover(s => s.bg(on ? t.selected : t.hover))
      .on_click((_e, cx) => {
        this.picked[card.key] = { question: card.hold ?? card.headline, answer: item.answer };
        this.failed[card.key] = "";
        cx.notify();
      })
      .child(div().flex_none().size(14).rounded(7).border(on ? 4 : 1).border_color(on ? t.accent : t.input))
      .child(div().flex_1().min_w(0).text_size(13).child(item.label))
      .when(Boolean(item.recommended), el => el.child(div().flex_none().px(6).h(18).flex().items_center().rounded(4)
        .bg(t.accent).text_color(t.accent_foreground).text_size(11).font_semibold().child("권장")));
  }

  sendButton(card, pick, enabled) {
    const t = theme();
    const label = pick ? `보내기 · ${pick.label}` : "보낼 답을 고르세요";
    return h_flex().id(`send-${card.key}`).w_full().h(34).px(12).items_center().rounded(6).bg(t.solid)
      .when(enabled, el => el.cursor_pointer().hover(s => s.opacity(0.88)).on_click((_e, cx) => this.post(card, { text: pick.answer }, pick.label, cx)))
      .when(!enabled, el => el.opacity(0.5))
      .child(div().flex_1().min_w(0).truncate().text_size(13).font_semibold().text_color(t.solid_foreground).child(label));
  }

  card(card) {
    const t = theme();
    const key = card.key, busy = Boolean(this.busy[key]);
    const pick = this.chosen(card);
    const choosing = card.choices.length > 0 && card.reply !== "none";
    const canSend = choosing && Boolean(pick) && (card.reply !== "hold" || HOLD.test(pick.answer));
    const sent = this.sent[key], failed = this.failed[key], writing = this.writing === key;
    const hint = card.rec?.source === "rule" ? "보낼 수 있는 답은 보류뿐입니다." : card.rec?.answer ? "작업자 권장 답을 골라 두었습니다." : "보낼 답을 고르세요.";
    return v_flex().id(`card-${key}`).flex_none().p(12).gap(8).rounded(8).bg(t.background).border(1)
      .border_color(sent ? t.done : t.border)
      .child(h_flex().gap(6).items_center().text_size(11)
        .child(tag(KIND[card.kind] || card.kind, card.kind === "recheck" ? t.blocked : t.accent))
        .child(div().min_w(0).truncate().font_semibold().text_color(t.foreground).child(card.ticket))
        .child(div().flex_1())
        .child(div().flex_none().text_color(t.dim).child(ago(card.updated))))
      .child(div().text_size(12).text_color(t.muted).child(card.subject ? `${card.where} · ${short(card.subject)}` : card.where))
      .child(div().text_size(14).font_semibold().line_height("20px").child(card.headline))
      .when(Boolean(card.context), el => el.child(div().text_size(12).text_color(t.muted).child(card.context)))
      .when(Boolean(card.background?.length), el => el.child(this.background(card)))
      .when(Boolean(card.notice), el => el.child(div().text_size(12).text_color(t.blocked).child(card.notice)))
      .when(card.rec?.source === "gate", el => el.child(v_flex().p(10).gap(2).rounded(6).bg(t.raised)
        .child(div().text_size(11).text_color(t.accent).child(SOURCE.gate))
        .child(div().text_size(13).font_semibold().child(`${card.where}의 ${card.rec.label}`))))
      .when(choosing, el => el.child(v_flex().gap(6)
        .child(div().text_size(11).text_color(t.dim).child(hint))
        .children(card.choices.map((item, i) => this.choice(card, item, i, pick)))
        .child(this.sendButton(card, pick, canSend && !busy))
        .when(Boolean(pick) && pick.answer !== pick.label, el => el.child(div().text_size(11).text_color(t.dim).child(`실제로 보내는 답: ${pick.answer}`)))))
      .child(h_flex().gap(6).flex_wrap().items_center()
        .when(card.reply === "free", el => el.child(button(`write-${key}`, writing ? "직접 답변 닫기" : "직접 답변", busy ? null : cx => this.toggleWrite(card, cx))))
        .children(card.actions.map(a => button(`act-${key}-${a}`, ACTION[a] || a, busy ? null : cx => this.post(card, { action: a }, ACTION[a] || a, cx), a === "approve" ? "primary" : "secondary")))
        .child(div().flex_1())
        .when(Boolean(card.link), el => el.child(button(`jira-${key}`, "Jira 열기", cx => this.openLink(card, cx), "quiet")))
        .child(button(`open-${key}`, "보드에서 보기", cx => this.openBoard(card, cx), "quiet")))
      .when(Boolean(this.opened[key]), el => el.child(div().text_size(11).text_color(t.dim).child(this.opened[key] || "")))
      .when(writing, el => el.child(h_flex().gap(6).items_center()
        .child(Input.new(this.input).flex_1().min_w(0).h(32).px(8).rounded(6).border(1).border_color(t.input).bg(t.surface).text_size(12))
        .child(button(`write-send-${key}`, "보내기", busy || !this.input.value().trim() ? null : cx => this.sendText(card, this.input.value(), cx), "primary"))))
      .when(busy, el => el.child(div().text_size(12).text_color(t.dim).child("보내는 중…")))
      .when(Boolean(sent), el => el.child(div().text_size(12).text_color(t.done).child(`보냈습니다 · ${sent?.text}. 에이전트가 처리하면 이 결정이 목록에서 사라집니다.`)))
      .when(Boolean(failed), el => el.child(div().text_size(12).text_color(t.blocked).child(failed || "")));
  }

  render(_cx) {
    const t = theme();
    const offline = this.peers.filter(p => !p.online).map(p => p.label);
    const status = this.error ? "연결 끊김" : !this.loaded ? "확인 중…" : this.peerError ? "연결된 Mac의 결정을 읽지 못했습니다" : offline.length ? `${offline.join(", ")} 연결 끊김` : "";
    const empty = (text, error) => div().flex_none().p(16).rounded(8).bg(t.background).border(1).border_color(t.border)
      .text_size(13).text_color(error ? t.blocked : t.muted).child(text);
    return v_flex().id("root").size_full().bg(t.surface).text_color(t.foreground).text_size(13)
      .child(h_flex().h(40).flex_none().px(12).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().text_size(14).font_semibold().child("내 결정"))
        .child(div().text_size(13).font_semibold().text_color(this.cards.length ? t.blocked : t.dim).child(`${this.cards.length}건`))
        .child(div().flex_1())
        .when(Boolean(status), el => el.child(div().min_w(0).truncate().text_size(11).text_color(this.error ? t.blocked : t.dim).child(status)))
        .child(button("refresh", this.loading ? "확인 중" : "새로 고침", this.loading ? null : cx => this.refresh(cx, true), "quiet")))
      .child(v_flex().id("list").flex_1().min_h(0).overflow_y_scrollbar().p(10).gap(10)
        .when(Boolean(this.error), el => el.child(empty(this.error, true)))
        .when(!this.error && this.loaded && !this.cards.length, el => el.child(empty("지금 결정할 항목이 없습니다.", false)))
        .children(this.error ? [] : this.cards.map(c => this.card(c))));
  }
}
