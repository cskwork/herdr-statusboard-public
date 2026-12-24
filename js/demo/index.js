/* 데모의 네 화면을 하나의 상태로 잇는다. */

import { $, $$ } from "../ui/dom.js";
import { setupTabs } from "../ui/tabs.js";
import { markSeen } from "../domain/agents.js";
import { AGENTS, DECISIONS, SNIPPETS } from "./data.js";
import { createStore } from "./store.js";
import { terminalLines } from "./terminal.js";
import { setupBoard } from "./board.js";
import { setupAgentBoard } from "./agent-board.js";
import { setupDecisions } from "./decisions.js";
import { setupSnippets } from "./snippets.js";

const initialState = () => ({
  agents: AGENTS,
  terminal: "web-1",
  board: { factory: false, metric: "used", groupBySpace: false, onlyActive: false, openId: null, confirming: null },
  cards: DECISIONS,
  decisions: { view: "kind", query: "", openKey: "d1", picked: {}, sent: {} },
  snippets: { items: SNIPPETS, query: "", deleted: null, model: "haiku", schedule: { enabled: false, cadence: "daily", weekday: 1, time: "09:00" } },
});

const TAB_HINT = {
  "tab-board": "행을 누르면 그 에이전트로 이동하고, '제어'를 누르면 메시지를 보내거나 중단해 볼 수 있습니다.",
  "tab-agents": "카드를 누르면 그 에이전트의 터미널이 열립니다.",
  "tab-decisions": "질문을 펼치고 답을 고른 뒤 보내기를 눌러 보세요.",
  "tab-snippets": "문구를 누르면 입력란에 들어갑니다. Send는 Enter까지 입력합니다.",
};

export function setupDemo() {
  const store = createStore(initialState());
  const status = $("#demo-status");
  const say = (message) => { status.textContent = message; };
  const tabs = setupTabs($("#demo-tabs"), (id) => {
    $("#factory-switch").hidden = id !== "tab-board";
    say(TAB_HINT[id]);
  });

  function openTerminal(id) {
    store.set((state) => ({ agents: markSeen(state.agents, id), terminal: id }));
    tabs.select("tab-snippets", { focus: true });
    say("실제 앱에서는 이 에이전트의 터미널로 이동합니다. 여기서는 예시 터미널을 엽니다.");
  }

  const peek = $("#peek");
  function openPeek(id) {
    const agent = store.get().agents.find((a) => a.id === id);
    $("#peek-title").textContent = `${agent.space} · ${agent.tab}`;
    $("#peek-lines").replaceChildren(...terminalLines(agent.lines));
    peek.showModal();
  }
  peek.addEventListener("click", (event) => { if (event.target === peek) peek.close(); });

  const shared = { store, say, openTerminal, openPeek };
  setupBoard(shared);
  setupAgentBoard(shared);
  setupDecisions(shared);
  setupSnippets(shared);

  for (const link of $$("[data-open-tab]")) {
    link.addEventListener("click", () => tabs.select(link.dataset.openTab));
  }
  return { tabs };
}
