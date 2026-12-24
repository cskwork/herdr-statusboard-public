/* Snippets 목록 규칙. snippets/docs/contract.md의 병합 규칙과 패널 동작을 따른다. */

export const TOP_K = 10;
export const TITLE_LIMIT = 48;
export const TEXT_LIMIT = 320;

const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

export const normalize = (text) => text.trim().replace(/\s+/g, " ").toLowerCase();

/** 검색 결과에도 원래 순번을 남긴다. */
export function search(items, query) {
  const wanted = normalize(query);
  return items
    .map((item, index) => ({ item, rank: index + 1 }))
    .filter(({ item }) => !wanted || normalize(`${item.title} ${item.text}`).includes(wanted));
}

/** 저장할 수 없으면 이유를 돌려주고, 저장할 수 있으면 null을 돌려준다. */
export function problemWith({ title, text }) {
  if (!title.trim()) return "제목을 적어 주세요.";
  if (!text.trim()) return "문구를 적어 주세요.";
  if (title.trim().length > TITLE_LIMIT) return `제목은 ${TITLE_LIMIT}자까지 적을 수 있습니다.`;
  if (text.trim().length > TEXT_LIMIT) return `문구는 ${TEXT_LIMIT}자까지 적을 수 있습니다.`;
  return null;
}

/** 직접 추가한 문구는 목록 끝에 들어간다. */
export const add = (items, { id, title, text, pinned = false }) =>
  [...items, { id, title: title.trim(), text: text.trim(), pinned, source: "custom", count: 0 }];

/** 고친 문구는 직접 추가한 것으로 바뀌고 고정된다. 다시 분석해도 지워지지 않는다. */
export const edit = (items, id, { title, text }) =>
  items.map((item) => (item.id === id ? { ...item, title: title.trim(), text: text.trim(), source: "custom", pinned: true } : item));

export const remove = (items, id) => items.filter((item) => item.id !== id);

export const togglePin = (items, id) =>
  items.map((item) => (item.id === id ? { ...item, pinned: !item.pinned } : item));

/** 기록에서 두 번 이상 나온 문구를 많이 쓴 순서로 모은다. */
export function countRepeats(history) {
  const seen = new Map();
  for (const text of history) {
    const key = normalize(text);
    if (!key) continue;
    const entry = seen.get(key) ?? { text: text.trim(), count: 0 };
    entry.count += 1;
    seen.set(key, entry);
  }
  return [...seen.values()].filter((entry) => entry.count > 1).sort((a, b) => b.count - a.count);
}

/** 고정했거나 직접 추가한 문구는 남기고, 나머지 자리를 새로 찾은 문구로 채운다. */
export function mergeAnalysis(items, candidates, topK = TOP_K) {
  const kept = items.filter((item) => item.pinned || item.source === "custom");
  const taken = new Set(kept.map((item) => normalize(item.text)));
  const fresh = [];
  for (const { text, count } of candidates) {
    if (kept.length + fresh.length >= topK) break;
    const key = normalize(text);
    if (taken.has(key)) continue;
    taken.add(key);
    const known = items.find((item) => normalize(item.text) === key);
    const title = known?.title ?? (text.length > TITLE_LIMIT ? `${text.slice(0, TITLE_LIMIT - 1)}…` : text);
    fresh.push({ id: known?.id ?? `auto-${key}`, title, text, count, source: "auto", pinned: false });
  }
  return [...kept, ...fresh];
}

export function badge(item) {
  if (item.pinned) return "Pinned";
  if (item.source === "custom") return "Custom";
  return item.count > 0 ? `${item.count}×` : "";
}

export const validTime = (time) => /^([01]\d|2[0-3]):[0-5]\d$/.test(time);

export function scheduleLabel({ enabled, cadence, weekday, time }) {
  if (!enabled) return "Auto: Off";
  return cadence === "weekly" ? `Auto: Weekly ${DAYS[weekday - 1]} ${time}` : `Auto: Daily ${time}`;
}
