/* 설정 만들기: 입력란을 초안에 잇고, 초안으로 설정 파일과 배치를 그린다. 규칙은 js/domain/config.js에 있다. */

import { $, $$, el, redraw } from "../ui/dom.js";
import { copyText, selectContents, setupCopyButtons } from "../ui/copy.js";
import {
  COMMAND_TEMPLATES, EMPTY_ROW, changedLines, draftLayout, fillOf, newDraft, resetDraft, restoreDraft, switchOs, templateRow, toConfigText, validate,
} from "../domain/config.js";
import { setupKeySearch } from "./key-search.js";

const STORE_KEY = "herdr-statusboard-config";
const FILE_NAME = "herdr-statusboard.conf";

const PANES = {
  factory: ["공장 상황판", "15초마다"],
  env: ["환경 상태판", ""],
  quota: ["구독 한도", ""],
  agents: ["에이전트 관제 표", "실시간"],
  shell: ["빈 셸", ""],
};

/* 목록 입력란의 이름, 너비, 도움말. */
const LISTS = {
  commands: {
    title: "점검",
    fields: [
      { name: "section", label: "섹션", span: 4 },
      { name: "name", label: "이름", span: 5 },
      { name: "every", label: "주기(초)", span: 3, inputmode: "numeric" },
      { name: "command", label: "명령", span: 12, multiline: true },
    ],
  },
  http: {
    title: "주소",
    fields: [
      { name: "group", label: "그룹", span: 6 },
      { name: "name", label: "이름", span: 6 },
      { name: "url", label: "주소", span: 12, inputmode: "url", mono: true },
      { name: "want", label: "본문에 있어야 할 문자열(선택)", span: 12 },
    ],
  },
  jenkins: {
    title: "잡",
    fields: [
      { name: "context", label: "jk 컨텍스트", span: 6 },
      { name: "name", label: "잡 이름", span: 6 },
    ],
  },
};

const form = $("#form");
const status = $("#builder-status");
const touched = new Set();
let unreadable = false;
let draft = load();
let discarded = null;
let shownText = null;

let saysTaken = false; // 지금 보이는 안내가 설정이 바뀌면 지울 안내인지
const say = (...message) => { saysTaken = false; status.replaceChildren(...message); };
const sayTaken = (...message) => { say(...message); saysTaken = true; };
/* 설정이 바뀌거나 다른 것을 복사하면, 앞서 한 "복사했습니다"는 더 맞지 않는다. */
function forgetTaken() {
  if (saysTaken) say();
  for (const button of $$("[data-copy-config]")) button.nextElementSibling.replaceChildren();
}

function load() {
  const start = newDraft(/Windows/.test(navigator.userAgent) ? "windows" : "mac");
  try {
    const saved = localStorage.getItem(STORE_KEY);
    const restored = restoreDraft(saved);
    unreadable = saved !== null && !restored;
    return restored ?? start;
  } catch {
    return start;
  }
}

function save() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(draft));
  } catch {
    /* 저장 공간을 막아 둔 브라우저에서도 만들고 내려받는 일은 그대로 된다. */
  }
}

/* 초안 → 화면 */

function fillStaticFields() {
  for (const input of $$("[name]", form)) {
    if (input.closest(".rows")) continue;
    const value = draft[input.name];
    if (input.type === "radio") input.checked = input.value === value;
    else if (input.name === "providers") input.checked = value.includes(input.value);
    else if (input.type === "checkbox") input.checked = value;
    else input.value = value;
  }
}

const fillAt = (index) => fillOf(draft.os, draft.commands[index].command);

