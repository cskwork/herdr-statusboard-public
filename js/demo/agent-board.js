/* 에이전트 보드 탭: 내 차례, 작업 중, 쉬는 중. */

import { $, el, redraw } from "../ui/dom.js";
import { LANES, cardLabel, koreanDuration, laneOf } from "../domain/agents.js";

export function setupAgentBoard({ store, openTerminal }) {
  const root = $("#lanes");

  const card = (agent) =>
    el("button", { type: "button", class: `card card--${agent.status}`, "data-key": `card-${agent.id}`, onclick: () => openTerminal(agent.id) },
      el("span", { class: "card__top" },
        el("span", { class: `state state--${agent.question ? "ask" : agent.status}` }, cardLabel(agent)),
        el("span", {}, koreanDuration(agent.minutes))),
      el("b", {}, agent.goal),
      el("span", { class: "card__line" }, agent.doing),
      agent.status === "working" && el("span", { class: "card__sub" }, `지시: ${agent.request}`),
      agent.question && el("span", { class: "card__ask" }, `질문: ${agent.question}`),
      el("span", { class: "card__foot" }, el("span", {}, `${agent.space} / ${agent.tab} · ${agent.tool}`), el("span", {}, agent.source)));

  store.subscribe(({ agents }) => {
    const mine = agents.filter((agent) => laneOf(agent) === "mine").length;
    $("#lanes-summary").textContent = `에이전트 ${agents.length} · 내 차례 ${mine}`;
    redraw(root, LANES.map((lane) => {
      const cards = agents.filter((agent) => laneOf(agent) === lane.id);
      return el("section", { class: `lane lane--${lane.id}`, "aria-label": lane.title },
        el("h3", {}, lane.title, el("span", {}, String(cards.length))),
        cards.length ? cards.map(card) : el("p", { class: "lane__empty" }, lane.empty));
    }));
  });
}
