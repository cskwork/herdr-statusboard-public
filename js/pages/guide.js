import { $ } from "../ui/dom.js";
import { setupCopyButtons } from "../ui/copy.js";

setupCopyButtons();

/* 목차가 화면에 보이는 동안에는 '목차로' 단추를 숨긴다. 변경 기록 페이지에는 목차가 없다. */
const toContents = $("#to-contents");
if (toContents) new IntersectionObserver(([entry]) => { toContents.hidden = entry.isIntersecting; }).observe($("#contents"));

/* 아래로 읽는 동안에는 글을 가리지 않게 비켜 두고, 위로 올리면 다시 보여 준다. */
let last = window.scrollY;
window.addEventListener("scroll", () => {
  if (Math.abs(window.scrollY - last) < 8) return;
  toContents?.classList.toggle("is-away", window.scrollY > last);
  last = window.scrollY;
}, { passive: true });
