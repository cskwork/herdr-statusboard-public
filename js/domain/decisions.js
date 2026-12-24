/* 공장 결정 목록의 묶기, 찾기, 보내기 규칙. */

export const KIND_LABEL = { recheck: "재확인", awaiting_approval: "승인 필요", needs_input: "응답 필요" };

export const VIEWS = [
  { id: "kind", label: "종류" },
  { id: "flow", label: "처리" },
  { id: "project", label: "프로젝트" },
];

export const recommendedOf = (card) => card.choices.find((choice) => choice.recommended) ?? null;

export function projectOf(card) {
  return /^([A-Za-z][A-Za-z0-9_]*)-\d+$/.exec(card.ticket)?.[1].toUpperCase() ?? null;
}

const GROUPING = {
  kind: { key: (card) => card.kind, title: (id) => KIND_LABEL[id], order: ["needs_input", "awaiting_approval", "recheck"] },
  flow: {
    key: (card) => (recommendedOf(card) ? "ready" : "open"),
    title: (id) => ({ ready: "권장 답 있음", open: "직접 판단" })[id],
    order: ["ready", "open"],
  },
  project: { key: (card) => projectOf(card) ?? "프로젝트 없음", title: (id) => id, order: [] },
};

export function group(cards, view) {
  const { key, title, order } = GROUPING[view];
  const groups = new Map(order.map((id) => [id, []]));
  for (const card of cards) groups.set(key(card), [...(groups.get(key(card)) ?? []), card]);
  return [...groups].filter(([, list]) => list.length).map(([id, list]) => ({ id, title: title(id), cards: list }));
}

/** 입력한 낱말이 모두 들어 있는 결정만 남긴다. */
export function search(cards, query) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return cards.filter((card) => {
    const text = [card.headline, card.context, card.ticket, KIND_LABEL[card.kind], ...card.choices.map((c) => c.label)]
      .join("\n").toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

/** 보내기 단추가 보낼 답: 사람이 고른 답, 없으면 권장 답. */
export const chosen = (card, picked) =>
  card.choices.find((choice) => choice.answer === picked) ?? recommendedOf(card);

export function summary(cards) {
  const ready = cards.filter(recommendedOf).length;
  const approval = cards.filter((card) => card.kind === "awaiting_approval").length;
  return [`${cards.length}건`, ready && `권장 답 ${ready}`, approval && `승인 ${approval}`].filter(Boolean).join(" · ");
}
