import { el } from "../ui/dom.js";

/** 예시 터미널의 출력. 관제 표의 서랍, 엿보기 창, Snippets 화면이 함께 쓴다. */
export const terminalLines = (lines) =>
  lines.map((line) => el("li", { class: `line line--${line.from}` }, line.text));
