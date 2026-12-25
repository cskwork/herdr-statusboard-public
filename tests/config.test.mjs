import { test } from "node:test";
import assert from "node:assert/strict";
import {
  COMMAND_TEMPLATES, changedLines, draftLayout, fillOf, newDraft, quote, resetDraft, restoreDraft, switchOs, templateRow, toConfigText, validate, withParticle,
} from "../js/domain/config.js";
import { bash32Problem } from "../js/domain/bash32.js";
import { asksColor, matchesKey } from "../js/domain/key-search.js";

const errors = (draft) => validate(draft).filter((p) => p.level === "error").map((p) => p.path);
const withCommand = (command, os = "mac") => ({ ...newDraft(os), commands: [{ section: "로컬", name: "점검", every: "60", command }] });

test("처음 초안은 두 운영체제에서 모두 문제가 없다", () => {
  assert.deepEqual(validate(newDraft("mac")), []);
  assert.deepEqual(validate(newDraft("windows")), []);
});

test("바로 넣는 점검은 모두 검사를 통과한다", () => {
  for (const os of ["mac", "windows"]) {
    const commands = COMMAND_TEMPLATES[os].map((template, i) => {
      const row = templateRow(os, i);
      return template.fill ? { ...row, command: fillOf(os, row.command).set(template.fill.example) } : row;
    });
    assert.deepEqual(validate({ ...newDraft(os), commands }), []);
  }
});

test("bash 3.2가 읽지 못하는 줄을 찾는다", () => {
  for (const bad of ["echo it's", 'echo "x', "echo hi)", "case x in x) echo hi;; esac", "(echo hi", "echo `date", "cat <<X", "echo \\", "awk -F$'\\t' 1", 'echo $"hi"']) {
    assert.ok(bash32Problem(bad), bad);
  }
  for (const good of [`echo ")"`, "(echo hi)", "echo $(date)", `awk '{print $1")"}'`, "echo it\\'s", "echo `date`", "cat <<<hi", `grep "a$" x`, `grep 'a$' x`]) {
    assert.equal(bash32Problem(good), null, good);
  }
});

test("bash 3.2 제한은 macOS 설정에만 적용한다", () => {
  assert.deepEqual(errors(withCommand('echo "x')), ["commands.0.command"]);
  assert.deepEqual(errors(withCommand('echo "x', "windows")), []);
});

test("구분 기호와 주석 기호, 빈 값, 잘못된 주기를 막는다", () => {
  const draft = newDraft();
  draft.commands = [
    { section: "#로컬", name: "a|b", every: "0", command: " " },
    { section: "로컬", name: "빈 주기는 갱신 주기를 따른다", every: "", command: "true | cat" },
  ];
  assert.deepEqual(errors(draft).sort(), ["commands.0.command", "commands.0.every", "commands.0.name", "commands.0.section"]);
});

test("주소, 포트, 도구 선택을 검사한다", () => {
  const draft = { ...newDraft(), ports: "3000, 70000 abc", quota: "pick", providers: [], interval: "1.5" };
  draft.http = [{ group: "web", name: "x", url: "ftp://a", want: "" }, { group: "web", name: "y", url: "https://a b", want: "" }];
  assert.deepEqual(errors(draft).sort(), ["http.0.url", "http.1.url", "interval", "ports", "ports", "providers"]);
});

test("비밀값으로 보이는 내용은 경고한다", () => {
  const levels = (command) => validate(withCommand(command)).map((p) => p.level);
  assert.deepEqual(levels("curl -H 'Authorization: Bearer abc' https://x"), ["warn"]);
  assert.deepEqual(levels("PGPASSWORD=abc psql"), ["warn"]);
  assert.deepEqual(levels('PGPASSWORD="$DB_PASS" psql'), []);
});

test("설정 글은 고른 값을 그대로 담는다", () => {
  const draft = { ...newDraft(), quota: "pick", providers: ["codex", "kiro"], quotaMinutes: "10", factoryFeed: "$HOME/feed.json", ports: "3000,8080" };
  const text = toConfigText(draft);
  assert.match(text, /^QUOTA_PROVIDERS="codex,kiro"$/m);
  assert.match(text, /^QUOTA_INTERVAL=600$/m);
  assert.match(text, /^FACTORY_FEED="~\/feed\.json"$/m);
  assert.match(text, /^PORTS="3000 8080"$/m);
  assert.match(text, /^LOCAL_SERVICES="auto"$/m);
  assert.doesNotMatch(toConfigText(newDraft("windows")), /LOCAL_SERVICES/);
});

