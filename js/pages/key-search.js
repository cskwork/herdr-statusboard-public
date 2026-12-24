/* 설정 항목 표에서 이름과 설명으로 찾는다. 표는 HTML에 있어 JavaScript 없이도 읽을 수 있다. */

import { $, $$ } from "../ui/dom.js";

export function setupKeySearch() {
  const rows = $$(".table--keys tbody tr");
  const query = $("#keys-query");
  const count = $("#keys-count");

  function draw() {
    const words = query.value.toLowerCase().split(/\s+/).filter(Boolean);
    for (const row of rows) row.hidden = !words.every((word) => row.textContent.toLowerCase().includes(word));
    for (const group of $$("[data-key-group]")) group.hidden = !$("tbody tr:not([hidden])", group);
    const shown = rows.filter((row) => !row.hidden).length;
    count.textContent = shown ? `항목 ${shown}개` : "맞는 항목이 없습니다. 검색어를 줄이거나 다른 낱말로 찾아 보세요.";
  }

  query.addEventListener("input", draw);
  $("#keys-find").hidden = false;
  draw();
}
