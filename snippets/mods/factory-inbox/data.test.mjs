// node --test snippets/mods/factory-inbox/data.test.mjs
// The groups and their order, the search, which reply the send button sends, and that nothing sends
// without a click. Modeled on herdr-powertools packages/issues/mods/issues/data.test.mjs (Apache-2.0).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { canSend, choiceForKey, choiceKeys, chosen, choosing, grouped, projectOf, questionOf, readonly, recommended, search, summary, views, ago, short } from "./data.js";

const card = (key, extra = {}) => ({
  key, host: "local", where: "이 Mac", task: key, ticket: `#${key}`, title: `작업 ${key}`, kind: "needs_input",
  subject: "", headline: `질문 ${key}`, context: "", background: [], link: null, hold: `h-${key}`,
  rec: null, choices: [], reply: "free", actions: [], notice: "", updated: "2026-12-21T00:00:00Z", revision: `r-${key}`, ...extra,
});
const yes = { label: "1) 예", answer: "1", recommended: true };
const no = { label: "2) 아니오", answer: "2", recommended: false };
const shape = (view, list) => grouped(view, list).map(g => [g.title, g.cards.map(c => c.key)]);

const cards = [
  card("1", { ticket: "ABC-12", choices: [yes, no], rec: { label: "예", answer: "1", source: "worker" } }),
  card("2", { kind: "awaiting_approval", actions: ["approve", "reject"] }),
  card("3", { kind: "recheck", reply: "hold", ticket: "ABC-3", choices: [{ label: "보류", answer: "보류", recommended: true }] }),
  card("4", { reply: "none", notice: "원본 터미널에서만 답할 수 있습니다.", host: "mini", where: "Mac mini", ticket: "XYZ-1" }),
  card("5", { reply: "none", actions: ["complete"], choices: [] }),
  card("6", { choices: [no], host: "mini", where: "Mac mini" }),
];

test("the four views, in the board's order within each group", () => {
  assert.deepEqual(shape("kind", cards), [["응답 필요", ["1", "4", "5", "6"]], ["승인 필요", ["2"]], ["재확인", ["3"]]]);
  // A hold-only card whose recommended reply is 보류 can be sent as it is.
  assert.deepEqual(shape("flow", cards), [["권장 답 있음", ["1", "3"]], ["직접 판단", ["2", "5", "6"]], ["여기서 답할 수 없음", ["4"]]]);
  assert.deepEqual(shape("project", cards), [["ABC", ["1", "3"]], ["XYZ", ["4"]], ["프로젝트 없음", ["2", "5", "6"]]]);
  assert.deepEqual(shape("machine", cards), [["이 Mac", ["1", "2", "3", "5"]], ["Mac mini", ["4", "6"]]]);
  // An unknown kind from a newer board gets its own group, titled by its id.
  assert.deepEqual(shape("kind", [card("7", { kind: "other" })]), [["other", ["7"]]]);
});

test("a machine's group is titled by the board's label for it", () => {
  const named = [card("1", { where: "작업용 Mac" }), card("2", { host: "p", where: "" })];
  assert.deepEqual(shape("machine", named), [["작업용 Mac", ["1"]], ["p", ["2"]]]);
});

test("views that would put every card in one group are left out", () => {
  assert.deepEqual(views([card("1")]).map(v => v.id), ["kind", "flow"]);
  assert.deepEqual(views(cards).map(v => v.id), ["kind", "flow", "project", "machine"]);
  assert.deepEqual(views([card("1", { host: "mini" })]).map(v => v.id), ["kind", "flow", "machine"]);
});

test("a project is the Jira key of the ticket", () => {
  assert.equal(projectOf({ ticket: "abc-12" }), "ABC");
  assert.equal(projectOf({ ticket: "#12" }), null);
  assert.equal(projectOf({ ticket: "ABC-" }), null);
  assert.equal(projectOf({}), null);
});

test("search: every word in the question, task title, context, rows, ticket, machine or a choice", () => {
  const list = [
    card("1", { headline: "배포할까요?", title: "ABC-12 결제 화면 수정", context: "테스트는 통과했습니다", ticket: "ABC-12" }),
    card("2", { headline: "어느 쪽?", background: [{ label: "최근 진행", text: "로그인 버그 재현" }], where: "Mac mini" }),
    card("3", { headline: "승인", choices: [{ label: "소스 전송 1회 승인", answer: "x" }] }),
  ];
  for (const [text, want] of [["", ["1", "2", "3"]], ["  ", ["1", "2", "3"]], ["배포", ["1"]], ["결제 통과", ["1"]], ["abc-12", ["1"]],
    ["로그인", ["2"]], ["mini", ["2"]], ["소스", ["3"]], ["승인", ["3"]], ["응답", ["1", "2", "3"]], ["배포 로그인", []]]) {
    assert.deepEqual(search(list, text).map(c => c.key), want, `search "${text}"`);
  }
});