function rowField(list, index, field) {
  const path = `${list}.${index}.${field.name}`;
  const id = `f-${path}`;
  const isFill = field.name === "fill";
  const props = {
    id, "data-path": path, "data-key": path, value: isFill ? field.value : draft[list][index][field.name], spellcheck: "false", inputmode: field.inputmode,
    class: field.multiline || field.mono ? "is-mono" : undefined, placeholder: field.example && `예: ${field.example}`,
    oninput: (event) => {
      if (isFill) {
        draft.commands[index].command = fillAt(index).set(event.target.value);
        $(`[data-path="commands.${index}.command"]`).value = draft.commands[index].command;
      } else {
        const before = list === "commands" && fillAt(index)?.value;
        draft[list][index][field.name] = event.target.value;
        if (field.name === "command" && fillAt(index)?.value !== before) drawList(list);
      }
      update();
    },
  };
  return el("div", { class: `field span-${field.span}` },
    el("label", { for: id }, field.label),
    field.multiline ? el("textarea", { ...props, rows: 2 }) : el("input", props),
    el("p", { class: "problem", "data-problem": path }),
    field.hint && el("small", { id: `hint-${path}` }, field.hint));
}

/* 값 하나만 바꾸면 되는 점검은 그 칸을 맨 위에 둔다. */
function fieldsOf(list, index) {
  const fill = list === "commands" && fillAt(index);
  return fill ? [{ ...fill, name: "fill", span: 12, mono: true }, ...LISTS[list].fields] : LISTS[list].fields;
}

function drawList(list) {
  const { title } = LISTS[list];
  redraw($(`#list-${list}`), draft[list].map((_, index) =>
    el("li", { class: "rows__item" },
      el("div", { class: "rows__head" },
        el("b", {}, `${title} ${index + 1}`),
        el("button", { type: "button", class: "text-btn", "data-key": `${list}.${index}.remove`, "aria-label": `${title} ${index + 1} 지우기`, onclick: () => removeRow(list, index) }, "지우기")),
      fieldsOf(list, index).map((field) => rowField(list, index, field)))));
}

function drawAdders() {
  const adder = (label, onclick) => el("button", { type: "button", class: "adder", onclick }, label);
  $("#add-commands").replaceChildren(
    ...COMMAND_TEMPLATES[draft.os].map((template, index) => adder(`+ ${template.label}`, () => addRow("commands", templateRow(draft.os, index)))),
    adder("+ 직접 적기", () => addRow("commands")));
  $("#add-http").replaceChildren(adder("+ 주소 추가", () => addRow("http")));
  $("#add-jenkins").replaceChildren(adder("+ 잡 추가", () => addRow("jenkins")));
}

function drawEverything() {
  fillStaticFields();
  Object.keys(LISTS).forEach(drawList);
  drawAdders();
  update();
}

function drawMap() {
  const { top, bottom } = draftLayout(draft);
  const every = { env: `${draft.interval.trim()}초마다`, quota: `${draft.quotaMinutes.trim()}분마다` };
  const pane = (id) => el("div", { class: "map__pane" }, PANES[id][0], el("span", {}, every[id] ?? PANES[id][1]));
  $("#map").replaceChildren(
    el("div", { class: "map__top" }, top.map(pane)),
    ...(bottom ? [el("div", { class: "map__bottom" }, pane(bottom))] : []));
  $("#map").setAttribute("aria-label",
    `상황판 배치. 위쪽은 ${top.map((id) => PANES[id][0]).join(", ")}, 아래쪽은 ${bottom ? PANES[bottom][0] : "없음"}입니다.`);
}

function drawProblems(problems) {
  for (const line of $$("[data-problem]")) {
    const path = line.dataset.problem;
    const problem = problems.find((p) => p.path === path && (p.level === "warn" || touched.has(path)));
    line.textContent = problem?.message ?? "";
    line.classList.toggle("is-warn", problem?.level === "warn");
    const input = $(`[data-path="${path}"]`);
    if (!input) continue;
    line.id = `problem-${path}`;
    const described = [problem && line.id, document.getElementById(`hint-${path}`)?.id].filter(Boolean);
    if (described.length) input.setAttribute("aria-describedby", described.join(" "));
    else input.removeAttribute("aria-describedby");
    input.setAttribute("aria-invalid", String(problem?.level === "error"));
  }
}

