// 결정 목록: the decisions the factory board (herdr-board-slice) waits on, in the right panel, grouped and
// searchable like the Issues panel, and decided from here.
//
// Adapted from herdr-powertools packages/issues/mods/issues/main.js (Apache-2.0, Copyright 2026 Stefano
// Ginella; see LICENSE-herdr-powertools and NOTICE). Modified by cskwork: the GitHub and git reading is gone; the list shows the
// board's decision cards (GET /api/decisions) and an unfolded row sends a reply or an action
// (POST /api/decisions/<key>), as the factory-decisions mod of this repository does.
//
//   refresh()   reads the board's decisions, every 5 s while the panel shows
//   post()      sends one reply or action the board offered, only from a click on its button
//   listKey()   the keys of the list, while the panel has the keyboard (they never send)
//   render()    the header, 묶음 and the search field, a one-line summary, and the grouped list
//
// The board checks every POST against the card it lists now: an answer to a question that changed
// since the panel read it is refused (revision). Picking a choice only picks; the send button names
// the reply it sends, and the line under it the exact text when that differs.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Popover, Scrollbar, ScrollHandle, InputState, Input } from "gpui-base";
import { checking, exec, focused, layout, nextCommand, panes, props, run, spaces, terminals, theme, window } from "herdr";
import { ACTION, HOLD, KIND, SOURCE, ago, canSend, choiceForKey, choiceKeys, choosing, chosen, grouped, manyMachines, questionOf, readonly, recommended, search, short, summary, views as viewsFor } from "./data.js";
const NUMBERED_LABEL = /^(\d+)\) /;

const MOD = "factory-inbox";
const BOARD = "http://127.0.0.1:4311";
// The board viewer inside Herdr (the 공장 panel's 보드 button starts the same one).
const VIEWER = "projects/herdr-board-slice/bin/workflow-side.cjs";
const POLL = 5000;
const ICON = name => `mods/workspace-chrome/${name}.svg`;

// The letter keys of the list, as a Korean keyboard types them.
const HANGUL = { "ㅎ": "g", "ㄱ": "r", "ㅐ": "o" };

function load(name, fallback) {
  try { return JSON.parse(localStorage.getItem(name) ?? "null") ?? fallback; } catch { return fallback; }
}

// What is stored is a convenience: a write the store refuses must not stop the panel.
function store(name, text) {
  try { localStorage.setItem(name, text); } catch (e) { console.log(`${MOD}: couldn't keep ${name}: ${e?.message ?? e}`); }
}

// Is a block showing this mod on screen: nothing hidden around it, and every stack around it on its
// child? Null when the layout has no block of this mod, so it was opened some other way (a pane, a window).
function shownInLayout(node, shown = true) {
  if (!node || typeof node !== "object") return null;
  const here = shown && !node.hidden;
  if (node.content?.mod === MOD) return here;
  let found = null;
  for (const c of node.children ?? []) {
    const r = shownInLayout(c, here && (node.type !== "stack" || node.active === c.id));
    if (r) return true;
    if (r === false) found = false;
  }
  return found;
}

// Whether the block is inside the `sheet`, where the panels are drawn bare.
function inSheet(node, inside = false) {
  if (!node || typeof node !== "object") return null;
  const here = inside || node.id === "sheet";
  if (node.content?.mod === MOD) return here;
  for (const c of node.children ?? []) {
    const found = inSheet(c, here);
    if (found !== null) return found;
  }
  return null;
}

