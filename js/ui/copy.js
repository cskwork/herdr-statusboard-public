import { $, $$ } from "./dom.js";

/** 클립보드에 쓴다. 권한이 없으면 false를 돌려준다. */
export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export function selectContents(node) {
  const range = document.createRange();
  range.selectNodeContents(node);
  const selection = window.getSelection();
  selection.removeAllRanges();
  selection.addRange(range);
}

/** data-copy에 적힌 id의 내용을 복사하는 단추를 준비한다. 결과는 단추 글자와 상태 줄로 알린다.
    터미널에 붙여 넣을 명령이 아니면 data-copied에 복사한 뒤의 안내를 적는다. */
export function setupCopyButtons(root = document) {
  for (const button of $$("[data-copy]", root)) {
    const source = document.getElementById(button.dataset.copy);
    const status = $(`[data-status-for="${button.dataset.copy}"]`);
    const label = button.textContent;
    let timer;
    button.addEventListener("click", async () => {
      const ok = await copyText(source.textContent.trim());
      if (!ok) selectContents(source);
      button.textContent = ok ? "복사했습니다" : label;
      status.textContent = ok ? button.dataset.copied ?? "명령을 복사했습니다. 터미널에 붙여 넣으세요." : "브라우저가 복사를 막았습니다. 내용을 선택해 두었으니 ⌘C 또는 Ctrl+C를 누르세요.";
      clearTimeout(timer);
      timer = setTimeout(() => {
        button.textContent = label;
        if (ok) status.textContent = "";
      }, 4000);
    });
  }
}
