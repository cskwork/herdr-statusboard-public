/* 작은 DOM 도우미. 글은 항상 textContent로 넣으므로 입력한 값이 HTML로 해석되지 않는다. */

export const $ = (selector, root = document) => root.querySelector(selector);
export const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

/* 자식은 여러 겹의 배열이어도 된다. 조건이 맞지 않아 비어 있는 값은 뺀다. */
const present = (children) => children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false);

/** el("button", { class: "chip", onclick: fn }, "저장") */
export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (name.startsWith("on")) node.addEventListener(name.slice(2), value);
    else if (name === "value" || name === "checked" || name === "selected") node[name] = value;
    else node.setAttribute(name, value === true ? "" : String(value));
  }
  node.append(...present(children));
  return node;
}

/** 다시 그려도 키보드 위치와 입력 커서를 잃지 않는다. data-key가 같은 요소로 되돌린다. */
export function redraw(root, ...children) {
  const active = root.contains(document.activeElement) ? document.activeElement : null;
  const key = active?.dataset.key;
  const caret = key && "selectionStart" in active ? [active.selectionStart, active.selectionEnd] : null;
  root.replaceChildren(...present(children));
  if (!key) return;
  const next = root.querySelector(`[data-key="${CSS.escape(key)}"]`);
  next?.focus({ preventScroll: true });
  if (caret && next && caret[0] !== null) next.setSelectionRange(...caret);
}

export const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
