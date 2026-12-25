import { $$ } from "./dom.js";

/** 화살표 키를 지원하는 탭 묶음. 고른 탭의 id를 onSelect로 알린다. */
export function setupTabs(tablist, onSelect = () => {}) {
  const tabs = $$('[role="tab"]', tablist);

  function select(id, { focus = false } = {}) {
    for (const tab of tabs) {
      const on = tab.id === id;
      tab.setAttribute("aria-selected", String(on));
      tab.tabIndex = on ? 0 : -1;
      document.getElementById(tab.getAttribute("aria-controls")).hidden = !on;
      if (on) {
        if (tablist.scrollWidth > tablist.clientWidth) tablist.scrollLeft = tab.offsetLeft - tablist.offsetLeft - 24;
        if (focus) tab.focus({ preventScroll: true });
      }
    }
    onSelect(id);
  }

  tabs.forEach((tab, i) => {
    tab.addEventListener("click", () => select(tab.id));
    tab.addEventListener("keydown", (event) => {
      const to = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[event.key];
      if (to === undefined) return;
      event.preventDefault();
      select(tabs.at(to % tabs.length).id, { focus: true });
    });
  });
  return { select };
}