test("따옴표 안에서 풀리는 글자는 작은따옴표로 감싼다", () => {
  assert.equal(quote("상황판"), '"상황판"');
  assert.equal(quote("a$b'c"), `'a$b'\\''c'`);
  assert.equal(quote("C:\\feed.json"), "'C:\\feed.json'");
});

test("배치는 피드와 한도 설정을 따른다", () => {
  assert.deepEqual(draftLayout(newDraft()), { top: ["env", "quota"], bottom: "agents" });
  assert.deepEqual(draftLayout({ ...newDraft(), factoryFeed: "x", bottom: "none" }), { top: ["factory", "env", "quota"], bottom: null });
  assert.deepEqual(draftLayout({ ...newDraft(), quotaPane: "inline" }).top, ["env"]);
  assert.deepEqual(draftLayout({ ...newDraft(), quota: "off" }).top, ["env"]);
});

test("운영체제를 바꿔도 직접 쓴 점검은 남는다", () => {
  assert.equal(switchOs(newDraft(), "windows").commands[1].name, "Git");
  const mine = withCommand("true");
  assert.deepEqual(switchOs(mine, "windows").commands, mine.commands);
});

test("운영체제를 바꿨다가 돌아와도 로컬 서비스 찾기 선택이 남는다", () => {
  const off = { ...newDraft(), localServices: false };
  assert.equal(switchOs(switchOs(off, "windows"), "mac").localServices, false);
});

test("처음 상태로를 두 번 눌러도 적던 초안을 되돌릴 수 있다", () => {
  const mine = { ...newDraft(), space: "중요한 내 설정" };
  const once = resetDraft(mine);
  const twice = resetDraft(once.draft, once.discarded);
  assert.deepEqual(twice, { draft: newDraft(), discarded: mine });
  assert.equal(resetDraft(newDraft()).discarded, null);
  const next = { ...newDraft(), space: "새로 적은 설정" };
  assert.equal(resetDraft(next, mine).discarded, next);
});

test("픽셀 조정값은 0을 받고, 주기는 받지 않는다", () => {
  assert.deepEqual(errors({ ...newDraft(), topPx: "0", mainPx: "0", interval: "0" }), ["interval"]);
  assert.deepEqual(errors({ ...newDraft(), topPx: "", mainPx: "-1" }), ["topPx", "mainPx"]);
});

test("한도 주기가 비었거나 숫자가 아니면 엉뚱한 값을 만들지 않는다", () => {
  for (const quotaMinutes of ["", "abc"]) assert.match(toConfigText({ ...newDraft(), quotaMinutes }), /^QUOTA_INTERVAL=$/m);
});

test("저장한 초안을 되살리고 망가진 값은 버린다", () => {
  const draft = { ...newDraft("windows"), space: "내 상황판" };
  assert.deepEqual(restoreDraft(JSON.stringify(draft)), draft);
  for (const broken of [null, "", "{", "[]", "3", '{"version":99}']) assert.equal(restoreDraft(broken), null);
  const odd = restoreDraft('{"version":1,"os":"beos","commands":[null,{"name":5}],"http":"x","providers":["codex","없음"],"ports":7,"bottom":"up"}');
  assert.equal(odd.os, "mac");
  assert.deepEqual(odd.commands, [{ section: "", name: "", every: "", command: "" }]);
  assert.deepEqual(odd.http, newDraft().http);
  assert.deepEqual(odd.providers, ["codex"]);
  assert.equal(odd.ports, newDraft().ports);
  assert.equal(odd.bottom, "agents");
});

test("예전 초안의 Git 점검은 저장소가 아닌 폴더에서 실패하는 명령으로 바꾼다", () => {
  const old = `cd "$HOME/shop" && test -z "$(git status --porcelain)" && echo "변경 없음"`;
  const { commands } = restoreDraft(JSON.stringify(withCommand(old)));
  assert.equal(fillOf("mac", commands[0].command).value, "~/shop");
  assert.match(commands[0].command, /s=\$\(git status --porcelain\) && test -z "\$s"/);
});

test("받침에 맞는 조사를 붙인다", () => {
  assert.equal(withParticle("섹션", "을", "를"), "섹션을");
  assert.equal(withParticle("주소", "을", "를"), "주소를");
});

/* 값 하나를 따로 적는 점검 */
const filled = (os, index, value) => {
  const row = templateRow(os, index);
  return { ...newDraft(os), commands: [{ ...row, command: fillOf(os, row.command).set(value) }] };
};

