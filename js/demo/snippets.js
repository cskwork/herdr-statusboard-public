/* Snippets 탭: 예시 터미널과 문구 패널. */

import { $, el, reducedMotion, redraw } from "../ui/dom.js";
import { sendMessage } from "../domain/agents.js";
import * as rules from "../domain/snippets.js";
import { MODELS, PROMPT_HISTORY } from "./data.js";
import { terminalLines } from "./terminal.js";

export function setupSnippets({ store, say }) {
  const input = $("#term-input");
  const log = $("#term-log");
  const target = $("#target-select");
  const model = $("#model-select");
  const analyze = $("#analyze");
  const editor = $("#editor");
  const schedule = $("#schedule");
  const typed = {};
  let nextId = 1;
  let shownAgent = null;
  let pasteTimer;

  target.append(...store.get().agents.map((a) => el("option", { value: a.id }, `${a.space} · ${a.tab}`)));
  model.append(...MODELS.map(({ id, label }) => el("option", { value: id }, label)));

  const ui = (patch) => store.set((state) => ({ snippets: { ...state.snippets, ...patch } }));
  const agentName = () => {
    const { agents, terminal } = store.get();
    const agent = agents.find((a) => a.id === terminal);
    return `${agent.space} · ${agent.tab}`;
  };

  /* 터미널 */
  target.addEventListener("change", () => {
    store.set({ terminal: target.value });
    say(`${agentName()} 터미널로 바꿨습니다.`);
  });
  input.addEventListener("input", () => { typed[store.get().terminal] = input.value; });

  function paste(item) {
    input.setRangeText(item.text, input.selectionStart, input.selectionEnd, "end");
    typed[store.get().terminal] = input.value;
    input.focus();
    input.classList.add("is-pasted");
    clearTimeout(pasteTimer);
    pasteTimer = setTimeout(() => input.classList.remove("is-pasted"), 1200);
    say(`'${item.title}' 문구를 입력란에 넣었습니다. 아직 보내지 않았습니다.`);
  }

  function sendToTerminal(text, message) {
    store.set((state) => ({ agents: sendMessage(state.agents, state.terminal, text) }));
    say(message);
  }

  function enter() {
    if (!input.value.trim()) return say("입력란이 비어 있습니다. 문구를 넣거나 직접 적어 주세요.");
    sendToTerminal(input.value, `${agentName()} 터미널에 보냈습니다.`);
    input.value = "";
    typed[store.get().terminal] = "";
  }
  $("#term-enter").addEventListener("click", enter);
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      enter();
    }
  });

  /* 문구 추가와 수정 */
  function showEditor() {
    schedule.hidden = true;
    $("#auto-toggle").setAttribute("aria-expanded", "false");
    editor.hidden = false;
  }
  function openEditor(item) {
    showEditor();
    editor.reset();
    $("#editor-problem").textContent = "";
    $("#editor-name").textContent = item ? "Edit Snippet" : "New Snippet";
    editor.dataset.id = item?.id ?? "";
    editor.elements.title.value = item?.title ?? "";
    editor.elements.text.value = item?.text ?? "";
    editor.elements.title.focus();
  }
  function closeEditor() {
    editor.hidden = true;
    editor.reset();
    $("#add-toggle").focus();
  }
  $("#add-toggle").addEventListener("click", () => {
    const { title, text } = editor.elements;
    /* 새 문구를 적다가 Auto를 열었으면 적던 내용을 다시 보여 준다. */
    if (editor.dataset.id || !(title.value || text.value)) return openEditor(null);
    showEditor();
    title.focus();
  });
  $("#editor-cancel").addEventListener("click", closeEditor);
  editor.addEventListener("keydown", (event) => { if (event.key === "Escape") closeEditor(); });
  editor.addEventListener("input", () => { $("#editor-problem").textContent = ""; });
  editor.addEventListener("submit", (event) => {
    event.preventDefault();
    const values = { title: editor.elements.title.value, text: editor.elements.text.value };
    const problem = rules.problemWith(values);
    $("#editor-problem").textContent = problem ?? "";
    if (problem) return (values.title.trim() ? editor.elements.text : editor.elements.title).focus();
    const { id } = editor.dataset;
    const { items } = store.get().snippets;
    $("#snip-filter").value = "";
    ui({
      query: "", deleted: null,
      items: id ? rules.edit(items, id, values) : rules.add(items, { id: `custom-${nextId++}`, ...values }),
    });
    closeEditor();
    say(id ? "문구를 고치고 고정했습니다. 다시 분석해도 남습니다." : "문구를 목록 끝에 추가했습니다. 이 데모에서는 페이지를 닫으면 사라집니다.");
  });

  /* 분석과 예약 */
  analyze.addEventListener("click", () => {
    analyze.disabled = true;
    analyze.textContent = "Analyzing…";
    say(`예시 기록 ${PROMPT_HISTORY.length}개에서 반복한 문구를 찾고 있습니다.`);
    setTimeout(() => {
      const { items } = store.get().snippets;
      const merged = rules.mergeAnalysis(items, rules.countRepeats(PROMPT_HISTORY));
      const added = merged.filter((item) => !items.some((old) => old.id === item.id)).length;
      ui({ items: merged });
      analyze.disabled = false;
      analyze.textContent = "Analyze";
      say(added ? `반복한 문구 ${added}개를 새로 찾았습니다. 고정하거나 직접 추가한 문구는 그대로 둡니다.` : "새로 찾은 문구가 없습니다. 사용 횟수만 갱신했습니다.");
    }, reducedMotion.matches ? 0 : 900);
  });
  model.addEventListener("change", () => ui({ model: model.value }));

  const drawSchedule = () => {
    const { enabled, cadence } = schedule.elements;
    $("#schedule-day").hidden = cadence.value !== "weekly";
    $("#schedule-fields").disabled = !enabled.checked;
  };
  $("#auto-toggle").addEventListener("click", () => {
    editor.hidden = true;
    schedule.hidden = !schedule.hidden;
    $("#auto-toggle").setAttribute("aria-expanded", String(!schedule.hidden));
    drawSchedule();
  });
  schedule.addEventListener("change", drawSchedule);
  schedule.addEventListener("submit", (event) => {
    event.preventDefault();
    const { enabled, cadence, weekday, time } = schedule.elements;
    if (enabled.checked && !rules.validTime(time.value)) return say("시간을 00:00에서 23:59 사이로 적어 주세요.");
    ui({ schedule: { enabled: enabled.checked, cadence: cadence.value, weekday: Number(weekday.value), time: time.value } });
    schedule.hidden = true;
    $("#auto-toggle").setAttribute("aria-expanded", "false");
    $("#auto-toggle").focus();
    say(enabled.checked ? "예약 분석을 켰습니다. 이 데모에서는 실제로 실행하지 않습니다." : "예약 분석을 껐습니다.");
  });

  /* 목록 */
  $("#snip-filter").addEventListener("input", (event) => ui({ query: event.target.value }));

  function card(item, rank) {
    const { items } = store.get().snippets;
    const action = (name, run) =>
      el("button", { type: "button", "data-key": `${item.id}-${name}`, "aria-label": `${item.title}: ${name}`, onclick: run }, name);
    return el("li", { class: "snip__item" },
      el("button", { type: "button", class: "snip__body", "data-key": `${item.id}-body`, "aria-label": `${item.title}: 입력란에 넣기`, onclick: () => paste(item) },
        el("span", { class: "snip__top" }, el("i", {}, `#${rank}`), el("b", {}, item.title), el("span", { class: item.pinned ? "is-pinned" : "" }, rules.badge(item))),
        el("span", { class: "snip__text" }, item.text)),
      el("div", { class: "snip__acts" },
        action("Paste", () => paste(item)),
        action("Send", () => sendToTerminal(item.text, `'${item.title}' 문구를 ${agentName()} 터미널에 보냈습니다.`)),
        action(item.pinned ? "Unpin" : "Pin", () => ui({ items: rules.togglePin(items, item.id) })),
        action("Edit", () => openEditor(item)),
        action("Delete", () => {
          ui({ items: rules.remove(items, item.id), deleted: item });
          if (editor.dataset.id === item.id) editor.hidden = true;
          $("#undo").focus();
          say(`'${item.title}' 문구를 지웠습니다. Undo를 누르면 목록 끝에 다시 추가합니다.`);
        })));
  }
  $("#undo").addEventListener("click", () => {
    const { items, deleted } = store.get().snippets;
    if (!deleted) return;
    ui({ items: rules.add(items, { ...deleted, id: `custom-${nextId++}` }), deleted: null });
    $("#add-toggle").focus();
    say("지운 문구를 목록 끝에 다시 추가했습니다.");
  });

  store.subscribe(({ agents, terminal, snippets }) => {
    const agent = agents.find((a) => a.id === terminal);
    if (shownAgent !== agent) {
      if (shownAgent?.id !== agent.id) input.value = typed[agent.id] ?? "";
      shownAgent = agent;
      target.value = agent.id;
      $("#term-title").textContent = agent.goal;
      log.replaceChildren(...terminalLines(agent.lines));
      log.scrollTop = log.scrollHeight;
    }
    const { items, query, deleted } = snippets;
    const found = rules.search(items, query);
    $("#snip-count").textContent = String(items.length);
    $("#undo-row").hidden = !deleted;
    $("#undo-text").textContent = deleted ? `Deleted '${deleted.title}'` : "";
    $("#auto-toggle").textContent = rules.scheduleLabel(snippets.schedule);
    $("#model-note").textContent = snippets.model === "local"
      ? "Local은 이 컴퓨터 안에서 반복 횟수만 셉니다."
      : "고른 모델에 반복 문구 후보를 보냅니다. 밖으로 보내지 않으려면 Local을 고르세요.";
    redraw($("#snip-list"), found.length
      ? found.map(({ item, rank }) => card(item, rank))
      : el("li", { class: "lane__empty" }, items.length ? "검색어와 맞는 문구가 없습니다." : "저장한 문구가 없습니다. + Add 또는 Analyze를 누르세요."));
  });
}