export default class FactoryInbox extends View {
  init(_props, cx) {
    // props.base is for tests against another local board, e.g. { "base": "http://127.0.0.1:4391" }.
    const base = props()?.base;
    this.base = typeof base === "string" && /^http:\/\/127\.0\.0\.1:\d{2,5}$/.test(base) ? base : BOARD;
    this.cards = []; this.peers = []; this.peerError = "";
    this.error = ""; this.loaded = false; this.loading = false; this.fetched = 0;
    this.again = null; // a refresh asked for while one runs: false, or true for fresh paired data
    this.picked = {}; // card key -> { question, answer } the person chose for that question
    this.writing = null; // card key whose reply box is open
    this.writingQuestion = null; // the question that box answers: a re-asked question closes it
    this.busy = {}; // card key -> true while its POST runs
    this.sent = {}; // card key -> { text, question }
    this.failed = {}; // card key -> message
    this.ids = {}; // card key -> { body, id }: a retry of the same send reuses its client id
    this.opened = {}; // card key -> what 보드에서 보기 or Jira 열기 did
    this.launched = 0; // when this panel last started a viewer (ms)
    this.view = load("view", "kind");
    try { this.collapsed = new Set(JSON.parse(localStorage.getItem("collapsed") ?? "[]")); } catch { this.collapsed = new Set(); }
    // props.open: card keys shown unfolded at start, for screenshots against a test board.
    this.expanded = new Set(Array.isArray(props()?.open) ? props().open.filter(k => typeof k === "string") : []);
    this.scroll = ScrollHandle.new(); this.drawn = false;
    // The keyboard: the panel's own handle, and the row the keys act on ({ group, key }, key null for
    // a group's header). That row tracks the handle, and keys go up from it to the panel.
    this.handle = cx.focus_handle(); this.cursor = null;
    this.menu = null; this.menuFocus = cx.focus_handle();
    this.query = InputState.new({ placeholder: "검색" }); this.querying = false; this.foldedInSearch = new Set();
    this.query.on("change", (_e, cx) => this.searched(cx));
    this.query.on("submit", (_e, cx) => this.toList(cx));
    this.query.on("focus", (_e, cx) => { this.querying = true; cx.notify(); });
    this.query.on("blur", (_e, cx) => { this.querying = false; cx.notify(); });
    this.input = InputState.new({ placeholder: "직접 답변을 쓰고 Enter" });
    this.input.on("change", (_e, cx) => cx.notify());
    this.input.on("submit", (_e, cx) => {
      const card = this.cards.find(c => c.key === this.writing);
      if (card) this.sendText(card, this.input.value(), cx);
    });
    if (checking()) return;
    this.wasShown = this.shown();
    if (this.wasShown) this.refresh(cx);
    cx.timer.every(POLL, cx => { if (this.shown()) this.refresh(cx); });
    cx.spawn(async cx => {
      for (;;) {
        const command = await nextCommand();
        if (command === "refresh") this.refresh(cx, true);
        if (command === "focus") { this.handle.focus(); cx.notify(); }
      }
    });
  }

  // On screen: the window shows and the panel's block is the shown child of its stack.
  shown() {
    return window()?.visible !== false && shownInLayout(layout()) !== false;
  }

