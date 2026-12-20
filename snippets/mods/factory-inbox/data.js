// What the 결정 list does with the decision cards the factory board lists (GET /api/decisions on
// herdr-board-slice, src/decisions.mjs and public/decision-cards.js): how they are grouped and searched,
// which reply the send button would send, and the short texts of a row. Pure: no app call, so it runs
// under `node --test`. Sending stays in main.js, behind an explicit click.
//
// The grouping, search and summary follow the Issues panel of herdr-powertools (packages/issues,
// data.js, Apache-2.0), rewritten for decision cards.

export const KIND = { needs_input: "응답 필요", awaiting_approval: "승인 필요", recheck: "재확인" };
export const KIND_ORDER = ["needs_input", "awaiting_approval", "recheck"];
export const ACTION = { approve: "승인 (이번만)", reject: "거절", complete: "완료 처리", retry: "다시 실행" };
export const SOURCE = { worker: "작업자 권장", gate: "권장 조치", rule: "보낼 수 있는 답" };
export const HOLD = /^(보류|hold)$/i;

// The group of cards without a project. Projects are upper-case Jira keys, so none can make this id.
export const NONE = "none";

export const VIEWS = [
  { id: "kind", label: "종류" },
  { id: "flow", label: "처리" },
  { id: "project", label: "프로젝트" },
  { id: "machine", label: "컴퓨터" },
];

// The question a card asks now. A pick or a sent mark belongs to it: a re-asked question starts over.
// Older boards have no `hold`, so the headline stands in.
export const questionOf = card => card.hold ?? card.headline;

// Choices like "1) 문구만 수정" carry their own numbers, and the board may list them out of order
// (an unlisted recommended reply such as 보류 first). A numbered choice keeps its number as its key;
// any other choice gets the lowest digit no label uses, so every choice up to 9 has a key.
const NUMBERED = /^(\d+)\) /;
export const numberedChoices = choices => choices.some(c => NUMBERED.test(String(c?.label ?? "")));
export function choiceKeys(choices) {
  // Only 1-9 can be pressed: "0)", "10)" or "01)" is keyed like an unnumbered choice.
  const own = choices.map(c => String(c?.label ?? "").match(NUMBERED)?.[1] ?? null).map(n => (/^[1-9]$/.test(n ?? "") ? n : null));
  // A label number is the key of its first choice only; a repeat is keyed like an unnumbered choice.
  const used = new Set();
  const keys = own.map(n => (n && !used.has(n) ? (used.add(n), n) : null));
  let next = 1;
  return keys.map(key => {
    if (key) return key;
    while (used.has(String(next))) next++;
    if (next > 9) return null;
    used.add(String(next));
    return String(next);
  });
}
export function choiceForKey(choices, n) {
  const at = choiceKeys(choices).indexOf(String(n));
  return at < 0 ? null : choices[at];
}

// Can the person pick one of the card's choices and send it from here?
export const choosing = card => Array.isArray(card.choices) && card.choices.length > 0 && card.reply !== "none";

// The choice the send button sends: the person's pick for this question, else the recommended one.
// picked: { question, answer } or undefined.
export function chosen(card, picked) {
  const choices = card.choices ?? [];
  const answer = picked?.question === questionOf(card) ? picked.answer : undefined;
  return choices.find(c => c.answer === answer) || choices.find(c => c.recommended) || null;
}

// The send button is live only for a choice the board offered, and on a hold-only card only for 보류.
export function canSend(card, pick) {
  return choosing(card) && Boolean(pick) && (card.reply !== "hold" || HOLD.test(pick.answer));
}

// Nothing can be decided here: the reply goes in the agent's terminal or on the owning Mac.
export const readonly = card => card.reply === "none" && !(card.actions ?? []).length;

// The board recommends a reply the panel can send as it is.
export function recommended(card) {
  const rec = (card.choices ?? []).find(c => c.recommended);
  return rec && canSend(card, rec) ? rec : null;
}

