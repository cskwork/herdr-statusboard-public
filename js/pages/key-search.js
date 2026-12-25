/* 설정 항목 표에서 이름과 설명으로 찾는다. 표는 HTML에 있어 JavaScript 없이도 읽을 수 있다. */

import { $, $$, el } from "../ui/dom.js";
import { asksColor, matchesKey } from "../domain/key-search.js";

export function setupKeySearch() {
  const rows = $$(".table--keys tbody tr");
  const query = $("#keys-query");
  const count = $("#keys-count");
  const colors = () => el("a", { href: "guide.html#read" }, "색과 상태 읽기");
  const faults = () => el("a", { href: "guide.html#faults" }, "문제 해결");

  function draw() {
    for (const row of rows) row.hidden = !matchesKey(row.textContent, query.value);
    for (const group of $$("[data-key-group]")) group.hidden = !$("tbody tr:not([hidden])", group);
    const shown = rows.filter((row) => !row.hidden).length;
    count.replaceChildren(...(shown
      ? [`항목 ${shown}개`, ...(asksColor(query.value) ? [". 색의 뜻은 ", colors(), "에 있습니다."] : [])]
      : ["이 말이 들어간 설정 항목은 없습니다. 화면에 나온 오류 문장은 ", faults(), "에서, 색의 뜻은 ", colors(), "에서 찾으세요."]));
  }

  query.addEventListener("input", draw);
  $("#keys-find").hidden = false;
  draw();
}