function labelOf(path) {
  const [list, index, field] = path.split(".");
  if (field) return `${LISTS[list].title} ${Number(index) + 1} · ${fieldsOf(list, Number(index)).find((f) => f.name === field)?.label ?? ""}`;
  return { providers: "보여 줄 도구", ports: "확인할 포트" }[path] ?? $(`label[for="${$(`[data-path="${path}"]`)?.id}"]`)?.textContent ?? "";
}

/* 바뀐 줄을 표시하고, 미리보기 칸 안에서 그 줄이 보이게 내린다. 페이지는 움직이지 않는다. */
function drawText() {
  const text = toConfigText(draft);
  const changed = shownText === null ? null : changedLines(shownText, text);
  const box = $("#config-text");
  if (text === shownText) return;
  const [start, end] = changed ?? [0, 0];
  const lines = text.split("\n").map((line, i) =>
    el("span", { class: `line${line.startsWith("# ") ? " is-comment" : ""}${i >= start && i < end ? " is-changed" : ""}` }, line));
  box.replaceChildren(...lines.flatMap((line) => [line, "\n"]).slice(0, -1));
  shownText = text;
  if (!changed) return;
  box.scrollTop = lines[Math.min(start, lines.length - 1)].offsetTop - box.clientHeight / 3;
  forgetTaken();
}

function update() {
  const problems = validate(draft);
  const errors = problems.filter((p) => p.level === "error");
  const windows = draft.os === "windows";
  for (const node of $$("[data-os]")) node.hidden = (node.dataset.os === "windows") !== windows;
  $("#provider-picks").hidden = draft.quota !== "pick";
  $("#quota-options").hidden = draft.quota === "off";

  drawMap();
  drawProblems(problems);
  drawText();
  const checks = draft.commands.length + draft.http.length + draft.jenkins.length;
  $("#result-count").textContent = errors.length ? `점검 ${checks}개 · 고칠 곳 ${errors.length}개` : `점검 ${checks}개`;
  $("#dock-text").textContent = errors.length ? `고칠 곳 ${errors.length}개` : `점검 ${checks}개`;
  /* 다 고치면 목록이 비고, 처음에는 저장을 눌러야 나타난다. */
  if (!errors.length) $("#fix-list").replaceChildren();
  else if ($("#fix-list").childElementCount) listErrors(errors);
  save();
}

function listErrors(errors) {
  $("#fix-list").replaceChildren(...errors.map((error) =>
    el("li", {}, el("button", { type: "button", onclick: () => focusField(error.path) }, `${labelOf(error.path)}: ${error.message}`))));
}

function focusField(path) {
  const input = $(`[data-path="${path}"]`);
  input?.scrollIntoView({ block: "center" });
  input?.focus({ preventScroll: true });
}

/* 화면 → 초안 */

form.addEventListener("input", (event) => {
  const input = event.target;
  if (!input.name || input.closest(".rows")) return;
  if (input.name === "os") {
    draft = switchOs(draft, input.value);
    touched.clear();
    return drawEverything();
  }
  if (input.name === "providers") draft.providers = $$('[name="providers"]:checked', form).map((box) => box.value);
  else draft[input.name] = input.type === "checkbox" ? input.checked : input.value;
  if (input.name === "providers") touched.add("providers");
  update();
});

/* 입력하는 동안에는 재촉하지 않고, 칸을 떠날 때부터 문제를 보여 준다. */
form.addEventListener("change", (event) => {
  if (!event.target.dataset.path) return;
  touched.add(event.target.dataset.path);
  drawProblems(validate(draft));
});
form.addEventListener("submit", (event) => event.preventDefault());

