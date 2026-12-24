/* 결정 탭: 공장이 사람에게 묻는 결정을 묶고, 찾고, 답한다. */

import { $, el, redraw } from "../ui/dom.js";
import { VIEWS, chosen, group, recommendedOf, search, summary } from "../domain/decisions.js";

export function setupDecisions({ store, say }) {
  const list = $("#decision-list");
  const query = $("#decision-query");
  const view = $("#decision-view");
  view.append(...VIEWS.map(({ id, label }) => el("option", { value: id }, `묶음: ${label}`)));

  const ui = (patch) => store.set((state) => ({ decisions: { ...state.decisions, ...patch } }));
  query.addEventListener("input", () => ui({ query: query.value }));
  view.addEventListener("change", () => ui({ view: view.value }));

  function send(card, choice, sent) {
    ui({ sent: { ...sent, [card.key]: choice.answer } });
    say(`${card.ticket}에 답을 보냈습니다: ${choice.answer}`);
  }

  function body(card, { picked, sent }) {
    if (sent[card.key]) return el("p", { class: "decision__sent" }, `보냈습니다 · ${sent[card.key]} 에이전트가 처리하면 이 결정이 목록에서 사라집니다.`);
    const pick = chosen(card, picked[card.key]);
    return [
      el("p", { class: "decision__context" }, card.context),
      el("fieldset", {},
        el("legend", {}, recommendedOf(card) ? "작업자 권장 답을 골라 두었습니다." : "보낼 답을 고르세요."),
        card.choices.map((choice, i) =>
          el("label", { class: "choice" },
            el("input", {
              type: "radio", name: `choice-${card.key}`, "data-key": `choice-${card.key}-${i}`, checked: pick === choice,
              onchange: () => ui({ picked: { ...picked, [card.key]: choice.answer } }),
            }),
            el("span", {}, choice.label),
            choice.recommended && el("em", {}, "권장")))),
      el("button", {
        type: "button", class: "chip chip--light decision__send", "data-key": `send-${card.key}`, disabled: !pick, onclick: () => send(card, pick, sent),
      }, pick ? `보내기 · ${pick.label}` : "보낼 답을 고르세요"),
      pick && el("p", { class: "decision__answer" }, `실제로 보내는 답: ${pick.answer}`),
    ];
  }

  function row(card, state) {
    const open = state.openKey === card.key;
    const recommended = recommendedOf(card);
    return el("li", { class: open ? "decision is-open" : "decision" },
      el("button", {
        type: "button", class: "decision__head", "data-key": `decision-${card.key}`, "aria-expanded": String(open),
        onclick: () => ui({ openKey: open ? null : card.key }),
      },
        el("span", { class: "decision__ticket" }, card.ticket),
        el("b", {}, card.headline),
        el("span", { class: "decision__meta" }, card.ago,
          state.sent[card.key] ? el("em", { class: "is-sent" }, "보냄") : recommended && el("em", {}, `권장 · ${recommended.label}`))),
      open && el("div", { class: "decision__body" }, body(card, state)));
  }

  store.subscribe(({ cards, decisions }) => {
    const found = search(cards, decisions.query);
    $("#decision-summary").textContent = decisions.query.trim() ? `${found.length} / ${cards.length}건 일치` : summary(cards);
    redraw(list, found.length
      ? group(found, decisions.view).map((part) =>
          el("section", {}, el("h3", {}, part.title, el("span", {}, String(part.cards.length))),
            el("ul", {}, part.cards.map((card) => row(card, decisions)))))
      : el("p", { class: "lane__empty" }, "찾는 결정이 없습니다."));
  });
}
