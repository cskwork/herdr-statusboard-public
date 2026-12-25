/* 설정 만들기의 규칙: 초안의 모양, 검사, 설정 파일 글 만들기, 화면 배치.
   판정은 v0.14.0의 src/envboard.rs, src/quota/mod.rs, src/main.rs를 따른다. */

import { bash32Problem } from "./bash32.js";

export const DRAFT_VERSION = 1;

/* 프로그램이 값을 받지 못했을 때 쓰는 기본값. */
export const PROGRAM_DEFAULTS = {
  SPACE_NAME: "상황판",
  TOP_PX: "300",
  MAIN_PX: "120",
  BOTTOM_PANE: "agents",
  INTERVAL: "60",
  CHECK_TIMEOUT: "15",
  QUOTA_PANE: "side",
  QUOTA_INTERVAL: "1800",
  QUOTA_ACCOUNTS: "ok",
  QUOTA_METRIC: "used",
  FACTORY_INTERVAL: "15",
};

export const PROVIDERS = [
  { id: "claude", label: "Claude Code" },
  { id: "codex", label: "Codex" },
  { id: "agy", label: "AGY" },
  { id: "kiro", label: "Kiro" },
];

const CHOICES = {
  os: ["mac", "windows"],
  bottom: ["agents", "shell", "none"],
  quota: ["auto", "pick", "off"],
  quotaPane: ["side", "inline"],
  accounts: ["ok", "active", "all"],
  metric: ["used", "remaining"],
};

/* 사람마다 다른 값이 하나 들어가는 점검은 그 값만 따로 적게 한다. command는 [값의 앞, 값의 뒤]이다. */
const FOLDER = { label: "폴더 위치", example: "~/projects/shop-web", hint: "변경 사항이 남아 있는지 확인할 Git 저장소입니다." };
const HOST = { label: "서버 주소", example: "db.internal.example", hint: "443 포트에 연결되는지 확인합니다. 다른 포트면 아래 명령에서 443을 바꾸세요." };

/* git이 실패해도 빨강이 되게 결과를 먼저 받는다. */
const GIT_ENDING = `" && s=$(git status --porcelain) && test -z "$s" && echo "변경 없음"`;

/* 바로 넣을 수 있는 점검. 첫 두 개씩은 examples/minimal.conf와 windows.conf에 있는 명령이다. */
export const COMMAND_TEMPLATES = {
  mac: [
    { label: "디스크", section: "로컬", name: "디스크", every: "300", command: `df -h / | awk 'NR==2 {print $4 " 남음"; exit ($5+0 > 90)}'` },
    { label: "Docker", section: "로컬", name: "Docker", every: "60", command: `ids=$(docker ps -q) && echo "컨테이너 $(printf '%s' "$ids" | grep -c .)개"` },
    { label: "Git 작업 폴더", section: "로컬", name: "Git", every: "300", fill: FOLDER, command: [`cd "`, GIT_ENDING] },
    { label: "서버 접속", section: "사내", name: "VPN", every: "60", fill: HOST, command: ["nc -z -G 3 ", ` 443 && echo "연결됨"`] },
  ],
  windows: [
    { label: "디스크", section: "로컬", name: "디스크", every: "300", command: `$d = Get-PSDrive C; $free = [math]::Round($d.Free / 1GB); "$free GB 남음"; if ($d.Free / ($d.Used + $d.Free) -lt 0.1) { exit 1 }` },
    { label: "Git", section: "로컬", name: "Git", every: "3600", command: "git --version" },
    { label: "서버 접속", section: "사내", name: "VPN", every: "60", fill: HOST, command: ["if (Test-NetConnection ", ` -Port 443 -InformationLevel Quiet) { "연결됨" } else { "연결 안 됨"; exit 1 }`] },
  ],
};

export const EMPTY_ROW = {
  commands: { section: "로컬", name: "", every: "60", command: "" },
  http: { group: "web", name: "", url: "", want: "" },
  jenkins: { context: "", name: "" },
};

const row = ({ section, name, every, command }) => ({ section, name, every, command: [command].flat().join("") });

