/* 상황판 탭: 위쪽 상태판 칸과 아래쪽 에이전트 관제 표. */

import { $, $$, el, redraw } from "../ui/dom.js";
import { STATUS_LABEL, arrange, canInterrupt, countByStatus, interrupt, sendMessage, shortDuration } from "../domain/agents.js";
import { accountLevel, levelOf, shownPercent } from "../domain/quota.js";
import { paneLayout } from "../domain/config.js";
import { ENVIRONMENT, FACTORY, QUOTA } from "./data.js";
import { terminalLines } from "./terminal.js";

const CONFIRM_MS = 4000;

const dot = (level) => el("span", { class: `dot dot--${level}`, "aria-hidden": "true" });
const spoken = (text) => el("span", { class: "sr" }, text);
const pane = (id, title, note, ...body) =>
  el("section", { class: `pane pane--${id}`, "aria-label": title },
    el("h3", { class: "pane__title" }, title, el("span", {}, note)), ...body);
const heading = (text, note) => el("h4", { class: "pane__head" }, text, note && el("span", {}, note));

function environmentPane() {
  const { checks, ports, services, http, jenkins } = ENVIRONMENT;
  const sections = [...new Set(checks.map((check) => check.section))];
  const groups = [...new Set(http.map((item) => item.group))];
  return pane("env", "환경 상태판", "60초마다",
    el("div", { class: "env" },
      el("div", {},
        sections.map((section) => [
          heading(section),
          el("ul", { class: "checks" }, checks.filter((check) => check.section === section).map((check) =>
            el("li", {}, dot(check.ok ? "ok" : "err"), spoken(check.ok ? "정상" : "실패"),
              el("span", { class: "checks__name" }, check.name),
              el("span", { class: check.ok ? "checks__val" : "checks__val is-err" }, check.line),
              check.at && el("span", { class: "checks__at" }, check.at)))),
        ]),
        heading("포트", "초록 = 열림"),
        el("p", { class: "ports" }, ports.map(({ port, open }) =>
          el("span", { class: open ? "is-open" : "" }, port, spoken(open ? " 열림" : " 닫힘"))))),
      el("div", {},
        heading("로컬 서비스", `포트 ${services.length}개`),
        el("ul", { class: "services" }, services.map((service) =>
          el("li", {}, dot(service.http ? "ok" : "off"),
            el("span", { class: service.http ? "services__url" : "services__url is-off" }, service.address),
            el("span", {}, service.label),
            el("span", { class: "services__place" }, service.place)))),
        heading("서비스 헬스"),
        el("ul", { class: "health" }, groups.map((group) =>
          el("li", {}, el("span", { class: "health__group" }, group),
            http.filter((item) => item.group === group).map((item) =>
              el("span", { class: item.ok ? "" : "is-err" }, dot(item.ok ? "ok" : "err"), item.name, item.ok ? spoken(" 정상") : ` ${item.why}`))))),
        heading("배포 현황", "Jenkins 최근 실행 1건"),
        el("ul", { class: "runs" }, jenkins.map((job) =>
          el("li", {}, dot(job.state === "ok" ? "ok" : "warn"), el("span", {}, job.name),
            el("span", {}, `#${job.number}`), el("span", {}, job.result), el("span", { class: "runs__at" }, job.at)))))));
}

function quotaPane(metric, setMetric) {
  const option = (id, label) =>
    el("button", { type: "button", "data-key": `metric-${id}`, "aria-pressed": String(metric === id), onclick: () => setMetric(id) }, label);
  return pane("quota", "구독 한도", "30분마다",
    el("div", { class: "seg", role: "group", "aria-label": "한도 표시 방식" }, option("used", "사용률"), option("remaining", "남은 한도")),
    el("ul", { class: "quota" }, QUOTA.map((account) =>
      el("li", {},
        el("p", { class: "quota__who" }, dot(accountLevel(account.windows)), el("b", {}, account.tool), ` ${account.account} `, el("span", { class: "quota__active" }, "[활성]")),
        el("div", { class: "quota__windows" }, account.windows.map((window) => {
          const shown = shownPercent(window.used, metric);
          return el("div", { class: `gauge gauge--${levelOf(window.used)}` },
            el("span", {}, window.label), el("b", {}, `${shown}%`), el("span", { class: "gauge__reset" }, window.reset),
            el("i", { style: `--fill:${shown}%`, "aria-hidden": "true" }));
        }))))));
}

