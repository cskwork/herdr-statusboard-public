/* 설정 항목 찾기의 규칙. 표에는 색 이름만 있으므로 '색'으로 찾아도 그 줄이 나오게 한다. */

const COLOR_NAMES = /초록|노랑|빨강/;
const COLOR_WORD = /^(?:색|색깔|색상|컬러|colou?r)$/;

const words = (query) => query.toLowerCase().split(/\s+/).filter(Boolean);

export const matchesKey = (text, query) =>
  words(query).every((word) => text.toLowerCase().includes(word) || (COLOR_WORD.test(word) && COLOR_NAMES.test(text)));

/** 색을 찾는 말이 들어 있는지. 설정보다 사용 안내에 답이 있는 물음이다. */
export const asksColor = (query) => words(query).some((word) => /색|컬러|colou?r|초록|노랑|노란|빨강|빨간|회색/.test(word));