  refresh(cx, fresh = false) {
    if (this.loading) {
      this.again = Boolean(this.again) || fresh;
      return;
    }
    this.loading = true;
    cx.notify();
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
        this.cards = data.cards.map(c => ({ ...c, choices: Array.isArray(c.choices) ? c.choices : [], actions: Array.isArray(c.actions) ? c.actions : [] }));
        this.peers = Array.isArray(data.peers) ? data.peers : [];
        this.peerError = typeof data.peerError === "string" ? data.peerError : "";
        this.error = "";
        const keys = new Set(this.cards.map(c => c.key));
        // "Sent" stays until the agent takes the reply: the card leaves or asks something new.
        for (const key of Object.keys(this.sent)) {
          const card = this.cards.find(c => c.key === key);
          if (!card || questionOf(card) !== this.sent[key].question) delete this.sent[key];
        }
        for (const key of Object.keys(this.picked)) if (!keys.has(key)) delete this.picked[key];
        for (const key of [...this.expanded]) if (!keys.has(key)) this.expanded.delete(key);
        if (this.writing) {
          const card = this.cards.find(c => c.key === this.writing);
          if (!card || questionOf(card) !== this.writingQuestion) {
            if (card) this.failed[card.key] = "질문이 바뀌어 직접 답변을 닫았습니다. 새 질문을 보고 다시 쓰세요.";
            this.writing = null;
            this.writingQuestion = null;
            this.input.set_value("");
          }
        }
      } catch (e) {
        this.error = String(e.message ?? e);
      } finally {
        this.loading = false;
        this.loaded = true;
        this.fetched = Date.now();
        this.name();
        cx.notify();
        if (this.again !== null) {
          const again = this.again;
          this.again = null;
          this.refresh(cx, again);
        }
      }
    });
  }

  // A mod pane shows its folder name in its header. Name the unnamed copies opened as panes "결정".
  name() {
    for (const p of panes()) if (p.mod === MOD && !p.name) run("pane.rename", { pane: p.pane, name: "결정" });
  }

  // ---- Sending: only from a click on a button the board's card offers ----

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
        this.sent[key] = { text: label, question: questionOf(card) };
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
    if (this.writing === card.key && questionOf(card) !== this.writingQuestion) {
      this.failed[card.key] = "질문이 바뀌었습니다. 새 질문을 보고 다시 쓰세요.";
      cx.notify();
      return;
    }
    if (card.reply === "hold" && !HOLD.test(value)) {
      this.failed[card.key] = "이전 요청에는 보류만 보낼 수 있습니다.";
      cx.notify();
      return;
    }
    this.post(card, { text: value }, value, cx);
  }

  pick(card, item, cx) {
    this.picked[card.key] = { question: questionOf(card), answer: item.answer };
    this.failed[card.key] = "";
    cx.notify();
  }

  toggleWrite(card, cx) {
    if (this.writing === card.key) {
      this.writing = null;
      this.input.blur();
    } else {
      this.writing = card.key;
      this.writingQuestion = questionOf(card);
      this.input.set_value("");
      this.input.focus();
    }
    cx.notify();
  }

  // ---- Opening a card elsewhere ----

  // Shows the task in the Herdr board viewer: the one in the focused tab (for a tab on another machine,
  // any viewer on this Mac) moves to it, else a new viewer opens beside the focused pane. The request
  // names the viewer's terminal, so other viewers stay where they are. Node runs in a Herdr terminal,
  // which has the person's PATH; this app's own exec does not.
  openBoard(card, cx) {
    const id = card.key.startsWith("local:") ? card.task : card.key;
    // c: the context of the call that reports; a spawned task passes its own (a click's cx ends at its first await).
    const done = (text, c = cx) => { this.opened[card.key] = text; c.notify(); };
    const here = focused(), all = panes();
    // The panel works for the focused tab; a copy opened as a pane, for its own tab.
    const mine = all.find(p => p.mod === MOD && p.tab === here?.tab);
    const tab = here?.tab ?? null;
    const anchor = mine?.pane ?? here?.pane ?? all.find(p => p.tab === tab && p.terminal === here?.terminal)?.pane ?? all.find(p => p.tab === tab)?.pane;
    if (!tab) return done("보드를 열 탭을 찾지 못했습니다.");
    const every = spaces();
    const spaceOf = (t) => every.find(s => s.tabs.some(x => x.id === t));
    const remote = Boolean(spaceOf(tab)?.machine);
    const live = new Map(terminals().filter(t => t.state === "live").map(t => [t.address, t]));
    const viewers = all.filter(p => {
      const t = live.get(p.terminal);
      return t && /^[A-Za-z0-9_-]{1,40}$/.test(p.terminal) && !spaceOf(p.tab)?.machine && (t.argv?.some(a => a === VIEWER || a.endsWith("/" + VIEWER)) || (!t.argv?.length && p.title === "Herdr Workflow"));
    });
    const viewer = viewers.find(p => p.tab === tab) ?? (remote ? viewers[0] : null);
    if (viewer) {
      if (viewer.tab !== tab) run("tab.select", { id: viewer.tab });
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
      const host = every.find(s => !s.machine && s.name === "공장") ?? every.find(s => !s.machine);
      if (!host) return done("보드를 설치한 Mac의 공간이 없습니다.");
      run("tab.new", { space: host.id, name: "보드", argv });
    } else if (anchor) run("pane.split", { pane: anchor, direction: "right", argv });
    else return done("보드 뷰어를 열 창을 찾지 못했습니다.");
    this.launched = Date.now();
    done("보드 뷰어를 여는 중입니다. 몇 초 걸립니다.");
  }

  // The card's own Jira link (the board offers only https links to its Jira host).
  openLink(card, cx) {
    try {
      cx.open_url(card.link);
      this.opened[card.key] = "브라우저에서 Jira를 열었습니다.";
    } catch {
      this.opened[card.key] = "Jira를 열지 못했습니다.";
    }
    cx.notify();
  }

  // ---- The list: views, folds, search and keys, as in the Issues panel ----

  setView(view, cx) {
    this.view = view;
    store("view", JSON.stringify(view));
    this.closeMenu(cx);
    cx.notify();
  }

  // The groups folded now, as `view:group`: the saved ones, or a search's own.
  folded() {
    return this.query.value().trim() ? this.foldedInSearch : this.collapsed;
  }

  fold(k, on) {
    const set = this.folded();
    if (on) set.add(k); else set.delete(k);
    if (set === this.collapsed) store("collapsed", JSON.stringify([...set]));
  }

  searched(cx) {
    if (!this.query.value().trim()) this.foldedInSearch.clear();
    this.scroll.scroll_to_item(0);
    cx.notify();
  }

  clearSearch() {
    if (this.query.value()) this.query.set_value("");
    this.foldedInSearch.clear();
  }

  // Escape in the search field: clear it, or leave it when it is empty.
  searchKey(key, cx) {
    if (key !== "escape") return false;
    if (this.query.value()) { this.clearSearch(); this.searched(cx); } else this.query.blur();
    return true;
  }

  // A key in the open 묶음 menu: ↑/↓ move, Enter chooses (Escape is the popover's). True when taken.
  menuKey(key, views, cx) {
    if (!this.menu) return false;
    const at = Math.max(0, views.findIndex(v => v.id === this.menu.at)), n = views.length;
    if (key === "down") this.menu.at = views[(at + 1) % n].id;
    else if (key === "up") this.menu.at = views[(at + n - 1) % n].id;
    else if (key === "enter") this.setView(views[at].id, cx);
    else return false;
    cx.notify();
    return true;
  }

  searchField(t) {
    return h_flex().id("inbox-search").flex_1().min_w(0).h(24).px(7).gap(5).items_center().rounded(6).border_1()
      .border_color(this.querying ? t.accent : t.input).bg(t.background).cursor_text()
      .tooltip("질문, 작업 제목, 본문, 티켓, 컴퓨터에서 찾기 (/)")
      .on_click(() => this.query.focus())
      .on_key_down((e, cx) => { if (this.searchKey(e.key, cx)) cx.stop_propagation(); })
      .child(svg(ICON("search")).flex_none().size(11).text_color(t.dim))
      .child(div().flex_1().min_w(0).child(Input.new(this.query).w_full().text_size(11.5).text_color(t.foreground)))
      .when(Boolean(this.query.value()), el => el.child(div().id("inbox-search-clear").flex_none().size(16).flex().items_center().justify_center()
        .rounded(4).cursor_pointer().hover(s => s.bg(t.hover)).tooltip("검색 지우기")
        .on_click((_e, cx) => { cx.stop_propagation(); this.clearSearch(); this.searched(cx); this.query.focus(); })
        .child(svg(ICON("x")).size(10).text_color(t.muted))));
  }

  // What the list shows, top to bottom: { g } for a group's header and { g, c } for a card. Their
  // places are the list's children, so an index here is one to scroll to.
  rows() {
    const folded = this.folded(), out = [];
    // On a failed read the list is empty, as in render(): old cards must not stay answerable.
    for (const g of grouped(this.shownView, search(this.error ? [] : this.cards, this.query.value()))) {
      out.push({ g });
      if (!folded.has(`${this.shownView}:${g.id}`)) for (const c of g.cards) out.push({ g, c });
    }
    return out;
  }

  // A row in its frame. The frame of the row the keys act on holds the keyboard, and has a border only
  // while it does. The frame, not the row: Enter and Space on the element that holds the keyboard also
  // count as a click on it, which folded again what the key had just unfolded.
  framed(id, row, active, t) {
    const frame = div().id(`row-${id}`).flex_none().rounded(7).border_1().border_color("#00000000").child(row);
    return active ? frame.track_focus(this.handle).focus(s => s.border_color(t.accent)) : frame;
  }

  clicked(g, c) {
    this.cursor = { group: g.id, key: c?.key ?? null };
    this.handle.focus();
  }

  // Where the keyboard is among the rows: its own row, else the same card in another group, else its
  // group's header, else the first row.
  at(rows) {
    const k = this.cursor;
    if (!k) return 0;
    const own = rows.findIndex(r => r.g.id === k.group && (r.c?.key ?? null) === k.key);
    if (own >= 0) return own;
    const same = k.key === null ? -1 : rows.findIndex(r => r.c?.key === k.key);
    return Math.max(0, same >= 0 ? same : rows.findIndex(r => r.g.id === k.group));
  }

  moveTo(rows, index) {
    const r = rows[index];
    if (!r) return;
    this.cursor = { group: r.g.id, key: r.c?.key ?? null };
    this.scroll.scroll_to_item(index);
  }

  toList(cx) {
    const rows = this.rows();
    this.handle.focus();
    this.moveTo(rows, rows.findIndex(r => r.c));
    cx.notify();
  }

  // Give the keyboard back to the pane it came from.
  leave() {
    const f = focused();
    if (f?.pane) run("pane.focus", { pane: f.pane });
    else if (f?.terminal) run("pane.focus", { terminal: f.terminal });
  }

  // A key for the list, only while the panel itself has the keyboard. Keys move, fold, unfold and
  // pick a choice (1-9); none of them sends. Sending is a click on the send or action button.
  listKey(e, cx) {
    const m = e.modifiers ?? {};
    if (!this.handle.is_focused() || m.platform || m.control || m.alt) return;
    const key = HANGUL[e.key] ?? e.key, rows = this.rows(), at = this.at(rows), { g, c } = rows[at] ?? {};
    const folded = g && this.folded().has(`${this.shownView}:${g.id}`), open = c && this.expanded.has(c.key);
    const moving = ["up", "down", "left", "right", "home", "end"].includes(key);
    if (e.is_held && !moving) return cx.stop_propagation();
    if (key === "escape") this.leave();
    else if (key === "/") this.query.focus();
    else if (key === "g") this.openMenu(cx);
    else if (key === "r") this.refresh(cx, true);
    else if (!g) return;
    else if (key === "up" && at === 0) this.query.focus();
    else if (key === "up") this.moveTo(rows, at - 1);
    else if (key === "down") this.moveTo(rows, Math.min(rows.length - 1, this.cursor ? at + 1 : at));
    else if (key === "home") this.moveTo(rows, 0);
    else if (key === "end") this.moveTo(rows, rows.length - 1);
    else if (key === "enter" || key === "space" || (key === "right" && (c ? !open : folded)) || (key === "left" && (c ? open : !folded))) {
      this.moveTo(rows, at);
      if (c) this.expand(c.key, cx); else this.toggle(g.id, cx);
    } else if (key === "left" && c) this.moveTo(rows, rows.findIndex(r => r.g === g));
    else if (/^[1-9]$/.test(key) && c && open && choosing(c) && choiceForKey(c.choices, Number(key))) this.pick(c, choiceForKey(c.choices, Number(key)), cx);
    else if (key === "o" && c) this.openBoard(c, cx);
    else if (!moving) return;
    cx.stop_propagation();
    cx.notify();
  }

  openMenu(cx) {
    this.menu = { at: this.shownView, back: true };
    cx.timer.after(40, () => { if (this.menu) this.menuFocus.focus(); });
    cx.notify();
  }

  closeMenu(cx) {
    const back = this.menu?.back;
    this.menu = null;
    if (back) cx.timer.after(40, () => { if (!this.menu) this.handle.focus(); });
    cx.notify();
  }

  // "묶음 <view>", and the menu of views it opens.
  groupBy(views, view, t) {
    const label = views.find(v => v.id === view).label;
    const button = h_flex().id("group-by").flex_none().h(24).px(8).gap(5).items_center().rounded(6).text_size(11.5).cursor_pointer()
      .role("button").accessibility_label(`묶음 ${label}`)
      .bg(this.menu ? t.selected : t.raised).hover(s => s.bg(t.hover))
      .child(div().text_color(t.muted).child("묶음"))
      .child(div().font_medium().child(label))
      .child(svg(ICON("chevron-down")).size(11).text_color(t.dim));
    const list = v_flex().id("group-by-menu").role("menu").track_focus(this.menuFocus).w(150).mt(4).p(4).rounded(8)
      .bg(t.popover).border_1().border_color(t.border).shadow_lg().text_color(t.foreground).text_size(12)
      .on_key_down((e, cx) => { if (this.menuKey(e.key, views, cx)) cx.stop_propagation(); })
      .children(views.map(v => h_flex().id(`view-${v.id}`).role("menu_item").h(26).px(7).gap(7).items_center().rounded(5).cursor_pointer()
        .when(this.menu?.at === v.id, el => el.bg(t.selected))
        .hover(s => s.bg(t.hover)).on_click((_e, cx) => this.setView(v.id, cx))
        .child(div().flex_1().child(v.label))
        .when(v.id === view, el => el.child(svg(ICON("check")).size(12).text_color(t.accent)))));
    return Popover.new("group-by-popover").anchor("top_left").open(Boolean(this.menu)).track_focus(this.menuFocus)
      .on_open_change((open, cx) => { if (!open) return this.closeMenu(cx); this.menu = { at: view }; cx.notify(); })
      .trigger(button).content(list);
  }

  toggle(group, cx) {
    const k = `${this.shownView}:${group}`;
    this.fold(k, !this.folded().has(k));
    cx.notify();
  }

  expand(key, cx) {
    if (this.expanded.has(key)) this.expanded.delete(key); else this.expanded.add(key);
    cx.notify();
  }

  // ---- Drawing ----

  chip(id, text, color, t, { tip, strong } = {}) {
    return div().id(id).flex_none().px(5).h(18).flex().items_center().rounded(4).text_size(10.5)
      .text_color(color ?? t.muted).bg(strong ? (color ?? t.muted) + "22" : t.raised)
      .when(Boolean(tip), el => el.tooltip(tip))
      .child(text);
  }

  kindColor(kind, t) {
    return kind === "recheck" ? t.blocked : kind === "awaiting_approval" ? t.ansi3 : t.accent;
  }

  button(id, label, action, t, style = "secondary") {
    const primary = style === "primary";
    return h_flex().id(id).h(26).px(10).flex_none().items_center().justify_center().rounded(6)
      .text_size(11.5).text_color(primary ? t.solid_foreground : style === "quiet" ? t.muted : t.foreground)
      .when(primary, el => el.bg(t.solid))
      .when(style === "secondary", el => el.bg(t.background).border_1().border_color(t.border))
      .when(Boolean(action), el => el.cursor_pointer().hover(s => primary ? s.opacity(0.88) : s.bg(t.hover))
        .on_click((_e, cx) => action(cx)))
      .when(!action, el => el.opacity(0.5))
      .child(label);
  }

  row(g, c, t, many) {
    const open = this.expanded.has(c.key), view = this.shownView;
    const rec = recommended(c), sent = this.sent[c.key];
    const chips = [];
    if (sent) chips.push(this.chip(`sent-${c.key}`, "보냄", t.done, t, { strong: true, tip: `보냈습니다 · ${sent.text}` }));
    if (many && view !== "machine") chips.push(this.chip(`where-${c.key}`, c.where || c.host, t.muted, t));
    if (rec && view !== "flow") chips.push(this.chip(`rec-${c.key}`, `권장 · ${short(rec.label, 28)}`, t.accent, t, { strong: true, tip: rec.label }));
    for (const a of c.actions) chips.push(this.chip(`can-${c.key}-${a}`, ACTION[a] || a, t.muted, t));
    if (readonly(c) && view !== "flow") chips.push(this.chip(`ro-${c.key}`, "여기서 답할 수 없음", t.blocked, t, { tip: c.notice || undefined }));
    if (this.failed[c.key]) chips.push(this.chip(`fail-${c.key}`, "보내지 못함", t.blocked, t, { strong: true }));
    const meta = [ago(c.updated), c.subject ? short(c.subject, 60) : null].filter(Boolean).join(" · ");
    const color = this.kindColor(c.kind, t);
    return v_flex().id(`card-${c.key}`).w_full().px(7).py(5).gap(4).rounded(7).cursor_pointer()
      .when(open, el => el.bg(t.raised))
      .when(!open, el => el.hover(s => s.bg(t.hover)))
      .on_click((_e, cx) => { this.clicked(g, c); this.expand(c.key, cx); })
      .child(h_flex().gap(6).items_start()
        .child(svg(ICON(`chevron-${open ? "down" : "right"}`)).flex_none().mt(3).size(10).text_color(t.dim))
        .when(view !== "kind", el => el.child(div().flex_none().mt(1).px(4).rounded(4).text_size(10).font_semibold()
          .text_color(color).bg(color + "26").child(KIND[c.kind] || c.kind)))
        .child(div().flex_none().text_color(t.dim).text_size(11.5).mt(1).child(c.ticket || ""))
        .child(div().flex_1().min_w(0).whitespace_normal().text_color(readonly(c) ? t.muted : t.foreground).child(c.headline || c.title || "")))
      .when(chips.length > 0, el => el.child(h_flex().flex_wrap().gap(4).children(chips)))
      .when(Boolean(meta), el => el.child(div().text_size(10.5).text_color(t.dim).child(meta)))
      .when(open, el => el.child(this.body(c, t)));
  }

  background(c, t) {
    return v_flex().p(8).gap(4).rounded(6).bg(t.background)
      .children(c.background.map((row, i) => h_flex().id(`bg-${c.key}-${i}`).gap(8).items_start()
        .child(div().flex_none().w(58).text_size(10.5).text_color(t.dim).line_height("17px").child(String(row.label ?? "")))
        .child(div().flex_1().min_w(0).whitespace_normal().text_size(11.5).line_height("17px").child(String(row.text ?? "")))));
  }

  choice(c, item, i, pick, t) {
    const keys = choiceKeys(c.choices);
    const on = pick?.answer === item.answer && pick?.label === item.label;
    return h_flex().id(`choice-${c.key}-${i}`).min_h(30).px(8).py(5).gap(8).items_center().rounded(6).border_1()
      .border_color(on ? t.accent : t.border).bg(on ? t.selected : t.background)
      .cursor_pointer().hover(s => s.bg(on ? t.selected : t.hover))
      .on_click((_e, cx) => this.pick(c, item, cx))
      .child(div().flex_none().size(13).rounded(7).border(on ? 4 : 1).border_color(on ? t.accent : t.input))
      // The key that picks it, unless the label already starts with that same number.
      .when(Boolean(keys[i]) && item.label.match(NUMBERED_LABEL)?.[1] !== keys[i], el => el.child(div().flex_none().text_size(10.5).text_color(t.dim).child(keys[i])))
      .child(div().flex_1().min_w(0).whitespace_normal().text_size(12).child(item.label))
      .when(Boolean(item.recommended), el => el.child(div().flex_none().px(6).h(18).flex().items_center().rounded(4)
        .bg(t.accent).text_color(t.accent_foreground).text_size(10.5).font_semibold().child("권장")));
  }

  sendButton(c, pick, enabled, t) {
    const label = pick ? `보내기 · ${pick.label}` : "보낼 답을 고르세요";
    return h_flex().id(`send-${c.key}`).w_full().h(30).px(10).items_center().rounded(6).bg(t.solid)
      .when(enabled, el => el.cursor_pointer().hover(s => s.opacity(0.88)).on_click((_e, cx) => this.post(c, { text: pick.answer }, pick.label, cx)))
      .when(!enabled, el => el.opacity(0.5))
      .child(div().flex_1().min_w(0).truncate().text_size(12).font_semibold().text_color(t.solid_foreground).child(label));
  }

  // The unfolded part of a row: the question in full, what is behind it, and how to answer.
  // Clicks in here don't fold the row, so choices can be picked and text selected.
  body(c, t) {
    const key = c.key, busy = Boolean(this.busy[key]);
    const pick = chosen(c, this.picked[key]);
    const picking = choosing(c);
    const sendable = canSend(c, pick);
    const sent = this.sent[key], failed = this.failed[key], writing = this.writing === key;
    const hint = c.rec?.source === "rule" ? "보낼 수 있는 답은 보류뿐입니다." : c.rec?.answer ? "작업자 권장 답을 골라 두었습니다." : "보낼 답을 고르세요.";
    const where = c.subject ? `${c.where} · ${short(c.subject)}` : c.where;
    return v_flex().id(`body-${key}`).mt(2).pt(8).gap(8).border_t(1).border_color(t.border).cursor_default()
      .on_click((_e, cx) => cx.stop_propagation())
      .when(Boolean(where), el => el.child(div().text_size(11).text_color(t.muted).whitespace_normal().child(where)))
      .when(Boolean(c.context), el => el.child(div().text_size(12).text_color(t.muted).whitespace_normal().child(c.context)))
      .when(Boolean(c.background?.length), el => el.child(this.background(c, t)))
      .when(Boolean(c.notice), el => el.child(div().text_size(11.5).text_color(t.blocked).whitespace_normal().child(c.notice)))
      .when(c.rec?.source === "gate", el => el.child(v_flex().p(8).gap(2).rounded(6).bg(t.background)
        .child(div().text_size(10.5).text_color(t.accent).child(SOURCE.gate))
        .child(div().text_size(12).font_semibold().child(`${c.where}의 ${c.rec.label}`))))
      .when(picking, el => el.child(v_flex().gap(5)
        .child(div().text_size(10.5).text_color(t.dim).child(hint))
        .children(c.choices.map((item, i) => this.choice(c, item, i, pick, t)))
        .child(this.sendButton(c, pick, sendable && !busy, t))
        .when(Boolean(pick) && pick.answer !== pick.label, el => el.child(div().text_size(10.5).text_color(t.dim).child(`실제로 보내는 답: ${pick.answer}`)))))
      .child(h_flex().gap(6).flex_wrap().items_center()
        .when(c.reply === "free", el => el.child(this.button(`write-${key}`, writing ? "직접 답변 닫기" : "직접 답변", busy ? null : cx => this.toggleWrite(c, cx), t)))
        .children(c.actions.map(a => this.button(`act-${key}-${a}`, ACTION[a] || a, busy ? null : cx => this.post(c, { action: a }, ACTION[a] || a, cx), t, a === "approve" ? "primary" : "secondary")))
        .child(div().flex_1())
        .when(Boolean(c.link), el => el.child(this.button(`jira-${key}`, "Jira 열기", cx => this.openLink(c, cx), t, "quiet")))
        .child(this.button(`open-${key}`, "보드에서 보기", cx => this.openBoard(c, cx), t, "quiet")))
      .when(Boolean(this.opened[key]), el => el.child(div().text_size(10.5).text_color(t.dim).child(this.opened[key] || "")))
      .when(writing, el => el.child(h_flex().gap(6).items_center()
        .child(Input.new(this.input).flex_1().min_w(0).h(28).px(8).rounded(6).border_1().border_color(t.input).bg(t.background).text_size(12))
        .child(this.button(`write-send-${key}`, "보내기", busy || !this.input.value().trim() ? null : cx => this.sendText(c, this.input.value(), cx), t, "primary"))))
      .when(busy, el => el.child(div().text_size(11.5).text_color(t.dim).child("보내는 중…")))
      .when(Boolean(sent), el => el.child(div().text_size(11.5).text_color(t.done).whitespace_normal().child(`보냈습니다 · ${sent?.text}. 에이전트가 처리하면 이 결정이 목록에서 사라집니다.`)))
      .when(Boolean(failed), el => el.child(div().text_size(11.5).text_color(t.blocked).whitespace_normal().child(failed || "")));
  }

  render(cx) {
    // Shown again: read the board after this render (`cx.notify()` throws during render).
    const shown = !checking() && this.shown();
    if (shown && !this.wasShown) cx.spawn(async cx => { await cx.sleep(0); this.refresh(cx); });
    this.wasShown = shown;
    // The scrollbar comes with the second draw: after a reload of the mod the scroll handle is new
    // and has no size before its first layout.
    const bar = this.drawn;
    if (!bar && !checking()) { this.drawn = true; cx.spawn(async cx => { await cx.sleep(0); cx.notify(); }); }
    const t = theme(), bare = props()?.bare === true || inSheet(layout()) === true;
    const cards = this.error ? [] : this.cards;
    const views = viewsFor(cards);
    const view = this.shownView = views.some(v => v.id === this.view) ? this.view : "kind";
    const text = this.query.value().trim(), found = search(cards, text), folded = this.folded();
    const rows = this.rows(), at = this.at(rows), many = manyMachines(cards);
    const offline = this.peers.filter(p => !p.online).map(p => p.label);
    const status = this.error ? "연결 끊김" : !this.loaded ? "확인 중…" : this.peerError ? "연결된 Mac의 결정을 읽지 못했습니다" : offline.length ? `${offline.join(", ")} 연결 끊김` : "";

    const items = [];
    for (const [k, { g, c }] of rows.entries()) {
      if (c) { items.push(this.framed(`${g.id}-${c.key}`, this.row(g, c, t, many), k === at, t)); continue; }
      const closed = folded.has(`${view}:${g.id}`);
      const color = view === "kind" ? this.kindColor(g.id, t) : null;
      items.push(this.framed(g.id, h_flex().id(`group-${g.id}`).w_full().h(24).px(5).gap(6).items_center().rounded(6).cursor_pointer()
        .hover(s => s.bg(t.hover)).on_click((_e, cx) => { this.clicked(g); this.toggle(g.id, cx); })
        .child(svg(ICON(`chevron-${closed ? "right" : "down"}`)).size(12).text_color(t.dim))
        .when(Boolean(color), el => el.child(div().flex_none().size(7).rounded_full().bg(color)))
        .child(div().font_medium().text_size(12).child(g.title))
        .child(div().text_size(11).text_color(t.dim).child(String(g.cards.length))), k === at, t).mt(items.length ? 6 : 0));
    }

    const empty = this.error ? null : !this.loaded ? "결정을 읽는 중…" : !cards.length ? "지금 결정할 항목이 없습니다." : !found.length ? "찾는 결정이 없습니다." : null;

    return v_flex().id("factory-inbox").size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(12.5)
      .on_key_down((e, cx) => this.listKey(e, cx))
      .when(!rows.length, el => el.track_focus(this.handle))
      .when(!bare, el => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      // Header: the title, how many wait, the board's state and a refresh button.
      .child(h_flex().h(32).flex_none().px(14).gap(8).items_center()
        .child(div().font_medium().child("결정"))
        .when(cards.length > 0, el => el.child(div().flex_none().text_size(11).font_semibold().text_color(t.blocked).child(`${cards.length}건`)))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(this.error ? t.blocked : t.dim).child(status))
        .child(div().id("inbox-refresh").size(24).flex_none().flex().items_center().justify_center().rounded(6).cursor_pointer()
          .text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
          .tooltip(this.fetched ? `새로 고침 (R, 마지막: ${ago(new Date(this.fetched).toISOString())})` : "새로 고침 (R)")
          .on_click((_e, cx) => this.refresh(cx, true))
          .child(this.loading ? svg(ICON("spinner")).size(13).spin(900) : div().text_size(14).child("↻"))))
      // How the list is grouped, the search, and what is in it.
      .child(h_flex().flex_none().px(10).pb(6).gap(6).items_center()
        .child(this.groupBy(views, view, t))
        .child(this.searchField(t)))
      .when(cards.length > 0, el => el.child(div().flex_none().px(14).pb(6).truncate().text_size(11).text_color(t.dim).child(summary(cards, found, text))))
      .when(Boolean(this.error), el => el.child(div().flex_none().mx(10).mb(6).p(8).rounded(6).bg(t.ansi1 + "18").text_size(11).text_color(t.ansi1).whitespace_normal().child(this.error)))
      .child(div().flex_1().min_h(0).relative().border_t(1).border_color(t.border)
        .child(v_flex().id("inbox-list").absolute().inset_0().overflow_y_scroll().track_scroll(this.scroll).p(6).gap(2)
          .children(items)
          .when(Boolean(empty), el => el.child(div().p(8).text_color(t.dim).child(empty))))
        .when(bar, el => el.child(Scrollbar.vertical("inbox-list").absolute().inset_0())));
  }
}