function factoryPane() {
  const { status, lanes, next, feed, alerts, turns, runs, schedule } = FACTORY;
  return pane("factory", "공장 상황판", "15초마다",
    el("p", { class: "factory__status" }, dot("ok"), el("b", {}, status), ` 레인 ${lanes} · 다음 tick ${next} · 피드 ${feed}`),
    alerts.map((alert) => el("p", { class: "factory__alert" }, "! ", alert.text, el("span", {}, ` · ${alert.ago}`))),
    turns.map((turn) => [
      el("h4", { class: `pane__head lv-${turn.level}` }, `${turn.title} ${turn.rows.length}`),
      el("ul", { class: "tickets" }, turn.rows.map((row) =>
        el("li", {}, el("span", {}, row.key), el("span", {}, row.chip), el("span", {}, row.service), el("span", {}, row.detail), el("span", { class: "tickets__ago" }, row.ago)))),
    ]),
    heading(`최근 실행 ${runs.length}건`),
    el("ul", { class: "runs" }, runs.map((run) =>
      el("li", {}, dot(run.ok ? "ok" : "err"), spoken(run.ok ? "성공" : "실패"), el("span", {}, run.key), el("span", {}, run.label), el("span", { class: "runs__at" }, run.at)))),
    heading(`예약 ${schedule.total}개`, "문제 1건"),
    el("p", { class: "factory__schedule" }, dot("err"), `${schedule.problem} `, el("span", {}, schedule.at)));
}

