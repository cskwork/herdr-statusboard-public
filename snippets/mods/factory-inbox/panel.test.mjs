// node --test snippets/mods/factory-inbox/panel.test.mjs
// The panel under node against a throwaway board on 127.0.0.1 (props.base): what it reads, when, and
// what each click sends. Herdr's modules are stand-ins: elements accept any call, and the click handler
// of each element with an id is kept so a test can press it. Nothing here reaches the real board.
// The stand-ins are adapted from herdr-powertools docs/tests/issues-host.mjs (Apache-2.0,
// Copyright 2026 Stefano Ginella; see LICENSE-herdr-powertools and NOTICE). Modified by cskwork.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const app = globalThis.inboxApp = { clicks: {}, texts: [], commands: [] };

const element = globalThis.inboxElement = () => {
  let id = null;
  const el = new Proxy(function () {}, {
    get: (_t, k) => k === Symbol.toPrimitive ? () => "" : (...a) => {
      if (k === "id") id = a[0];
      if (k === "on_click" && id) app.clicks[id] = a[0];
      if (k === "child" && typeof a[0] === "string") app.texts.push(a[0]);
      if (k === "when" && a[0]) a[1](el);
      return el;
    },
    apply: () => element(),
  });
  return el;
};

globalThis.localStorage = { data: new Map(), getItem(k) { return this.data.get(k) ?? null; }, setItem(k, v) { this.data.set(k, v); } };

const dir = mkdtempSync(join(tmpdir(), "factory-inbox-"));
const mod = new URL("./", import.meta.url);
writeFileSync(join(dir, "herdr.mjs"), `
const a = globalThis.inboxApp;
export const run = (...args) => { a.commands.push(args); };
export const spaces = () => [{ id: "s1", active: true, machine: null, name: "공장", tabs: [{ id: "t1" }] }];
export const panes = () => [], focused = () => ({ tab: "t1", pane: "p1", terminal: null }), terminals = () => [];
export const exec = async () => ({ code: 0, stdout: "", stderr: "" });
export const theme = () => new Proxy({}, { get: () => "#000000" }), props = () => a.props;
export const window = () => ({ visible: a.visible, active: true, platform: "macos" }), layout = () => a.layout;
export const nextCommand = () => new Promise(() => {}), checking = () => false;
`);
writeFileSync(join(dir, "kit.mjs"), `
export class View {}
const e = globalThis.inboxElement, a = globalThis.inboxApp;
export const div = e, svg = e, v_flex = e, h_flex = e, Popover = e(), Scrollbar = { vertical: () => e() }, Input = e();
export const ScrollHandle = { new: e };
export const InputState = { new: () => { let value = "", on = {}; return { value: () => value, set_value(v) { value = v; }, on(k, f) { on[k] = f; }, focus() {}, blur() {}, type(v, cx) { value = v; on.change?.({}, cx); }, submit(cx) { on.submit?.({}, cx); } }; } };
`);
for (const name of ["data.js", "main.js"]) {
  writeFileSync(join(dir, name.replace(".js", ".mjs")), readFileSync(new URL(name, mod), "utf8")
    .replace('from "herdr"', 'from "./herdr.mjs"').replace(/from "gpui-(kit|base)"/g, 'from "./kit.mjs"').replace("./data.js", "./data.mjs"));
}
const { default: Inbox } = await import(pathToFileURL(join(dir, "main.mjs")));
rmSync(dir, { recursive: true, force: true });

const settle = async () => { for (let k = 0; k < 20; k++) await new Promise(r => setTimeout(r, 2)); };

