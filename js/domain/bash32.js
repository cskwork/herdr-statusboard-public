/* macOS 기본 bash 3.2는 `$(cat <<'EOF' … EOF)` 안의 본문까지 문법으로 읽는다.
   그래서 짝이 맞지 않는 따옴표나 괄호가 한 줄에만 있어도 설정 파일 전체를 읽지 못한다.
   $'…'와 $"…"는 읽기는 하지만 본문을 다른 글로 바꿔 놓는다.
   bash 4 이상과 Windows용 해석기에는 이 제한이 없다. */

/** 문제가 되는 이유를 돌려주고, 안전하면 null을 돌려준다. */
export function bash32Problem(line) {
  let quote = "";
  let depth = 0;
  let ticks = 0;
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if (quote) {
      if (char === "\\" && quote !== "'") i += 1;
      else if (char === "`" && quote === '"') ticks += 1;
      else if (char === quote) quote = "";
      continue;
    }
    if (char === "\\") i += 1;
    else if (char === "$" && (line[i + 1] === "'" || line[i + 1] === '"')) return `$${line[i + 1]}로 시작하는 문자열이 있습니다`;
    else if (char === "'" || char === '"' || char === "`") quote = char;
    else if (char === "(") depth += 1;
    else if (char === ")") {
      depth -= 1;
      if (depth < 0) return "여는 괄호가 없는 ')'가 있습니다";
    } else if (line.startsWith("<<", i) && !line.startsWith("<<<", i)) return "'<<'(here-document)가 있습니다";
    else if (line.startsWith("<<<", i)) i += 2;
  }
  if (ticks % 2) return "` 따옴표의 짝이 맞지 않습니다";
  if (quote) return `${quote} 따옴표의 짝이 맞지 않습니다`;
  if (depth > 0) return "닫지 않은 '('가 있습니다";
  if (line.endsWith("\\")) return "줄이 '\\'로 끝납니다";
  return null;
}
