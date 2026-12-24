/* 데모용 예시 데이터. 설명을 위해 지어낸 이름과 값이며 실제 계정, 작업, 서버가 아니다. */

export const AGENTS = [
  {
    id: "web-1", space: "shop-web", tab: "결제", tool: "Claude Code", status: "blocked", minutes: 2,
    goal: "결제 실패 재시도 구현", doing: "Bash 실행 승인 대기: npm run db:migrate", source: "에이전트 보고", question: "",
    request: "결제가 실패하면 세 번까지 다시 시도해 줘",
    lines: [
      { from: "me", text: "결제가 실패하면 세 번까지 다시 시도해 줘" },
      { from: "agent", text: "재시도 횟수를 저장할 열이 필요해 마이그레이션 파일을 만들었습니다." },
      { from: "agent", text: "명령을 실행할까요?  npm run db:migrate" },
      { from: "agent", text: "1. 예   2. 아니요" },
    ],
  },
  {
    id: "web-2", space: "shop-web", tab: "E2E", tool: "Claude Code", status: "working", minutes: 11,
    goal: "결제 E2E 테스트 안정화", doing: "[2/4] 재시도 원인 확인 · npx playwright test checkout.spec.ts", source: "화면 추정", question: "",
    request: "가끔 실패하는 결제 테스트를 고쳐 줘",
    lines: [
      { from: "me", text: "가끔 실패하는 결제 테스트를 고쳐 줘" },
      { from: "agent", text: "4단계 중 2단계: 재시도 원인 확인" },
      { from: "agent", text: "npx playwright test checkout.spec.ts" },
      { from: "agent", text: "3번째 실행에서 버튼이 늦게 활성화되는 것을 확인했습니다." },
    ],
  },
  {
    id: "api-1", space: "shop-api", tab: "주문", tool: "Codex", status: "working", minutes: 6,
    goal: "주문 모듈 분리", doing: "cargo test --workspace", source: "화면 추정", question: "",
    request: "주문 코드를 별도 크레이트로 옮겨 줘",
    lines: [
      { from: "me", text: "주문 코드를 별도 크레이트로 옮겨 줘" },
      { from: "agent", text: "orders 크레이트를 만들고 호출하는 코드 12곳을 바꿨습니다." },
      { from: "agent", text: "cargo test --workspace" },
      { from: "agent", text: "running 63 tests" },
    ],
  },
  {
    id: "docs-1", space: "shop-docs", tab: "설정 문서", tool: "Claude Code", status: "done", minutes: 3,
    goal: "설정 문서 정리", doing: "설정 표 두 곳을 고치고 끊어진 링크 세 개를 바로잡았습니다.", source: "브리핑", question: "",
    request: "설정 문서에서 틀린 곳을 고쳐 줘",
    lines: [
      { from: "me", text: "설정 문서에서 틀린 곳을 고쳐 줘" },
      { from: "agent", text: "설정 표 두 곳을 고치고 끊어진 링크 세 개를 바로잡았습니다." },
      { from: "agent", text: "바꾼 파일: docs/config.md, docs/install.md" },
    ],
  },
  {
    id: "ops-1", space: "infra", tab: "비용", tool: "AGY", status: "idle", minutes: 18,
    goal: "스테이징 비용 점검", doing: "스테이징 서버 두 대 중 한 대는 일주일 동안 요청이 없었습니다.", source: "브리핑",
    question: "스테이징 서버를 한 대로 줄일까요?", request: "스테이징에서 줄일 수 있는 비용을 찾아 줘",
    lines: [
      { from: "me", text: "스테이징에서 줄일 수 있는 비용을 찾아 줘" },
      { from: "agent", text: "스테이징 서버 두 대 중 한 대는 일주일 동안 요청이 없었습니다." },
      { from: "agent", text: "스테이징 서버를 한 대로 줄일까요?" },
    ],
  },
  {
    id: "data-1", space: "report", tab: "주간 지표", tool: "Kiro", status: "idle", minutes: 74,
    goal: "주간 지표 집계", doing: "이번 주 집계를 reports 폴더에 저장했습니다.", source: "브리핑", question: "",
    request: "주간 지표를 집계해 줘",
    lines: [
      { from: "me", text: "주간 지표를 집계해 줘" },
      { from: "agent", text: "이번 주 집계를 reports 폴더에 저장했습니다." },
    ],
  },
];

export const QUOTA = [
  { tool: "Claude Code", account: "work (Max)", active: true, windows: [{ label: "5h", used: 42, reset: "17:00" }, { label: "주간", used: 68, reset: "12/27 09:00" }] },
  { tool: "Codex", account: "team (Pro)", active: true, windows: [{ label: "5h", used: 91, reset: "15:20" }, { label: "주간", used: 57, reset: "12/28 11:00" }] },
  { tool: "AGY", account: "default", active: true, windows: [{ label: "5h", used: 18, reset: "18:10" }, { label: "주간", used: 33, reset: "12/29 08:00" }] },
  { tool: "Kiro", account: "default", active: true, windows: [{ label: "월간", used: 74, reset: "01/01 09:00" }] },
];