export function setupBoard({ store, say, openTerminal, openPeek }) {
  const root = $("#board-top");
  const rows = $("#agent-rows");
  const bar = $("#agent-bar");
  const drafts = {};
  let confirmTimer;

  const ui = (patch) => store.set((state) => ({ board: { ...state.board, ...patch } }));

  function closeConfirm() {
    clearTimeout(confirmTimer);
    ui({ confirming: null });
  }

  function askInterrupt(agent) {
    ui({ confirming: agent.id });
    say(`${agent.goal} 작업을 중단하려면 4초 안에 '중단 확인'을 누르세요.`);
    clearTimeout(confirmTimer);
    confirmTimer = setTimeout(() => ui({ confirming: null }), CONFIRM_MS);
  }

  function drawer(agent, confirming) {
    const send = (event) => {
      event.preventDefault();
      const text = (drafts[agent.id] ?? "").trim();
      if (!text) return say("보낼 메시지를 먼저 적어 주세요.");
      delete drafts[agent.id];
      store.set((state) => ({ agents: sendMessage(state.agents, agent.id, text) }));
      say(`${agent.space} · ${agent.tab}에 메시지를 보냈습니다. 상태가 작업 중으로 바뀌었습니다.`);
    };
    return el("div", { class: "drawer", id: `drawer-${agent.id}` },
      el("div", { class: "drawer__head" },
        el("p", {}, "최근 출력"),
        canInterrupt(agent) && (confirming
          ? [
              el("button", { type: "button", class: "chip chip--danger", "data-key": "stop", onclick: () => {
                clearTimeout(confirmTimer);
                store.set((state) => ({ agents: interrupt(state.agents, agent.id), board: { ...state.board, confirming: null } }));
                say(`${agent.goal} 작업을 중단했습니다.`);
              } }, "중단 확인"),
              el("button", { type: "button", class: "chip", "data-key": "stop-cancel", onclick: closeConfirm }, "취소"),
            ]
          : el("button", { type: "button", class: "chip chip--stop", "data-key": "stop", onclick: () => askInterrupt(agent) }, "중단"))),
      el("ol", { class: "lines" }, terminalLines(agent.lines.slice(-6))),
      el("form", { class: "drawer__reply", onsubmit: send },
        el("input", {
          type: "text", "data-key": `reply-${agent.id}`, autocomplete: "off", maxlength: "300", value: drafts[agent.id] ?? "",
          "aria-label": `${agent.goal} 에이전트에 보낼 메시지`, placeholder: "이 에이전트에 바로 지시·답장 보내기 (Enter)…",
          oninput: (event) => { drafts[agent.id] = event.target.value; },
        }),
        el("button", { type: "submit", class: "chip chip--light" }, "전송")));
  }

  function agentRow(agent, { openId, confirming }) {
    const open = openId === agent.id;
    return el("li", { class: `agent agent--${agent.status}${open ? " is-open" : ""}` },
      el("div", { class: "agent__row", onclick: (event) => { if (!event.target.closest("button")) openTerminal(agent.id); } },
        el("span", { class: `state state--${agent.status}` }, STATUS_LABEL[agent.status]),
        el("span", { class: "agent__where" }, `${agent.space} · ${agent.tab}`),
        el("span", { class: "agent__tool" }, agent.tool),
        el("p", { class: "agent__goal" }, el("b", {}, agent.goal), el("span", {}, agent.doing)),
        el("span", { class: "agent__time" }, shortDuration(agent.minutes)),
        el("div", { class: "agent__acts" },
          el("button", { type: "button", class: "chip", "aria-label": `${agent.goal}: 터미널로 이동`, onclick: () => openTerminal(agent.id) }, "이동 ↗"),
          el("button", { type: "button", class: "chip", "aria-label": `${agent.goal}: 화면 엿보기`, onclick: () => openPeek(agent.id) }, "엿보기"),
          el("button", {
            type: "button", class: "chip", "data-key": `control-${agent.id}`, "aria-expanded": String(open), "aria-label": `${agent.goal}: 제어`,
            onclick: () => { clearTimeout(confirmTimer); ui({ openId: open ? null : agent.id, confirming: null }); },
          }, open ? "접기 ▴" : "제어 ▾"))),
      open && drawer(agent, confirming === agent.id));
  }

  function toolbar(agents, { groupBySpace, onlyActive }) {
    const counts = countByStatus(agents);
    return [
      el("h3", {}, "에이전트 관제"),
      el("p", { class: "counts" }, Object.entries(counts)
        .filter(([status, count]) => count || status === "working" || status === "idle")
        .map(([status, count]) => el("span", { class: `count count--${status}` }, `${STATUS_LABEL[status]} ${count}`))),
      el("button", { type: "button", class: "chip", "data-key": "sort", onclick: () => ui({ groupBySpace: !groupBySpace }) }, groupBySpace ? "스페이스순" : "우선순위순"),
      el("button", { type: "button", class: "chip", "data-key": "filter", "aria-pressed": String(onlyActive), onclick: () => ui({ onlyActive: !onlyActive }) }, onlyActive ? "활성만" : "전체 표시"),
    ];
  }

  store.subscribe(({ agents, board }) => {
    const layout = paneLayout({ factory: board.factory, quota: "side", bottom: "agents" });
    const setMetric = (metric) => {
      ui({ metric });
      say(metric === "used" ? "사용률로 표시합니다." : "남은 한도로 표시합니다. 색은 계속 사용률을 기준으로 정합니다.");
    };
    const draw = { factory: factoryPane, env: environmentPane, quota: () => quotaPane(board.metric, setMetric) };
    if (root.dataset.shown !== `${board.factory}-${board.metric}`) {
      root.dataset.shown = `${board.factory}-${board.metric}`;
      root.className = `board__top board__top--${layout.top.length}`;
      redraw(root, layout.top.map((id) => draw[id]()));
    }
    for (const button of $$("[data-factory]")) button.setAttribute("aria-pressed", String((button.dataset.factory === "on") === board.factory));

    redraw(bar, toolbar(agents, board));
    const shown = arrange(agents, board);
    redraw(rows, shown.length
      ? shown.map((agent) => agentRow(agent, board))
      : el("li", { class: "agents__empty" }, "현재 작업 중이거나 확인이 필요한 에이전트가 없습니다."));
  });

  for (const button of $$("[data-factory]")) {
    button.addEventListener("click", () => {
      const on = button.dataset.factory === "on";
      ui({ factory: on });
      say(on ? "공장은 티켓을 에이전트에게 자동으로 맡기는 별도 프로그램입니다. 연결하면 공장 상황판이 메인 창이 되고, 연결하지 않아도 나머지 기능은 그대로 씁니다." : "처음 설치했을 때의 배치입니다. 환경 상태판이 메인 창입니다.");
    });
  }
}
