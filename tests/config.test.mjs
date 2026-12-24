import { test } from "node:test";
import assert from "node:assert/strict";
import {
  COMMAND_TEMPLATES, draftLayout, newDraft, quote, resetDraft, restoreDraft, switchOs, templateRow, toConfigText, validate, withParticle,
} from "../js/domain/config.js";
import { bash32Problem } from "../js/domain/bash32.js";

const errors = (draft) => validate(draft).filter((p) => p.level === "error").map((p) => p.path);
const withCommand = (command, os = "mac") => ({ ...newDraft(os), commands: [{ section: "로컬", name: "점검", every: "60", command }] });

test("처음 초안은 두 운영체제에서 모두 문제가 없다", () => {
  assert.deepEqual(validate(newDraft("mac")), []);
  assert.deepEqual(validate(newDraft("windows")), []);
});

test("바로 넣는 점검은 모두 검사를 통과한다", () => {
  for (const os of ["mac", "windows"]) {
    const commands = COMMAND_TEMPLATES[os].map((_, i) => templateRow(os, i));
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

test("받침에 맞는 조사를 붙인다", () => {
  assert.equal(withParticle("섹션", "을", "를"), "섹션을");
  assert.equal(withParticle("주소", "을", "를"), "주소를");
});