function addRow(list, row = { ...EMPTY_ROW[list] }) {
  draft[list] = [...draft[list], row];
  drawList(list);
  update();
  const index = draft[list].length - 1;
  const fields = fieldsOf(list, index);
  focusField(`${list}.${index}.${fields[0].name === "fill" ? "fill" : row.name ? fields.at(-1).name : "name"}`);
}

function removeRow(list, index) {
  draft[list] = draft[list].filter((_, i) => i !== index);
  for (const path of [...touched]) if (path.startsWith(`${list}.`)) touched.delete(path);
  drawList(list);
  update();
  const next = Math.min(index, draft[list].length - 1);
  (next >= 0 ? $(`[data-key="${list}.${next}.remove"]`) : $(`#add-${list} button`)).focus();
}

/* 결과 가져가기 */

/** 고칠 곳이 있으면 목록으로 보여 주고 false를 돌려준다. */
function ready() {
  const errors = validate(draft).filter((p) => p.level === "error");
  for (const { path } of errors) touched.add(path);
  update();
  listErrors(errors);
  if (errors.length) sayTaken("위에 적힌 항목을 고치면 가져갈 수 있습니다.");
  return !errors.length;
}

$("#download").addEventListener("click", () => {
  if (!ready()) return;
  const url = URL.createObjectURL(new Blob([toConfigText(draft)], { type: "application/octet-stream" }));
  const link = el("a", { href: url, download: FILE_NAME });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  sayTaken(`${FILE_NAME} 파일을 저장했습니다. `, el("a", { href: "#apply" }, "적용하는 방법 보기"));
});

const configPath = () => (draft.os === "windows" ? "%USERPROFILE%\\.config\\herdr-statusboard\\config" : "~/.config/herdr-statusboard/config");

$("#copy").addEventListener("click", async () => {
  if (!ready()) return;
  if (await copyText(toConfigText(draft))) {
    return sayTaken("복사했습니다. ", el("code", {}, configPath()), " 파일을 열어 내용을 모두 지우고 붙여 넣으세요. ", el("a", { href: "#open-config" }, "파일을 여는 방법 보기"));
  }
  selectContents($("#config-text"));
  sayTaken("브라우저가 복사를 막았습니다. 내용을 선택해 두었으니 ⌘C 또는 Ctrl+C를 누르세요.");
});

for (const button of $$("[data-copy-config]")) {
  button.addEventListener("click", async () => {
    const note = button.nextElementSibling;
    if (!ready()) return note.replaceChildren("고칠 곳이 있어 복사하지 않았습니다. ", el("a", { href: "#result" }, "고칠 곳 보기"));
    const ok = await copyText(toConfigText(draft));
    forgetTaken();
    note.textContent = ok ? "설정을 복사했습니다. 열린 파일에 붙여 넣으세요." : "브라우저가 복사를 막았습니다. 위의 '내용 복사'를 눌러 주세요.";
  });
}
document.addEventListener("click", (event) => { if (event.target.closest("[data-copy]")) forgetTaken(); });

$("#reset").addEventListener("click", () => {
  ({ draft, discarded } = resetDraft(draft, discarded));
  touched.clear();
  drawEverything();
  if (!discarded) return sayTaken("이미 처음 상태입니다.");
  say("처음 상태로 바꿨습니다. ", el("button", { type: "button", class: "text-btn", onclick: undoReset }, "되돌리기"));
});

function undoReset() {
  draft = discarded;
  discarded = null;
  drawEverything();
  sayTaken("적던 내용을 되돌렸습니다.");
  $("#reset").focus();
}

/* 완성된 설정이 보이는 동안에는 아래쪽 바로 가기 띠를 감춘다. */
new IntersectionObserver(([entry]) => $("#dock").toggleAttribute("data-hidden", entry.isIntersecting)).observe($("#result"));

$("#builder").hidden = false;
drawEverything();
if (unreadable) say("저장해 둔 초안을 읽지 못해 처음 상태로 시작합니다.");
setupCopyButtons();
setupKeySearch();