/* 예전 사이트가 명령 안에 넣던 예시 값. 저장해 둔 초안에 남아 있을 수 있다. */
const OLD_EXAMPLE = /^\$HOME\/내-프로젝트$|^내부-서버-주소$/;
const OLD_EXAMPLE_INSIDE = /내-프로젝트|내부-서버-주소/;
/* 틀을 고쳐서 따로 적는 칸이 없어진 뒤에도, 폴더나 주소가 빈 채로 남은 명령을 찾는다. */
const EMPTY_TARGET = /^cd ""|^nc -z -G \d+ +(?:\d+(?:\s|$)|&&)|Test-NetConnection +-Port/;
/* 예전 사이트가 넣던 Git 점검의 끝. 저장소가 아닌 폴더에서도 초록이 되므로 초안을 되살릴 때 새 명령으로 바꾼다. */
const OLD_GIT_ENDING = '" && test -z "$(git status --porcelain)" && echo "변경 없음"';

const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/* 틀의 앞과 뒤 사이가 값이다. 안내대로 443을 다른 포트로 바꿔도 같은 틀로 본다. */
const shapeOf = ([before, after]) => new RegExp(`^${escaped(before)}(.*)(${escaped(after).replace("443", "\\d+")})$`, "s");

/** 따로 적는 칸이 있는 점검이면 { label, example, hint, value, set }을, 아니면 null을 돌려준다.
    값은 명령 글에서 읽으므로 초안에 따로 저장하지 않는다. 집 폴더는 화면에서 ~로 보여 준다. */
export function fillOf(os, command) {
  for (const template of COMMAND_TEMPLATES[os]) {
    if (!template.fill) continue;
    const [before] = template.command;
    const [, inside, after] = command.match(shapeOf(template.command)) ?? [];
    if (inside === undefined) continue;
    const value = OLD_EXAMPLE.test(inside) ? "" : template.fill === FOLDER ? inside.replace(/^\$HOME(?=\/|$)/, "~") : inside;
    const set = (text) => before + (template.fill === FOLDER ? text.trimStart().replace(/^~(?=\/|$)/, "$HOME") : text.trim()) + after;
    return { ...template.fill, value, set };
  }
  return null;
}

