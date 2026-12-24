/* 에이전트 상태 규칙. herdr-statusboard의 mods/statusboard-agents와 mods/agent-board가 쓰는
   순서, 이름, 칸 나누기를 그대로 따른다. 화면이나 저장소를 부르지 않는다. */

export const STATUS_LABEL = {
  blocked: "확인 필요",
  working: "작업 중",
  done: "완료",
  idle: "대기",
};

const TABLE_RANK = { blocked: 4, working: 3, done: 2, idle: 1 };

export const LANES = [
  { id: "mine", title: "내 차례", empty: "지금 확인할 에이전트가 없습니다." },
  { id: "working", title: "작업 중", empty: "작업 중인 에이전트가 없습니다." },
  { id: "idle", title: "쉬는 중", empty: "쉬는 에이전트가 없습니다." },
];

export function countByStatus(agents) {
  const counts = { blocked: 0, working: 0, done: 0, idle: 0 };
  for (const agent of agents) counts[agent.status] += 1;
  return counts;
}

/** 관제 표에 보일 순서. 급한 상태가 먼저이고, 같은 상태에서는 방금 바뀐 것이 먼저다. */
export function arrange(agents, { groupBySpace = false, onlyActive = false } = {}) {
  const shown = onlyActive ? agents.filter((a) => a.status !== "idle") : [...agents];
  return shown.sort((x, y) =>
    (groupBySpace ? x.space.localeCompare(y.space, "ko") : 0) ||
    TABLE_RANK[y.status] - TABLE_RANK[x.status] ||
    x.minutes - y.minutes);
}

/** 에이전트 보드에서 들어갈 칸. 쉬고 있어도 질문을 남겼으면 사람이 답할 차례다. */
export function laneOf(agent) {
  if (agent.status === "working") return "working";
  if (agent.status === "idle" && !agent.question) return "idle";
  return "mine";
}

export function cardLabel(agent) {
  if (agent.status === "done") return "완료 · 안 봄";
  if (agent.status === "idle") return agent.question ? "답 기다림" : "쉬는 중";
  return STATUS_LABEL[agent.status];
}

export const canInterrupt = (agent) => agent.status === "working" || agent.status === "blocked";

const change = (agents, id, patch) =>
  agents.map((agent) => (agent.id === id ? { ...agent, ...patch(agent) } : agent));

/** 메시지를 보낸 뒤의 목록. 메시지를 받은 에이전트는 다시 일을 시작한다. */
export function sendMessage(agents, id, text) {
  const message = text.trim();
  if (!message) return agents;
  return change(agents, id, (agent) => ({
    status: "working",
    minutes: 0,
    question: "",
    request: message,
    doing: "받은 지시를 확인하고 있습니다",
    lines: [...agent.lines, { from: "me", text: message }, { from: "note", text: "예시 응답: 지시를 확인하고 작업을 시작합니다." }],
  }));
}

export function interrupt(agents, id) {
  return change(agents, id, (agent) => (canInterrupt(agent)
    ? {
        status: "idle",
        minutes: 0,
        question: "",
        doing: "사용자가 중단했습니다",
        lines: [...agent.lines, { from: "note", text: "사용자가 중단했습니다." }],
      }
    : {}));
}

/** 완료된 에이전트의 화면을 열어 보면 "안 봄" 표시가 풀린다. */
export function markSeen(agents, id) {
  return change(agents, id, (agent) => (agent.status === "done" ? { status: "idle" } : {}));
}

export function shortDuration(minutes) {
  if (minutes < 1) return "<1m";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

export function koreanDuration(minutes) {
  if (minutes < 1) return "방금";
  if (minutes < 60) return `${minutes}분`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}시간` : `${Math.floor(hours / 24)}일`;
}
