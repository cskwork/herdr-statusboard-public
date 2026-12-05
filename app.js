(() => {
  "use strict";

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const status = $("#demo-status");
  const say = (msg) => { status.textContent = msg; };
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

  /* Sample data: invented for this page, not real accounts or work. */
  const quota = [
    { name: "Claude Code", vals: [["5시간", 42], ["주간", 68]] },
    { name: "Codex", vals: [["5시간", 91], ["주간", 57]] },
    { name: "AGY", vals: [["5시간", 18], ["주간", 33]] },
    { name: "Kiro", vals: [["월간", 74]] },
  ];

  const agents = [
    { pane: "web:1", name: "checkout-flow", state: "turn", out: "리뷰 의견 3건 반영 완료. 승인해 주세요.", age: "2분" },
    { pane: "api:1", name: "api-refactor", state: "work", out: "cargo test --workspace 실행 중 (41/63)", age: "6분" },
    { pane: "api:2", name: "e2e-fix", state: "work", out: "playwright: checkout.spec.ts 재시도 2/3", age: "11분" },
    { pane: "docs:1", name: "docs-sync", state: "work", out: "README 설정 표 2곳 수정", age: "3분" },
    { pane: "ops:1", name: "infra-cost", state: "wait", out: "스테이징 인스턴스를 줄여도 될까요?", age: "18분" },
  ];
  const stateLabel = { turn: "내 차례", work: "작업 중", wait: "답 대기" };
  const stateDot = { turn: "warn", work: "ok", wait: "warn" };

  let snippets = [
    { title: "진행 상황 확인", text: "지금까지 진행 상황을 세 줄로 요약해 줘", uses: 21 },
    { title: "권장 작업 진행", text: "권장대로 작업 진행", uses: 12 },
    { title: "이어서 작업", text: "하던 작업을 이어서 진행해 줘", uses: 8 },
    { title: "브랜치로 병합", text: "테스트 통과를 확인하고 <branch>로 병합해 줘", uses: 14 },
    { title: "마지막 검토", text: "변경 사항을 마지막으로 비판적으로 검토해 줘", uses: 3 },
  ];
  const suggestion = { title: "테스트 먼저", text: "고치기 전에 실패하는 테스트부터 추가해 줘", uses: 6 };

  const logs = {
    "checkout-flow": ["리뷰 의견 3건 반영 완료.", "승인해 주세요."],
    "api-refactor": ["$ cargo test --workspace", "running 63 tests", "test result: 41 passed, 0 failed (진행 중)"],
    "e2e-fix": ["playwright: checkout.spec.ts", "재시도 2/3 · 타임아웃 원인 확인 중"],
    "docs-sync": ["README 설정 표 2곳 수정", "변경 파일: README.md, snippets/README.md"],
    "infra-cost": ["스테이징 인스턴스를 2대에서 1대로 줄여도 될까요?"],
  };

  /* Tabs */
  const tabs = $$('[role="tab"]');
  function selectTab(tab, focus) {
    tabs.forEach((t) => {
      const on = t === tab;
      t.setAttribute("aria-selected", String(on));
      t.tabIndex = on ? 0 : -1;
      const panel = document.getElementById(t.getAttribute("aria-controls"));
      panel.hidden = !on;
      if (on && !reduceMotion.matches) {
        panel.classList.remove("is-entering");
        void panel.offsetWidth;
        panel.classList.add("is-entering");
      }
    });
    if (focus) tab.focus();
  }
  tabs.forEach((tab, i) => {
    tab.addEventListener("click", () => selectTab(tab, false));
    tab.addEventListener("keydown", (e) => {
      let next = null;
      if (e.key === "ArrowRight") next = tabs[(i + 1) % tabs.length];
      if (e.key === "ArrowLeft") next = tabs[(i - 1 + tabs.length) % tabs.length];
      if (e.key === "Home") next = tabs[0];
      if (e.key === "End") next = tabs[tabs.length - 1];
      if (next) { e.preventDefault(); selectTab(next, true); }
    });
  });

  /* Quota */
  let metric = "used";
  const quotaList = $("#quota-list");
  function renderQuota() {
    quotaList.innerHTML = "";
    quota.forEach((q) => {
      const li = document.createElement("li");
      const name = document.createElement("span");
      name.className = "quota__name";
      name.textContent = q.name;
      const vals = document.createElement("span");
      vals.className = "quota__vals";
      q.vals.forEach(([label, used]) => {
        const s = document.createElement("span");
        if (used >= 90) s.className = "lv-err";
        else if (used >= 70) s.className = "lv-warn";
        const shown = metric === "used" ? used : 100 - used;
        s.append(label + " ");
        const b = document.createElement("b");
        b.textContent = shown + "%";
        s.append(b);
        vals.append(s);
      });
      li.append(name, vals);
      quotaList.append(li);
    });
  }
  $$(".seg button").forEach((btn) => {
    btn.addEventListener("click", () => {
      metric = btn.dataset.metric;
      $$(".seg button").forEach((b) => b.setAttribute("aria-pressed", String(b === btn)));
      renderQuota();
      say(metric === "used" ? "구독 한도를 사용률로 표시합니다." : "구독 한도를 남은 한도로 표시합니다. 색은 사용률 기준 그대로입니다.");
    });
  });
  renderQuota();

  /* Agents table */
  const rows = $("#agent-rows");
  agents.forEach((a) => {
    const tr = document.createElement("tr");
    tr.innerHTML =
      '<td class="mono muted"></td><td class="mono"></td>' +
      '<td><span class="state"><span class="dot" aria-hidden="true"></span><span></span></span></td>' +
      '<td class="out muted"></td><td class="mono muted"></td>' +
      '<td><button type="button" class="rowbtn">문구 넣기</button></td>';
    const td = tr.children;
    td[0].textContent = a.pane;
    td[1].textContent = a.name;
    const st = $(".state", td[2]);
    st.classList.add("state--" + a.state);
    $(".dot", st).classList.add("dot--" + stateDot[a.state]);
    st.lastElementChild.textContent = stateLabel[a.state];
    td[3].textContent = a.out;
    td[3].title = a.out;
    td[4].textContent = a.age;
    const btn = $("button", td[5]);
    btn.setAttribute("aria-label", a.name + " 칸에 Snippets 문구 넣기");
    btn.addEventListener("click", () => {
      setTarget(a.name);
      selectTab($("#tab-snippets"), false);
      say(a.name + " 칸을 골랐습니다. Snippets에서 Paste를 누르면 이 칸의 입력란에 문구가 들어갑니다.");
      const firstPaste = $("#snip-list button");
      if (firstPaste) firstPaste.focus();
    });
    rows.append(tr);
  });

  /* Terminal */
  const termLog = $("#term-log");
  const termInput = $("#term-input");
  const targetSelect = $("#target-select");
  let target = "api-refactor";
  agents.forEach((a) => {
    const o = document.createElement("option");
    o.value = a.name;
    o.textContent = a.pane + " · " + a.name;
    targetSelect.append(o);
  });
  const drafts = {};

  function renderLog() {
    termLog.innerHTML = "";
    logs[target].forEach((line) => {
      const li = document.createElement("li");
      if (typeof line === "object") { li.className = line.cls; li.textContent = line.text; }
      else li.textContent = line;
      termLog.append(li);
    });
    termLog.scrollTop = termLog.scrollHeight;
  }
  function setTarget(name) {
    hideConfirm();
    drafts[target] = termInput.value;
    target = name;
    targetSelect.value = name;
    $("#term-target").textContent = name;
    termInput.value = drafts[name] || "";
    renderLog();
  }
  targetSelect.addEventListener("change", () => {
    setTarget(targetSelect.value);
    say(target + " 칸으로 바꿨습니다.");
  });

  let pasteTimer;
  function paste(text) {
    const start = termInput.selectionStart ?? termInput.value.length;
    const end = termInput.selectionEnd ?? termInput.value.length;
    const before = termInput.value.slice(0, start);
    const after = termInput.value.slice(end);
    termInput.value = before + text + after;
    const caret = before.length + text.length;
    termInput.focus();
    termInput.setSelectionRange(caret, caret);
    termInput.classList.add("is-pasted");
    clearTimeout(pasteTimer);
    pasteTimer = setTimeout(() => termInput.classList.remove("is-pasted"), 1400);
  }

  function submit(text, via) {
    const clean = text.trim();
    if (!clean) { say("입력란이 비어 있어 보낼 문구가 없습니다."); return false; }
    logs[target].push({ cls: "me", text: clean });
    logs[target].push({ cls: "sys", text: "(예시 응답) 요청을 받았습니다. 이 화면은 실제 에이전트에 연결되어 있지 않습니다." });
    renderLog();
    say(via + " " + target + " 칸의 예시 터미널에 보냈습니다.");
    return true;
  }

  $("#term-enter").addEventListener("click", () => {
    if (submit(termInput.value, "Enter를 눌러")) { termInput.value = ""; }
  });
  $("#term-clear").addEventListener("click", () => {
    termInput.value = "";
    termInput.focus();
    say("입력란을 비웠습니다.");
  });

  /* Snippets */
  const list = $("#snip-list");
  const filter = $("#snip-filter");
  const empty = $("#snip-empty");
  const count = $("#snip-count");
  const confirmBox = $("#send-confirm");
  let pending = null;
  let lastNew = null;

  function renderSnippets() {
    const q = filter.value.trim().toLowerCase();
    list.innerHTML = "";
    const shown = snippets
      .map((s, i) => ({ s, i }))
      .filter(({ s }) => !q || (s.title + " " + s.text).toLowerCase().includes(q));
    shown.forEach(({ s, i }) => {
      const li = document.createElement("li");
      li.className = "snip__item" + (s === lastNew ? " is-new" : "");
      const top = document.createElement("div");
      top.className = "snip__top";
      const h = document.createElement("h3");
      const n = document.createElement("span");
      n.className = "n";
      n.textContent = "#" + (i + 1);
      h.append(n, " " + s.title);
      if (s.tag) {
        const tg = document.createElement("span");
        tg.className = "snip__tag";
        tg.textContent = s.tag;
        h.append(tg);
      }
      const uses = document.createElement("span");
      uses.className = "snip__uses";
      uses.textContent = s.uses + "회";
      uses.setAttribute("aria-label", s.uses + "회 사용");
      top.append(h, uses);
      const p = document.createElement("p");
      p.className = "snip__text";
      p.textContent = s.text;
      const acts = document.createElement("div");
      acts.className = "snip__acts";
      const pb = document.createElement("button");
      pb.type = "button";
      pb.textContent = "Paste";
      pb.setAttribute("aria-label", "“" + s.title + "” 입력란에 붙여 넣기");
      pb.addEventListener("click", () => {
        hideConfirm();
        paste(s.text);
        s.uses += 1;
        uses.textContent = s.uses + "회";
        uses.setAttribute("aria-label", s.uses + "회 사용");
        say("“" + s.title + "”을 " + target + " 칸 입력란에 넣었습니다. 아직 보내지 않았습니다.");
      });
      const sb = document.createElement("button");
      sb.type = "button";
      sb.textContent = "Send";
      sb.setAttribute("aria-label", "“" + s.title + "” 보내기, 확인 후 실행");
      sb.addEventListener("click", () => askSend(s, sb));
      acts.append(pb, sb);
      li.append(top, p, acts);
      list.append(li);
    });
    empty.hidden = shown.length > 0;
    count.textContent = snippets.length;
  }

  function askSend(s, origin) {
    pending = { s, origin };
    $("#confirm-text").textContent = "“" + s.title + "”을 " + target + " 칸에 입력하고 Enter까지 누릅니다. 보낼까요?";
    confirmBox.hidden = false;
    $("#confirm-send").focus();
    say("보내기 전에 확인이 필요합니다.");
  }
  function hideConfirm(returnFocus) {
    confirmBox.hidden = true;
    if (returnFocus && pending && document.contains(pending.origin)) pending.origin.focus();
    pending = null;
  }
  $("#confirm-send").addEventListener("click", () => {
    if (!pending) return;
    const s = pending.s;
    s.uses += 1;
    submit(s.text, "확인 후 “" + s.title + "”을");
    hideConfirm(true);
    renderSnippets();
  });
  $("#confirm-cancel").addEventListener("click", () => {
    hideConfirm(true);
    say("보내기를 취소했습니다.");
  });
  confirmBox.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { hideConfirm(true); say("보내기를 취소했습니다."); }
  });

  filter.addEventListener("input", renderSnippets);

  /* Add */
  const addForm = $("#add-form");
  const addToggle = $("#add-toggle");
  function setAdd(open) {
    addForm.hidden = !open;
    addToggle.setAttribute("aria-expanded", String(open));
    if (open) addForm.elements.title.focus();
  }
  addToggle.addEventListener("click", () => setAdd(addForm.hidden));
  $("#add-cancel").addEventListener("click", () => { addForm.reset(); setAdd(false); addToggle.focus(); });
  addForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const title = addForm.elements.title.value.trim();
    const text = addForm.elements.text.value.trim();
    if (!title || !text) { say("제목과 문구를 모두 적어 주세요."); return; }
    const s = { title, text, uses: 0 };
    snippets.unshift(s);
    lastNew = s;
    addForm.reset();
    setAdd(false);
    filter.value = "";
    renderSnippets();
    addToggle.focus();
    say("“" + title + "”을 저장했습니다. 이 브라우저 탭을 닫으면 사라집니다.");
  });

  /* Model and Analyze */
  const modelSelect = $("#model-select");
  const modelNote = $("#model-note");
  function renderModelNote() {
    modelNote.textContent = modelSelect.value === "local"
      ? "Local: 로컬 프롬프트 기록의 반복 빈도만 사용합니다."
      : "선택한 모델: 로컬 기록에서 추출한 후보 문구를 이 모델에 보냅니다.";
  }
  modelSelect.addEventListener("change", () => { renderModelNote(); say(modelNote.textContent); });
  renderModelNote();

  const analyze = $("#analyze");
  analyze.addEventListener("click", () => {
    analyze.disabled = true;
    analyze.textContent = "분석 중…";
    say("예시 기록에서 반복 문구를 찾는 중입니다.");
    setTimeout(() => {
      analyze.disabled = false;
      analyze.textContent = "Analyze";
      if (snippets.includes(suggestion)) {
        say("새로 찾은 반복 문구가 없습니다.");
        return;
      }
      suggestion.tag = "새 후보";
      snippets.push(suggestion);
      lastNew = suggestion;
      filter.value = "";
      renderSnippets();
      say("반복 문구 후보 1개를 목록 끝에 추가했습니다. 예시 데이터입니다.");
    }, reduceMotion.matches ? 200 : 900);
  });

  const autoBtn = $("#auto-toggle");
  autoBtn.addEventListener("click", () => {
    const on = autoBtn.getAttribute("aria-pressed") !== "true";
    autoBtn.setAttribute("aria-pressed", String(on));
    autoBtn.textContent = on ? "Auto: 켜짐" : "Auto: 꺼짐";
    say(on ? "예약 분석을 켰습니다. 실제 앱에서도 직접 켜야만 동작합니다." : "예약 분석을 껐습니다.");
  });

  targetSelect.value = target;
  renderSnippets();
  renderLog();

  /* Copy commands */
  $$(".copy").forEach((btn) => {
    const pre = document.getElementById(btn.dataset.copy);
    const out = $('[data-status-for="' + btn.dataset.copy + '"]');
    let t;
    function selectPre() {
      const range = document.createRange();
      range.selectNodeContents(pre);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    }
    function report(ok) {
      out.classList.toggle("is-ok", ok);
      out.textContent = ok
        ? "클립보드에 복사했습니다. 터미널에 붙여 넣으세요."
        : "자동 복사를 쓸 수 없습니다. 명령을 선택해 두었으니 ⌘C로 복사하세요.";
      clearTimeout(t);
      if (ok) t = setTimeout(() => { out.textContent = ""; out.classList.remove("is-ok"); }, 4000);
    }
    btn.addEventListener("click", async () => {
      const text = pre.textContent.trim();
      try {
        if (!navigator.clipboard || !window.isSecureContext) throw new Error("no clipboard");
        await navigator.clipboard.writeText(text);
        report(true);
      } catch (err) {
        selectPre();
        let ok = false;
        try { ok = document.execCommand("copy"); } catch (e) { ok = false; }
        report(ok);
      }
    });
  });
})();