export const ENVIRONMENT = {
  checks: [
    { section: "로컬", name: "디스크", ok: true, line: "212Gi 남음", at: "14:20 확인" },
    { section: "로컬", name: "Docker", ok: true, line: "컨테이너 4개" },
    { section: "사내", name: "VPN", ok: true, line: "연결됨" },
    { section: "사내", name: "DB", ok: false, line: "시간 초과 (15초)" },
  ],
  ports: [{ port: "3000", open: true }, { port: "5173", open: true }, { port: "8080", open: false }],
  services: [
    { address: "http://localhost:3000", label: "Shop Web", place: "node · ~/shop-web", http: true },
    { address: "http://localhost:5173", label: "shop-docs", place: "node · ~/shop-docs", http: true },
    { address: ":5432", label: "postgres", place: "", http: false },
  ],
  http: [
    { group: "staging", name: "web", ok: true },
    { group: "staging", name: "api", ok: false, why: "503" },
    { group: "운영", name: "web", ok: true },
    { group: "운영", name: "api", ok: true },
  ],
  jenkins: [
    { name: "shop-web", number: 482, state: "run", result: "진행 중", at: "12-24 14:18" },
    { name: "shop-api", number: 731, state: "ok", result: "SUCCESS", at: "12-24 13:02" },
  ],
};

export const FACTORY = {
  status: "공장 가동", lanes: "2/3", next: "14:30", feed: "14:21",
  alerts: [{ text: "레인 2가 40분째 같은 단계에 있습니다", ago: "12분 전" }],
  turns: [
    { title: "내 차례", level: "warn", rows: [{ key: "SHOP-214", chip: "승인", service: "shop-web", detail: "→ 배포 승인", ago: "4분 전" }] },
    { title: "에이전트 작업 중", level: "ok", rows: [
      { key: "SHOP-220", chip: "구현", service: "shop-api", detail: "→ 테스트", ago: "6분 전" },
      { key: "SHOP-223", chip: "검토", service: "shop-web", detail: "→ 수정", ago: "9분 전" },
    ] },
  ],
  runs: [
    { ok: true, at: "12-24 14:02", key: "SHOP-219", label: "검토" },
    { ok: false, at: "12-24 13:40", key: "SHOP-211", label: "구현" },
  ],
  schedule: { total: 5, problem: "weekly-report 실패", at: "12-24 09:00" },
};

export const DECISIONS = [
  {
    key: "d1", kind: "awaiting_approval", ticket: "SHOP-214", ago: "4분 전",
    headline: "결제 재시도 변경을 스테이징에 배포할까요?",
    context: "단위 테스트 48개와 결제 E2E 테스트 6개가 통과했습니다. 데이터베이스에 열 하나를 추가합니다.",
    choices: [
      { label: "1) 스테이징에 배포", answer: "스테이징에 배포해 주세요.", recommended: true },
      { label: "2) 내일 오전에 배포", answer: "내일 오전 10시에 스테이징에 배포해 주세요." },
      { label: "3) 보류", answer: "보류" },
    ],
  },
  {
    key: "d2", kind: "needs_input", ticket: "SHOP-220", ago: "18분 전",
    headline: "주문 취소 기한을 어디에서 읽을까요?",
    context: "지금은 코드에 30분으로 적혀 있고, 설정 표에도 같은 이름의 값이 있습니다.",
    choices: [
      { label: "1) 설정 표의 값", answer: "설정 표의 값을 사용해 주세요." },
      { label: "2) 코드에 적힌 30분", answer: "코드에 적힌 30분을 유지해 주세요." },
    ],
  },
  {
    key: "d3", kind: "recheck", ticket: "#31", ago: "1시간 전",
    headline: "주간 보고 예약이 두 번 실패했습니다. 다시 실행할까요?",
    context: "마지막 오류는 '보고서 폴더에 쓸 수 없음'이었습니다. 폴더 권한은 그 뒤에 바뀌었습니다.",
    choices: [
      { label: "다시 실행", answer: "다시 실행해 주세요.", recommended: true },
      { label: "이번 주는 건너뛰기", answer: "이번 주는 건너뛰어 주세요." },
    ],
  },
];

export const SNIPPETS = [
  { id: "s1", title: "진행 상황 요약", text: "지금까지 진행 상황을 세 줄로 요약해 줘", count: 21, source: "auto", pinned: true },
  { id: "s2", title: "권장대로 진행", text: "권장대로 진행해 줘", count: 12, source: "auto", pinned: false },
  { id: "s3", title: "이어서 작업", text: "하던 작업을 이어서 진행해 줘", count: 8, source: "auto", pinned: false },
  { id: "s4", title: "마지막 검토", text: "변경 사항을 비판적으로 검토하고 문제를 고쳐 줘", count: 0, source: "custom", pinned: false },
];

/* Analyze가 읽는 예시 프롬프트 기록. */
const times = (count, text) => Array.from({ length: count }, () => text);
export const PROMPT_HISTORY = [
  ...times(24, "지금까지 진행 상황을 세 줄로 요약해 줘"),
  ...times(13, "권장대로 진행해 줘"),
  ...times(9, "하던 작업을 이어서 진행해 줘"),
  ...times(6, "고치기 전에 실패하는 테스트부터 추가해 줘"),
  ...times(4, "커밋하고 브랜치를 푸시해 줘"),
  "SHOP-214 로그를 확인해 줘",
  "README의 오타를 고쳐 줘",
];

/* 패널의 모델 목록(snippets/mods/prompt-snippets/main.js)과 같은 이름을 쓴다. */
export const MODELS = [
  { id: "haiku", label: "Claude Haiku" },
  { id: "terra", label: "Codex Terra" },
  { id: "astra", label: "Codex Astra" },
  { id: "hydrogen", label: "AGY Hydrogen" },
  { id: "local", label: "Local" },
];