// The Jira project of a ticket (`ABC-123` → `ABC`), or null for a board task (`#12`).
export function projectOf(card) {
  const m = /^([A-Za-z][A-Za-z0-9_]*)-\d+$/.exec(String(card.ticket ?? "").trim());
  return m ? m[1].toUpperCase() : null;
}

// Cards from more than this Mac: the 컴퓨터 view and the machine chip are worth showing.
export const manyMachines = cards => new Set(cards.map(c => c.host ?? "local")).size > 1 || cards.some(c => (c.host ?? "local") !== "local");

// The views that say something for these cards; the others would put every card in one group.
export function views(cards) {
  return VIEWS.filter(v => (v.id !== "project" || cards.some(projectOf)) && (v.id !== "machine" || manyMachines(cards)));
}

// Groups for a view: [{ id, title, cards }], empty ones left out. Within a group the board's order
// stays (cards that can be decided first, newest first).
export function grouped(view, cards) {
  const by = (pick, title, order = []) => {
    const groups = order.map(id => ({ id, title: null, cards: [] }));
    for (const c of cards) {
      const id = pick(c);
      let g = groups.find(x => x.id === id);
      if (!g) groups.push(g = { id, title: null, cards: [] });
      g.title ??= title(id, c);   // from its first card: a machine's group is titled by its label
      g.cards.push(c);
    }
    return groups.filter(g => g.cards.length);
  };
  if (view === "flow") {
    return by(c => readonly(c) ? "readonly" : recommended(c) ? "ready" : "open",
      id => ({ ready: "권장 답 있음", open: "직접 판단", readonly: "여기서 답할 수 없음" })[id], ["ready", "open", "readonly"]);
  }
  if (view === "project") {
    const keys = [...new Set(cards.map(projectOf).filter(Boolean))].sort((a, b) => a.localeCompare(b));
    return by(c => projectOf(c) ?? NONE, id => id === NONE ? "프로젝트 없음" : id, [...keys, NONE]);
  }
  if (view === "machine") {
    // This Mac first, then the paired ones as the board lists them.
    return by(c => c.host ?? "local", (id, c) => c.where || (id === "local" ? "이 Mac" : id), ["local"]);
  }
  return by(c => c.kind, id => KIND[id] ?? id, KIND_ORDER);
}

// Every text a person may look for a card by.
function texts(card) {
  return [card.headline, card.title, card.subject, card.context, card.ticket, card.where, card.notice, KIND[card.kind],
    ...(card.background ?? []).map(r => `${r.label} ${r.text}`), ...(card.choices ?? []).map(c => c.label)]
    .filter(x => typeof x === "string" && x).map(x => x.toLowerCase());
}

// The cards that match every word typed, in the question, the task title, the context and the rows
// under it, the ticket, the machine or a choice.
export function search(cards, text) {
  const words = String(text ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return cards;
  return cards.filter(c => {
    const all = texts(c);
    return words.every(w => all.some(x => x.includes(w)));
  });
}

// The line under the toolbar: how many, and what kind.
export function summary(cards, found, text) {
  if (text) return `${found.length} / ${cards.length}건 일치`;
  const ready = cards.filter(recommended).length, approve = cards.filter(c => c.kind === "awaiting_approval").length;
  const stuck = cards.filter(readonly).length;
  return [`${cards.length}건`, ready && `권장 답 ${ready}`, approve && `승인 ${approve}`, stuck && `여기서 못 답함 ${stuck}`].filter(Boolean).join(" · ");
}

export function ago(iso, now = Date.now()) {
  const s = (now - Date.parse(iso)) / 1000;
  if (!Number.isFinite(s)) return "";
  if (s < 60) return "방금";
  if (s < 3600) return `${Math.floor(s / 60)}분 전`;
  if (s < 86400) return `${Math.floor(s / 3600)}시간 전`;
  return `${Math.floor(s / 86400)}일 전`;
}

// A task title can be the whole task text. 보드에서 보기 shows all of it.
export function short(text, limit = 90) {
  const s = String(text ?? "");
  return s.length > limit ? s.slice(0, limit - 1).trimEnd() + "…" : s;
}
