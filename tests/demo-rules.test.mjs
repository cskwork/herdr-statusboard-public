import { test } from "node:test";
import assert from "node:assert/strict";
import * as agents from "../js/domain/agents.js";
import * as quota from "../js/domain/quota.js";
import * as snippets from "../js/domain/snippets.js";
import * as decisions from "../js/domain/decisions.js";

const agent = (id, status, minutes, extra = {}) => ({ id, space: id, status, minutes, question: "", lines: [], ...extra });

test("관제 표는 급한 상태, 방금 바뀐 순서로 늘어놓는다", () => {
  const list = [agent("a", "idle", 1), agent("b", "working", 9), agent("c", "working", 2), agent("d", "blocked", 50), agent("e", "done", 0)];
  assert.deepEqual(agents.arrange(list).map((a) => a.id), ["d", "c", "b", "e", "a"]);
  assert.deepEqual(agents.arrange(list, { onlyActive: true }).map((a) => a.id), ["d", "c", "b", "e"]);
  assert.deepEqual(agents.arrange(list, { groupBySpace: true }).map((a) => a.id), ["a", "b", "c", "d", "e"]);
  assert.equal(list[0].id, "a");
});

test("쉬는 에이전트도 질문이 있으면 내 차례다", () => {
  assert.equal(agents.laneOf(agent("a", "idle", 0)), "idle");
  assert.equal(agents.laneOf(agent("a", "idle", 0, { question: "?" })), "mine");
  assert.equal(agents.laneOf(agent("a", "done", 0)), "mine");
  assert.equal(agents.laneOf(agent("a", "working", 0, { question: "?" })), "working");
});

test("메시지를 보내면 작업 중이 되고, 빈 메시지는 보내지 않는다", () => {
  const list = [agent("a", "blocked", 5), agent("b", "idle", 5)];
  const [a, b] = agents.sendMessage(list, "a", " 승인합니다 ");
  assert.equal(a.status, "working");
  assert.equal(a.lines[0].text, "승인합니다");
  assert.equal(b, list[1]);
  assert.equal(agents.sendMessage(list, "a", "  "), list);
});

test("중단은 작업 중이거나 확인을 기다리는 에이전트에만 통한다", () => {
  const list = [agent("a", "working", 5), agent("b", "done", 5)];
  assert.equal(agents.interrupt(list, "a")[0].status, "idle");
  assert.equal(agents.interrupt(list, "b")[1].status, "done");
  assert.equal(agents.markSeen(list, "b")[1].status, "idle");
});

test("한도 색은 표시 방식과 관계없이 사용률을 따른다", () => {
  assert.deepEqual([69, 70, 89, 90].map(quota.levelOf), ["ok", "warn", "warn", "err"]);
  assert.equal(quota.shownPercent(91, "remaining"), 9);
  assert.equal(quota.accountLevel([{ used: 20 }, { used: 91 }]), "err");
});

test("분석은 고정하거나 직접 추가한 문구를 지우지 않는다", () => {
  const items = [
    { id: "1", title: "고정", text: "a", pinned: true, source: "auto", count: 3 },
    { id: "2", title: "자동", text: "b", pinned: false, source: "auto", count: 2 },
    { id: "3", title: "직접", text: "c", pinned: false, source: "custom", count: 0 },
  ];
  const found = snippets.countRepeats(["A", "d", "D ", "d", "한 번", ""]);
  assert.deepEqual(found, [{ text: "d", count: 3 }]);
  assert.deepEqual(snippets.mergeAnalysis(items, [{ text: "A", count: 9 }, ...found]).map((s) => s.text), ["a", "c", "d"]);
  assert.equal(snippets.mergeAnalysis(items, found, 2).length, 2);
});

test("문구 추가, 검색, 예약 표시", () => {
  const items = snippets.add([{ id: "1", title: "가", text: "나", pinned: false, source: "auto", count: 1 }], { id: "2", title: " 새 ", text: " 문구 " });
  assert.equal(items[1].title, "새");
  const [edited] = snippets.edit(items, "1", { title: "다", text: "라" });
  assert.deepEqual([edited.text, edited.source, edited.pinned], ["라", "custom", true]);
  assert.deepEqual(snippets.search(items, "문구").map((r) => r.rank), [2]);
  assert.equal(snippets.problemWith({ title: " ", text: "x" }), "제목을 적어 주세요.");
  assert.ok(snippets.problemWith({ title: "x", text: "가".repeat(321) }));
  assert.equal(snippets.scheduleLabel({ enabled: true, cadence: "weekly", weekday: 1, time: "09:00" }), "Auto: Weekly Mon 09:00");
  assert.deepEqual(["00:00", "23:59", "24:00", "9:00"].map(snippets.validTime), [true, true, false, false]);
});

test("결정을 묶고 찾고 보낼 답을 고른다", () => {
  const card = (key, kind, ticket, choices) => ({ key, kind, ticket, headline: key, context: "", choices });
  const cards = [
    card("하나", "awaiting_approval", "SHOP-1", [{ label: "승인", answer: "승인", recommended: true }, { label: "거절", answer: "거절" }]),
    card("둘", "needs_input", "#2", [{ label: "1안", answer: "1" }]),
  ];
  assert.deepEqual(decisions.group(cards, "kind").map((g) => g.title), ["응답 필요", "승인 필요"]);
  assert.deepEqual(decisions.group(cards, "flow").map((g) => g.title), ["권장 답 있음", "직접 판단"]);
  assert.deepEqual(decisions.group(cards, "project").map((g) => g.id), ["SHOP", "프로젝트 없음"]);
  assert.deepEqual(decisions.search(cards, "shop 거절").map((c) => c.key), ["하나"]);
  assert.equal(decisions.chosen(cards[0]).answer, "승인");
  assert.equal(decisions.chosen(cards[0], "거절").answer, "거절");
  assert.equal(decisions.chosen(cards[1]), null);
  assert.equal(decisions.summary(cards), "2건 · 권장 답 1 · 승인 1");
});