function fillProblem({ label, value }) {
  const text = value.trim();
  if (!text) return `${withParticle(label, "을", "를")} 적어 주세요.`;
  if (label === FOLDER.label) {
    if (!/^(?:~(?:\/|$)|\/)/.test(text)) return "~/ 또는 /로 시작하는 위치를 적어 주세요.";
    if (value !== value.trimEnd()) return "폴더 위치 끝에 있는 공백을 지워 주세요.";
    if (/["`\\$|]/.test(text)) return "폴더 위치에는 따옴표, 달러 기호, 역슬래시, '|'를 쓸 수 없습니다.";
  } else if (/^[^:]+:\d+$/.test(text)) {
    return "포트 번호는 빼고 서버 이름이나 IP 주소만 적어 주세요. 포트는 아래 명령에서 바꿉니다.";
  } else if (!/^[\p{L}\p{N}](?:[\p{L}\p{N}._:-]*[\p{L}\p{N}])?$/u.test(text)) {
    return "https:// 없이 서버 이름이나 IP 주소만 적어 주세요.";
  }
  return "";
}

export function newDraft(os = "mac") {
  return {
    version: DRAFT_VERSION,
    os,
    space: PROGRAM_DEFAULTS.SPACE_NAME,
    bottom: "agents",
    topPx: PROGRAM_DEFAULTS.TOP_PX,
    mainPx: PROGRAM_DEFAULTS.MAIN_PX,
    interval: PROGRAM_DEFAULTS.INTERVAL,
    commands: COMMAND_TEMPLATES[os].slice(0, 2).map(row),
    http: [{ group: "web", name: "example", url: "https://example.com/", want: "Example Domain" }],
    ports: "3000 5173 8080",
    localServices: true, // macOS에서만 쓴다. Windows 설정에는 적지 않는다.
    jenkins: [],
    quota: "auto",
    providers: ["claude", "codex"],
    quotaPane: "side",
    quotaMinutes: "30",
    accounts: "ok",
    metric: "used",
    factoryFeed: "",
    schedCmd: "",
  };
}

export const templateRow = (os, index) => row(COMMAND_TEMPLATES[os][index]);

/** 운영체제를 바꾼다. 손대지 않은 예시 점검만 새 운영체제의 예시로 바꾸고, 직접 쓴 점검은 남긴다. */
export function switchOs(draft, os) {
  if (draft.os === os) return draft;
  const examples = newDraft(draft.os);
  const same = JSON.stringify(draft.commands) === JSON.stringify(examples.commands);
  return { ...draft, os, commands: same ? newDraft(os).commands : draft.commands };
}

/** 처음 상태로 되돌린다. 이미 처음 상태면 앞서 치워 둔 초안을 그대로 지켜, 두 번 눌러도 되돌릴 수 있다. */
export function resetDraft(draft, discarded = null) {
  const fresh = newDraft(draft.os);
  const untouched = JSON.stringify(draft) === JSON.stringify(fresh);
  return { draft: fresh, discarded: untouched ? discarded : draft };
}

/** 받침에 맞는 조사를 붙인다. */
export function withParticle(word, afterConsonant, afterVowel) {
  const code = word.charCodeAt(word.length - 1) - 0xac00;
  const closed = code >= 0 && code < 11172 && code % 28 !== 0;
  return word + (closed ? afterConsonant : afterVowel);
}

const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/** 저장해 둔 초안을 읽는다. 모르는 모양의 값은 기본값으로 바꾸고, 읽을 수 없으면 null을 돌려준다. */
export function restoreDraft(json) {
  let saved;
  try {
    saved = JSON.parse(json);
  } catch {
    return null;
  }
  if (!isRecord(saved) || saved.version !== DRAFT_VERSION) return null;
  const base = newDraft(CHOICES.os.includes(saved.os) ? saved.os : "mac");
  const draft = {};
  for (const [key, fallback] of Object.entries(base)) {
    const value = saved[key];
    if (key in EMPTY_ROW) {
      draft[key] = Array.isArray(value)
        ? value.filter(isRecord).map((item) => Object.fromEntries(
            Object.keys(EMPTY_ROW[key]).map((field) => [field, typeof item[field] === "string" ? item[field] : ""])))
        : fallback;
    } else if (key === "providers") {
      draft[key] = Array.isArray(value) ? PROVIDERS.map((p) => p.id).filter((id) => value.includes(id)) : fallback;
    } else if (key in CHOICES) draft[key] = CHOICES[key].includes(value) ? value : fallback;
    else draft[key] = typeof value === typeof fallback ? value : fallback;
  }
  for (const item of draft.commands) item.command = item.command.replace(OLD_GIT_ENDING, () => GIT_ENDING);
  return draft;
}

const isPositive = (text) => /^\d+$/.test(text) && Number(text) >= 1 && Number.isSafeInteger(Number(text));
const SECRET = /(?:passw(?:or)?d|token|secret|api[_-]?key)\s*[=:]\s*["']?[^\s"'$]|authorization:\s*(?:bearer|basic)\s+[^\s"'$]/i;
const URL_LOGIN = /\/\/[^/\s@]+:[^/\s@]+@/;

/** [{ path, level: "error" | "warn", message }]. path는 화면의 입력란 이름과 같다. */
export function validate(draft) {
  const found = [];
  const error = (path, message) => found.push({ path, level: "error", message });
  const warn = (path, message) => found.push({ path, level: "warn", message });

  const field = (path, value, label, { required = false, bars = false, first = false } = {}) => {
    const text = value.trim();
    if (required && !text) error(path, `${withParticle(label, "을", "를")} 적어 주세요.`);
    else if (/[\r\n]/.test(value)) error(path, `${label}에는 줄바꿈을 쓸 수 없습니다.`);
    else if (!bars && text.includes("|")) error(path, `${label}에는 구분 기호인 '|'를 쓸 수 없습니다.`);
    else if (first && text.startsWith("#")) error(path, `${withParticle(label, "이", "가")} '#'으로 시작하면 프로그램이 이 줄을 주석으로 보고 건너뜁니다.`);
    else return true;
    return false;
  };
  const readableByBash = (path, line) => {
    if (draft.os !== "mac") return;
    const problem = bash32Problem(line);
    if (problem) error(path, `${problem}. macOS 기본 bash 3.2가 설정 파일을 읽지 못하거나 다르게 읽으므로 고쳐 적어 주세요.`);
  };
  const positive = (path, value, label) => {
    if (!isPositive(value.trim())) error(path, `${withParticle(label, "은", "는")} 1 이상의 정수여야 합니다.`);
  };
  const pixels = (path, value, label) => {
    if (!/^0+$/.test(value.trim()) && !isPositive(value.trim())) error(path, `${withParticle(label, "은", "는")} 0 이상의 정수여야 합니다.`);
  };

  field("space", draft.space, "공간 이름", { required: true, bars: true });
  field("factoryFeed", draft.factoryFeed, "공장 피드 경로", { bars: true });
  field("schedCmd", draft.schedCmd, "예약 명령 경로", { bars: true });
  pixels("topPx", draft.topPx, "위쪽 높이 조정값");
  pixels("mainPx", draft.mainPx, "메인 창 너비 조정값");
  positive("interval", draft.interval, "갱신 주기");

  draft.commands.forEach((item, i) => {
    const at = `commands.${i}`;
    const ok = [
      field(`${at}.section`, item.section, "섹션", { required: true, first: true }),
      field(`${at}.name`, item.name, "이름", { required: true }),
      field(`${at}.command`, item.command, "명령", { required: true, bars: true }),
    ].every(Boolean);
    if (item.every.trim()) positive(`${at}.every`, item.every, "주기");
    const fill = fillOf(draft.os, item.command);
    const missing = fill && fillProblem(fill);
    if (missing) return error(`${at}.fill`, missing);
    if (!fill && OLD_EXAMPLE_INSIDE.test(item.command)) error(`${at}.command`, "명령에 예시 이름이 남아 있습니다. 내 폴더나 서버 주소로 바꿔 주세요.");
    else if (!fill && EMPTY_TARGET.test(item.command)) return error(`${at}.command`, "폴더 위치나 서버 주소가 비어 있습니다. 명령 안에 적어 주세요.");
    if (!ok) return;
    readableByBash(`${at}.command`, commandLine(item));
    if (SECRET.test(item.command)) warn(`${at}.command`, "비밀번호나 토큰으로 보이는 값이 있습니다. 설정 파일에 적지 말고 키체인이나 자격 증명 파일에서 읽게 하세요.");
  });

  draft.http.forEach((item, i) => {
    const at = `http.${i}`;
    const ok = [
      field(`${at}.group`, item.group, "그룹", { required: true, first: true }),
      field(`${at}.name`, item.name, "이름", { required: true }),
      field(`${at}.url`, item.url, "주소", { required: true }),
      field(`${at}.want`, item.want, "기대 문자열", { bars: true }),
    ].every(Boolean);
    if (!ok) return;
    const url = item.url.trim();
    if (!isHttpUrl(url)) error(`${at}.url`, "http:// 또는 https:// 주소를 적어 주세요.");
    else readableByBash(`${at}.${bash32Problem(url) ? "url" : "want"}`, httpLine(item));
    if (URL_LOGIN.test(url)) warn(`${at}.url`, "주소에 로그인 정보가 들어 있습니다. 설정 파일에는 적지 마세요.");
  });

  for (const port of splitPorts(draft.ports)) {
    if (!isPositive(port) || Number(port) > 65535) error("ports", `포트 번호로 쓸 수 없는 값이 있습니다: '${port}'. 1~65535 사이의 숫자를 공백으로 나눠 적으세요.`);
  }

  draft.jenkins.forEach((item, i) => {
    const at = `jenkins.${i}`;
    const ok = [
      field(`${at}.context`, item.context, "jk 컨텍스트", { required: true, first: true }),
      field(`${at}.name`, item.name, "잡 이름", { required: true }),
    ].every(Boolean);
    if (ok) readableByBash(`${at}.name`, jenkinsLine(item));
  });

  if (draft.quota === "pick" && !draft.providers.length) error("providers", "한도를 볼 도구를 하나 이상 고르거나 '숨기기'를 선택하세요.");
  if (draft.quota !== "off") positive("quotaMinutes", draft.quotaMinutes, "한도 갱신 주기");
  if (draft.schedCmd.trim() && !draft.factoryFeed.trim()) warn("schedCmd", "예약은 공장 상황판에만 표시됩니다. 공장 피드 경로도 적어야 보입니다.");
  if (!draft.commands.length && !draft.http.length && !draft.jenkins.length && !splitPorts(draft.ports).length && !hasServices(draft)) {
    warn("commands", "점검 항목이 없어 환경 상태판이 비어 있게 됩니다.");
  }
  return found;
}

function isHttpUrl(text) {
  try {
    return /^https?:\/\/\S+$/i.test(text) && Boolean(new URL(text).hostname);
  } catch {
    return false;
  }
}

const splitPorts = (text) => text.split(/[\s,]+/).filter(Boolean);
const hasServices = (draft) => draft.os === "mac" && draft.localServices;

const commandLine = (item) => [item.section, item.name, item.every].map((part) => part.trim()).concat(item.command.trim()).join("|");
const httpLine = (item) => [item.group, item.name, item.url, item.want].map((part) => part.trim()).join("|");
const jenkinsLine = (item) => [item.context, item.name].map((part) => part.trim()).join("|");

/** bash와 Windows용 해석기가 같은 값으로 읽는 따옴표를 붙인다. */
export function quote(value) {
  return /["$`\\]/.test(value) ? `'${value.replaceAll("'", "'\\''")}'` : `"${value}"`;
}

const block = (name, lines) => (lines.length ? `${name}=$(cat <<'EOF'\n${lines.join("\n")}\nEOF\n)` : `${name}=""`);

/** `$HOME/`으로 시작하는 경로는 프로그램이 스스로 푸는 `~/`로 적는다. */
const homePath = (text) => text.trim().replace(/^\$(?:HOME|\{HOME\})(?=\/)/, "~");

export function toConfigText(draft) {
  const windows = draft.os === "windows";
  const quotaSeconds = isPositive(draft.quotaMinutes.trim()) ? String(Number(draft.quotaMinutes) * 60) : "";
  const quota = { auto: "auto", pick: draft.providers.join(","), off: "" }[draft.quota];
  const lines = [
    `# herdr-statusboard 설정 (${windows ? "Windows" : "macOS"}, v0.14.0 기준)`,
    "# 비밀번호와 토큰은 여기에 적지 마세요.",
    "",
    "# Herdr 공간",
    `SPACE_NAME=${quote(draft.space.trim())}`,
    'WORK_FOLDER="$HOME"',
    `TOP_PX=${draft.topPx.trim()}`,
    `MAIN_PX=${draft.mainPx.trim()}`,
    `BOTTOM_PANE="${draft.bottom}"`,
    "",
    "# 환경 상태판",
    `INTERVAL=${draft.interval.trim()}`,
    "",
    `# 섹션|이름|주기(초)|${windows ? "PowerShell 명령" : "셸 명령"}`,
    block("COMMAND_CHECKS", draft.commands.map(commandLine)),
    "",
    "# 그룹|이름|URL|기대 문자열",
    block("HTTP_CHECKS", draft.http.map(httpLine)),
    "",
    "# jk 컨텍스트|잡 이름",
    block("JENKINS_JOBS", draft.jenkins.map(jenkinsLine)),
    "",
    `PORTS="${splitPorts(draft.ports).join(" ")}"`,
    ...(windows ? [] : [`LOCAL_SERVICES="${draft.localServices ? "auto" : ""}"`]),
    "",
    "# 구독 한도",
    `QUOTA_PROVIDERS="${quota}"`,
    ...(draft.quota === "off" ? [] : [
      `QUOTA_PANE="${draft.quotaPane}"`,
      `QUOTA_INTERVAL=${quotaSeconds}`,
      `QUOTA_ACCOUNTS="${draft.accounts}"`,
      `QUOTA_METRIC="${draft.metric}"`,
    ]),
    "",
    "# 공장 상황판 (비우면 환경 상태판이 메인 창)",
    `FACTORY_FEED=${quote(homePath(draft.factoryFeed))}`,
    ...(draft.schedCmd.trim() ? [`SCHED_CMD=${quote(homePath(draft.schedCmd))}`] : []),
  ];
  return `${lines.join("\n")}\n`;
}

/** 두 글에서 달라진 줄의 범위 [시작, 끝). after의 줄 번호이고, 줄이 지워지기만 했으면 시작과 끝이 같다. 같으면 null이다. */
export function changedLines(before, after) {
  if (before === after) return null;
  const [old, now] = [before.split("\n"), after.split("\n")];
  let start = 0;
  while (start < old.length && start < now.length && old[start] === now[start]) start += 1;
  let tail = 0;
  while (tail < old.length - start && tail < now.length - start && old.at(-1 - tail) === now.at(-1 - tail)) tail += 1;
  return [start, now.length - tail];
}

/** `up`이 만드는 칸. 위쪽 첫 칸이 메인 창이다. */
export function paneLayout({ factory, quota, bottom }) {
  const top = [];
  if (factory) top.push("factory");
  top.push("env");
  if (quota === "side") top.push("quota");
  return { top, bottom: bottom === "none" ? null : bottom };
}

export const draftLayout = (draft) => paneLayout({
  factory: Boolean(draft.factoryFeed.trim()),
  quota: draft.quota === "off" ? "off" : draft.quotaPane,
  bottom: draft.bottom,
});
