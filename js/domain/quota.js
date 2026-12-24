/* 구독 한도 표시 규칙(src/quota/mod.rs의 기본값과 같다). 색은 항상 사용률로 정한다. */

export const WARN_PCT = 70;
export const CRIT_PCT = 90;

export function levelOf(used) {
  if (used >= CRIT_PCT) return "err";
  if (used >= WARN_PCT) return "warn";
  return "ok";
}

export const shownPercent = (used, metric) => (metric === "remaining" ? 100 - used : used);

/** 계정 앞의 점은 가장 많이 쓴 한도의 색이다. */
export const accountLevel = (windows) => levelOf(Math.max(...windows.map((w) => w.used)));