// The throwaway board: GET lists `board.cards`, POST is noted and answered with `board.answer`.
const board = { cards: [], gets: 0, posts: [], fail: false, answer: () => [200, { message: "ok" }] };
const server = createServer((req, res) => {
  let body = "";
  req.on("data", d => { body += d; });
  req.on("end", () => {
    const reply = (status, data) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(data)); };
    if (req.method === "GET" && req.url.startsWith("/api/decisions")) { board.gets++; if (board.fail) return reply(500, { error: "boom" }); return reply(200, { cards: board.cards, peers: [], label: null }); }
    if (req.method === "POST" && req.url.startsWith("/api/decisions/")) {
      const post = { key: decodeURIComponent(req.url.slice("/api/decisions/".length)), body: JSON.parse(body), client: req.headers["x-hbs-client"] };
      board.posts.push(post);
      return reply(...board.answer(post));
    }
    reply(404, {});
  });
});
await new Promise(r => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;
test.after(() => server.close());

const tree = (active = "factory-inbox") => ({ type: "row", children: [{ id: "panel", type: "column", children: [{ id: "panel-body", type: "stack", active, children: [
  { id: "files", type: "block" }, { id: "factory-inbox", type: "block", content: { mod: "factory-inbox" } }] }] }] });

const card = (key, extra = {}) => ({
  key, host: "local", where: "이 Mac", task: key.split(":")[1], ticket: "ABC-1", title: "ABC-1 작업", kind: "needs_input", subject: "",
  headline: `질문 ${key}`, context: "", background: [], link: null, hold: "h1", rec: null, choices: [], reply: "free", actions: [],
  notice: "", updated: "2026-12-21T00:00:00Z", revision: `rev-${key}`, ...extra,
});

function context() {
  const timers = [];
  const cx = {
    notify() {}, stop_propagation() {}, open_url(u) { app.commands.push(["open_url", u]); },
    focus_handle: () => ({ focused: false, focus() { this.focused = true; }, is_focused() { return this.focused; } }),
    spawn: f => { f(cx); }, sleep: ms => new Promise(r => setTimeout(r, ms)),
    timer: { every: (_ms, f) => timers.push(f), after: () => {} },
  };
  return { cx, tick: () => timers.forEach(f => f(cx)) };
}

async function open({ cards = [], props = {}, layout = tree(), visible = true } = {}) {
  Object.assign(board, { cards, gets: 0, posts: [], fail: false, answer: () => [200, { message: "ok" }] });
  localStorage.data.clear();
  Object.assign(app, { clicks: {}, texts: [], commands: [], props: { base, ...props }, layout, visible });
  const { cx, tick } = context();
  const panel = new Inbox();
  panel.init(app.props, cx);
  await settle();
  const draw = () => { app.clicks = {}; app.texts = []; panel.render(cx); };
  const click = async id => { assert.ok(app.clicks[id], `no click handler for ${id}: ${Object.keys(app.clicks).join(", ")}`); app.clicks[id]({}, cx); await settle(); draw(); };
  draw();
  return { panel, cx, tick, draw, click };
}

const yes = { label: "1) 예", answer: "1", recommended: true };
const no = { label: "2) 아니오", answer: "2", recommended: false };

test("it reads the board it is given, and shows the cards grouped by kind", async () => {
  const p = await open({ cards: [card("local:1", { choices: [yes, no] }), card("local:2", { kind: "awaiting_approval", actions: ["approve", "reject"] })] });
  assert.equal(board.gets, 1);
  for (const text of ["응답 필요", "승인 필요", "질문 local:1", "질문 local:2", "2건"]) assert.ok(app.texts.includes(text), text);
  assert.equal(p.panel.error, "");
});

test("picking a choice sends nothing; the send button sends the picked answer with the revision", async () => {
  const p = await open({ cards: [card("local:1", { choices: [yes, no] })], props: { open: ["local:1"] } });
  assert.ok(app.texts.includes("보내기 · 1) 예"));
  await p.click("choice-local:1-1");
  assert.equal(board.posts.length, 0);
  assert.ok(app.texts.includes("보내기 · 2) 아니오"));
  assert.ok(app.texts.includes("실제로 보내는 답: 2"));
  await p.click("send-local:1");
  assert.equal(board.posts.length, 1);
  const [{ key, body, client }] = board.posts;
  assert.equal(key, "local:1");
  assert.equal(client, "herdr-decisions");
  assert.deepEqual({ text: body.text, revision: body.revision }, { text: "2", revision: "rev-local:1" });
  assert.match(body.clientId, /^herdr-local:1-/);
  assert.ok(app.texts.some(t => t.startsWith("보냈습니다 · 2) 아니오")));
});

test("an action button sends that action only", async () => {
  const p = await open({ cards: [card("local:2", { kind: "awaiting_approval", actions: ["approve", "reject"] })], props: { open: ["local:2"] } });
  await p.click("act-local:2-reject");
  assert.deepEqual(board.posts.map(x => [x.body.action, x.body.text]), [["reject", undefined]]);
});

test("a failed send says why, and a retry of the same reply keeps its client id; a stale one does not", async () => {
  const p = await open({ cards: [card("local:1", { choices: [yes] })], props: { open: ["local:1"] } });
  board.answer = () => [500, { error: "잠시 실패" }];
  await p.click("send-local:1");
  assert.ok(app.texts.includes("잠시 실패"));
  await p.click("send-local:1");
  assert.equal(board.posts[0].body.clientId, board.posts[1].body.clientId);
  board.answer = () => [409, { error: "요청이 바뀌었습니다.", code: "stale" }];
  await p.click("send-local:1");
  await new Promise(r => setTimeout(r, 5));
  await p.click("send-local:1");
  assert.equal(board.posts.length, 4);
  assert.notEqual(board.posts[2].body.clientId, board.posts[3].body.clientId);
});

test("a hold-only card refuses any text but 보류 before sending", async () => {
  const p = await open({ cards: [card("local:3", { kind: "recheck", reply: "hold" })], props: { open: ["local:3"] } });
  // A hold card's reply box: reply is "hold", so there is no 직접 답변 button; sendText is its only way.
  assert.equal(app.clicks["write-local:3"], undefined);
  p.panel.sendText(p.panel.cards[0], "진행", p.cx);
  await settle();
  assert.equal(board.posts.length, 0);
  assert.equal(p.panel.failed["local:3"], "이전 요청에는 보류만 보낼 수 있습니다.");
});

test("the reply box sends its text from Enter", async () => {
  const p = await open({ cards: [card("local:1")], props: { open: ["local:1"] } });
  await p.click("write-local:1");
  p.panel.input.type("내일 다시", p.cx);
  p.panel.input.submit(p.cx);
  await settle();
  assert.deepEqual(board.posts.map(x => x.body.text), ["내일 다시"]);
});

test("a failed read hides the cards it read before, so none stays answerable", async () => {
  const p = await open({ cards: [card("local:1", { choices: [yes, no] })], props: { open: ["local:1"] } });
  assert.ok(app.clicks["send-local:1"]);
  board.fail = true;
  p.panel.refresh(p.cx);
  await settle();
  p.draw();
  assert.equal(p.panel.error, "boom");
  assert.equal(app.clicks["send-local:1"], undefined);
  assert.ok(!app.texts.includes("질문 local:1"));
  assert.deepEqual(p.panel.rows(), []);
});

test("a question asked again closes the reply box, so the typed text cannot answer it", async () => {
  const p = await open({ cards: [card("local:1", { headline: "배포할까요?", hold: "h1", revision: "rev1" })], props: { open: ["local:1"] } });
  await p.click("write-local:1");
  p.panel.input.type("예", p.cx);
  board.cards = [card("local:1", { headline: "DB를 지울까요?", hold: "h2", revision: "rev2" })];
  p.panel.refresh(p.cx);
  await settle();
  p.draw();
  assert.equal(p.panel.writing, null);
  assert.equal(p.panel.input.value(), "");
  p.panel.input.submit(p.cx);
  await settle();
  assert.equal(board.posts.length, 0);
  assert.ok(app.texts.some(t => t.startsWith("질문이 바뀌어")));
});

test("digit keys follow the numbers in the labels when the board lists them out of order", async () => {
  const third = { label: "3) 보류", answer: "3", recommended: true };
  const p = await open({ cards: [card("local:1", { choices: [third, yes, no] })], props: { open: ["local:1"] } });
  p.panel.handle.focus();
  p.panel.cursor = { group: "needs_input", key: "local:1" };
  p.panel.listKey({ key: "3", modifiers: {} }, p.cx);
  assert.equal(p.panel.picked["local:1"]?.answer, "3");
  p.panel.listKey({ key: "1", modifiers: {} }, p.cx);
  assert.equal(p.panel.picked["local:1"]?.answer, "1");
  assert.equal(board.posts.length, 0);
});

test("no key sends, even on an unfolded card with a recommended answer", async () => {
  const p = await open({ cards: [card("local:1", { choices: [yes, no] })], props: { open: ["local:1"] } });
  p.panel.handle.focus();
  p.panel.cursor = { group: "needs_input", key: "local:1" };
  for (const key of ["enter", "space", "1", "2", "right", "down", "up", "s", "y", "enter", "space"]) {
    p.panel.listKey({ key, modifiers: {} }, p.cx);
  }
  await settle();
  assert.equal(board.posts.length, 0);
  assert.equal(p.panel.picked["local:1"]?.answer, "2");
});

test("out of sight it does not read; shown again it reads at once", async () => {
  const p = await open({ cards: [card("local:1")], layout: tree("files") });
  assert.equal(board.gets, 0);
  p.tick(); await settle();
  assert.equal(board.gets, 0);
  app.layout = tree();
  p.draw(); await settle();
  assert.equal(board.gets, 1);
  p.tick(); await settle();
  assert.equal(board.gets, 2);
  app.visible = false;
  p.tick(); await settle();
  assert.equal(board.gets, 2);
});

test("a board that is down shows the error and no cards", async () => {
  Object.assign(app, { clicks: {}, texts: [], props: { base: "http://127.0.0.1:9" }, layout: tree(), visible: true });
  const { cx } = context();
  const panel = new Inbox();
  panel.init(app.props, cx);
  await settle();
  panel.render(cx);
  assert.equal(panel.error, "보드 서버가 꺼져 있습니다. 공장 패널에서 보드를 켜세요.");
  assert.ok(app.texts.includes("연결 끊김"));
});

test("only a 127.0.0.1 base is used; anything else falls back to the board's own address", async () => {
  const p = await open({ props: { base: "http://example.com:4311" }, layout: tree("files") });   // hidden: no read of the real board
  assert.equal(p.panel.base, "http://127.0.0.1:4311");
});