test("폴더나 주소를 적지 않은 점검은 가져갈 수 없다", () => {
  assert.deepEqual(errors({ ...newDraft(), commands: [templateRow("mac", 2)] }), ["commands.0.fill"]);
  assert.deepEqual(errors({ ...newDraft("windows"), commands: [templateRow("windows", 2)] }), ["commands.0.fill"]);
});

test("예전 초안에 남은 예시 이름도 막는다", () => {
  assert.deepEqual(errors(withCommand(`cd "$HOME/내-프로젝트" && test -z "$(git status --porcelain)" && echo "변경 없음"`)), ["commands.0.command"]);
  assert.deepEqual(errors(withCommand(`nc -z -G 3 내부-서버-주소 443 && echo "연결됨"`)), ["commands.0.fill"]);
  assert.deepEqual(errors(withCommand(`cd "$HOME/내-프로젝트" && git fetch`)), ["commands.0.command"]);
});

test("폴더 위치를 명령에 넣고 다시 읽는다", () => {
  const draft = filled("mac", 2, "~/projects/shop web");
  assert.deepEqual(errors(draft), []);
  assert.match(toConfigText(draft), /cd "\$HOME\/projects\/shop web" && s=\$\(git status/);
  assert.equal(fillOf("mac", draft.commands[0].command).value, "~/projects/shop web");
  for (const bad of ["shop-web", '~/a"b', "~/$(x)", "~/a|b"]) assert.deepEqual(errors(filled("mac", 2, bad)), ["commands.0.fill"], bad);
  assert.deepEqual(errors(filled("mac", 2, "~/projects/shop ")), ["commands.0.fill"]);
  assert.equal(fillOf("mac", "echo hi"), null);
});

test("서버 주소는 이름이나 IP만 받는다", () => {
  for (const os of ["mac", "windows"]) {
    const index = COMMAND_TEMPLATES[os].findIndex((template) => template.label === "서버 접속");
    for (const good of ["db.internal.example", "10.0.0.7", "사내서버"]) assert.deepEqual(errors(filled(os, index, good)), [], good);
    for (const bad of ["https://db.example", "a b", "-x", "a;b", "db:5432"]) assert.deepEqual(errors(filled(os, index, bad)), ["commands.0.fill"], bad);
  }
});

test("안내대로 포트를 바꿔도 주소 칸이 남고, 빈 주소는 계속 막는다", () => {
  for (const [os, index] of [["mac", 3], ["windows", 2]]) {
    const other = templateRow(os, index).command.replace("443", "5432");
    assert.equal(fillOf(os, other).value, "");
    assert.deepEqual(errors({ ...newDraft(os), commands: [{ ...templateRow(os, index), command: other }] }), ["commands.0.fill"]);
    const set = fillOf(os, other).set("db.internal.example");
    assert.match(set, /db\.internal\.example .*5432/);
    assert.equal(fillOf(os, set).value, "db.internal.example");
  }
});

test("명령 끝을 고쳐 칸이 없어져도 빈 폴더와 빈 주소를 막는다", () => {
  for (const command of [`cd "" && git status --short`, `nc -z -G 3  5432 && echo "됨"`, `nc -z -G 5  443 && echo "연결됨"`, `nc -z -G 3  && echo "연결됨"`]) assert.deepEqual(errors(withCommand(command)), ["commands.0.command"], command);
  const windows = { ...newDraft("windows"), commands: [{ section: "사내", name: "VPN", every: "60", command: "if (Test-NetConnection  -Port 443) { 1 }" }] };
  assert.deepEqual(errors(windows), ["commands.0.command"]);
});

test("바뀐 줄의 범위를 찾는다", () => {
  assert.equal(changedLines("a\nb", "a\nb"), null);
  assert.deepEqual(changedLines("a\nb\nc", "a\nx\nc"), [1, 2]);
  assert.deepEqual(changedLines("a\nc", "a\nb\nb\nc"), [1, 3]);
  assert.deepEqual(changedLines("a\nb\nc", "a\nc"), [1, 1]);
  assert.deepEqual(changedLines("a\na", "a\na\na"), [2, 3]);
});

test("'색'으로 찾으면 색 이름이 적힌 설정이 나온다", () => {
  assert.equal(matchesKey("이 사용률부터 노랑으로 표시합니다.", "색"), true);
  assert.equal(matchesKey("INTERVAL 초(60)", "색"), false);
  assert.equal(matchesKey("INTERVAL 초(60)", "interval 60"), true);
  assert.deepEqual(["색", "색깔 이상", "포트"].map(asksColor), [true, true, false]);
});