test("the send button sends the pick for this question, else the recommended choice", () => {
  const c = cards[0];
  assert.equal(chosen(c, undefined), yes);
  assert.equal(chosen(c, { question: questionOf(c), answer: "2" }), no);
  // A pick for an earlier question does not carry over to a new one.
  assert.equal(chosen(c, { question: "old", answer: "2" }), yes);
  // A pick the board no longer offers falls back to the recommended one.
  assert.equal(chosen(c, { question: questionOf(c), answer: "9" }), yes);
  assert.equal(chosen(card("x", { choices: [no] }), undefined), null);
  // Older boards have no hold: the headline names the question.
  assert.equal(questionOf({ headline: "q" }), "q");
});

test("only what the board offers can be sent, and a hold-only card sends only 보류", () => {
  assert.ok(canSend(cards[0], yes));
  assert.ok(!canSend(cards[0], null));
  assert.ok(!canSend(card("n", { reply: "none", choices: [yes] }), yes));
  const hold = card("h", { reply: "hold", choices: [yes, { label: "보류", answer: "보류" }] });
  assert.ok(!canSend(hold, yes));
  assert.ok(canSend(hold, hold.choices[1]));
  assert.equal(recommended(hold), null);
  assert.ok(!choosing(card("e")));
  assert.ok(readonly(cards[3]) && !readonly(cards[4]));
});

test("the summary line", () => {
  assert.equal(summary(cards, cards, ""), "6건 · 권장 답 2 · 승인 1 · 여기서 못 답함 1");
  assert.equal(summary(cards, cards.slice(0, 2), "x"), "2 / 6건 일치");
  assert.equal(summary([card("1")], [card("1")], ""), "1건");
});

test("ago and short", () => {
  const now = Date.parse("2026-12-21T12:00:00Z");
  assert.equal(ago("2026-12-21T11:59:30Z", now), "방금");
  assert.equal(ago("2026-12-21T11:00:00Z", now), "1시간 전");
  assert.equal(ago("2026-12-19T12:00:00Z", now), "2일 전");
  assert.equal(ago("nope", now), "");
  assert.equal(short("가".repeat(5), 4), "가가가…");
  assert.equal(short(undefined), "");
});

// The panel sends from one place, and the keyboard never reaches it.
test("only post() sends, and keys and picks never call it", () => {
  const source = readFileSync(new URL("main.js", import.meta.url), "utf8");
  assert.equal(source.match(/method: "POST"/g)?.length, 1);
  assert.doesNotMatch(readFileSync(new URL("data.js", import.meta.url), "utf8"), /fetch\(|POST/);
  const body = name => {
    const start = source.indexOf(`\n  ${name}(`);
    assert.ok(start > 0, name);
    const end = source.indexOf("\n  }\n", start);
    return source.slice(start, end);
  };
  for (const name of ["listKey", "pick", "choice", "refresh", "row"]) {
    assert.doesNotMatch(body(name), /this\.post\(|this\.sendText\(|method:/, name);
  }
  // Every call of post() is in a click handler or sendText (which the reply box's Enter and button call).
  const calls = source.split("\n").filter(l => /this\.post\(/.test(l) && !/^\s*post\(/.test(l));
  assert.ok(calls.length >= 3);
  for (const line of calls) assert.match(line, /on_click|cx => this\.post|this\.post\(card, \{ text: value \}/, line.trim());
});

test("choiceForKey: a numbered label wins over its place; plain labels go by place", () => {
  const numbered = [{ label: "3) 보류" }, { label: "1) 예" }, { label: "2) 아니오" }];
  assert.equal(choiceForKey(numbered, 3).label, "3) 보류");
  assert.equal(choiceForKey(numbered, 1).label, "1) 예");
  assert.equal(choiceForKey(numbered, 4), null);
  const plain = [{ label: "예" }, { label: "아니오" }];
  assert.equal(choiceForKey(plain, 2).label, "아니오");
  assert.equal(choiceForKey(plain, 3), null);
});

test("choiceKeys: an unnumbered choice before numbered ones gets the lowest free digit", () => {
  const mixed = [{ label: "보류" }, { label: "1) A" }, { label: "2) B" }];
  assert.deepEqual(choiceKeys(mixed), ["3", "1", "2"]);
  assert.equal(choiceForKey(mixed, 3).label, "보류");
  assert.deepEqual(choiceKeys([{ label: "2) B" }, { label: "보류" }, { label: "동의" }]), ["2", "1", "3"]);
});

test("choiceKeys: a repeated label number keys only its first choice; the repeat gets a free digit", () => {
  const twice = [{ label: "1) AB" }, { label: "1) A" }, { label: "2) B" }];
  assert.deepEqual(choiceKeys(twice), ["1", "3", "2"]);
  assert.equal(choiceForKey(twice, 3).label, "1) A");
});

test("choiceKeys: label numbers no key can press get a free digit", () => {
  assert.deepEqual(choiceKeys([{ label: "0) 취소" }, { label: "1) 진행" }]), ["2", "1"]);
  assert.deepEqual(choiceKeys([{ label: "01) 예" }, { label: "02) 아니오" }]), ["1", "2"]);
  assert.deepEqual(choiceKeys([{ label: "10) 기타" }, { label: "1) 진행" }]), ["2", "1"]);
});
