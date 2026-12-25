/* 페이지에 적은 명령, 설정 항목, 버전이 공개된 코드와 같은지 확인한다. 실행: npm run check:facts
   비교 기준은 origin/main이다. gh CLI가 로그인되어 있으면 GitHub 릴리스 목록과도 비교한다. */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PROGRAM_DEFAULTS, newDraft, toConfigText } from "../js/domain/config.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const REPO = "cskwork/herdr-statusboard-public";
const SITE = "https://cskwork.github.io/herdr-statusboard-public/";
const problems = [];
let checked = 0;

const git = (...args) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 24 });
const released = (path) => git("show", `origin/main:${path}`);
const expect = (ok, message) => {
  checked += 1;
  if (!ok) problems.push(message);
};
const text = (html) => html.replace(/<[^>]+>/g, "").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");

const pages = Object.fromEntries(readdirSync(ROOT).filter((name) => name.endsWith(".html")).map((name) => [name, readFileSync(join(ROOT, name), "utf8")]));
const readme = released("README.md");
const sources = git("ls-tree", "-r", "--name-only", "origin/main", "src").trim().split("\n").filter((path) => path.endsWith(".rs")).map(released).join("\n");
const everything = [readme, sources, released("src/main.rs"), released("install.ps1"), released("install.sh")].join("\n");

/* 버전 */
const version = /^version = "(.+)"$/m.exec(released("Cargo.toml"))[1];
for (const [name, html] of Object.entries(pages)) {
  if (name === "404.html") continue;
  expect(html.includes(`releases/tag/v${version}">`) || html.includes(`releases/tag/v${version}" `), `${name}: 최신 버전이 v${version}이 아닙니다`);
}
expect(toConfigText(newDraft()).includes(`v${version} 기준`), `설정 만들기가 만드는 파일의 버전이 v${version}이 아닙니다`);

/* 명령어: 페이지에 적은 하위 명령이 프로그램의 도움말에 있어야 한다. */
const usage = /Usage:\n([\s\S]+?)\n\n/.exec(released("src/main.rs"))[1];
const commands = new Set([...usage.matchAll(/herdr-statusboard ([a-z-]+)/g)].map((m) => m[1]));
for (const [name, html] of Object.entries(pages)) {
  for (const [, command] of text(html.replace(/<title>.*?<\/title>/s, "")).matchAll(/herdr-statusboard ([a-z][a-z-]*)/g)) {
    expect(commands.has(command), `${name}: 없는 명령 'herdr-statusboard ${command}'`);
  }
}

/* 설정 항목: 표에 적은 이름과 기본값이 코드나 README에 있어야 하고, README 표의 항목이 빠지지 않아야 한다. */
const rows = [...pages["config.html"].matchAll(/<tr><th scope="row"><code>([A-Z_]+)<\/code><\/th><td>(.*?)<\/td>/g)];
const keys = new Set(rows.map((row) => row[1]));
for (const [, key, value] of rows) {
  expect(everything.includes(key), `config.html: 프로그램에 없는 항목 ${key}`);
  const fallback = new RegExp(`(?:default|or|py_int)\\((?:cfg, )?"${key}", "([^"]*)"`).exec(sources)?.[1];
  if (fallback) expect(text(value).includes(fallback), `config.html: ${key}의 기본값은 ${fallback}입니다`);
}
for (const [, key] of readme.matchAll(/^\| `([A-Z_]+)` \|/gm)) expect(keys.has(key), `config.html: README에 있는 ${key}가 표에 없습니다`);
for (const [key, value] of Object.entries(PROGRAM_DEFAULTS)) {
  const fallback = new RegExp(`(?:default|or|py_int)\\((?:cfg, )?"${key}", "([^"]*)"`).exec(sources)?.[1];
  if (fallback) expect(fallback === value, `js/domain/config.js: ${key}의 기본값은 ${fallback}입니다`);
}

/* 운영체제별 기능: Windows 설치기가 넣지 않는 패널은 페이지마다 macOS 전용이라고 적혀 있어야 한다. */
const windowsMods = [.../\$Mods = @\((.+)\)/.exec(released("install.ps1"))[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
const zipMods = /^for mod in (.+); do$/m.exec(released("scripts/release-assets.sh"))[1].split(" ");
expect(windowsMods.join() === zipMods.join(), "origin/main: install.ps1과 Windows zip의 패널 목록이 다릅니다");
const palette = new Map(git("ls-tree", "-r", "--name-only", "origin/main").split("\n").filter((path) => path.endsWith("/mod.json"))
  .flatMap((path) => (JSON.parse(released(path)).palette ?? []).map(({ title }) => [title, windowsMods.includes(path.split("/").at(-2))])));
const MAC_ONLY = "macOS 설치에만 들어 있습니다";
const windowsLists = {
  "index.html": /<p class="install__more">([^\n]*Windows에서 쓸 수 없습니다)/.exec(pages["index.html"])?.[1] ?? "",
  "guide.html": /<b>쓸 수 없는 기능:<\/b>([^\n]*)/.exec(pages["guide.html"])?.[1] ?? "",
};
/* Windows를 지원하기 시작한 v0.11.0보다 뒤의 릴리스만 본다. */
const laterReleases = [...pages["releases.html"].split('<section id="v0.11.0">')[0].matchAll(/<section id="(v[^"]+)">[\s\S]*?<\/section>/g)];
const cards = [...pages["index.html"].matchAll(/<h3>([^<]+)<\/h3>\s*<p>(.*?)<\/p>\s*<p class="palette"><kbd>([^<]+)<\/kbd>/g)];
expect(cards.length === 4, "index.html: 명령 팔레트 카드 네 개를 읽지 못했습니다");
for (const [, name, about, title] of cards) {
  expect(palette.has(title), `index.html: 명령 팔레트에 없는 항목 '${title}'`);
  const macOnly = palette.get(title) === false;
  expect(about.includes(MAC_ONLY) === macOnly, `index.html: ${name} 카드의 운영체제 안내가 설치기와 다릅니다`);
  for (const [page, line] of Object.entries(windowsLists)) {
    expect(line.includes(name) === macOnly, `${page}: Windows에서 쓸 수 없는 기능 목록이 설치기와 다릅니다 (${name})`);
  }
  if (!macOnly) continue;
  for (const [section, tag] of laterReleases) {
    expect(!section.includes(name) || section.includes(MAC_ONLY), `releases.html: ${tag}의 ${name}에 '${MAC_ONLY}'가 없습니다`);
  }
}

/* 복사 단추: 셸 명령이 아닌 내용(JSON)에는 붙여 넣을 곳을 따로 적어야 한다. */
for (const [name, html] of Object.entries(pages)) {
  for (const [button, id] of html.matchAll(/<button [^>]*data-copy="([^"]+)"[^>]*>/g)) {
    const json = new RegExp(`id="${id}"[^>]*><code>\\s*\\{`).test(html);
    expect(json === button.includes("data-copied="), `${name}: ${id}의 복사 안내가 내용과 맞지 않습니다`);
  }
}

/* 필요한 버전 */
const rust = /^rust-version = "(.+)"$/m.exec(released("Cargo.toml"))[1];
expect(pages["index.html"].includes(`Rust ${rust} 이상`), `index.html: 필요한 Rust 버전은 ${rust}입니다`);
expect(readme.includes("Python 3.9 이상") && pages["index.html"].includes("Python 3.9 이상"), "index.html: 필요한 Python 버전이 README와 다릅니다");

/* 문제 해결의 제목은 프로그램이 실제로 출력하는 문장이어야 한다. 셸이 내는 문장과 증상 설명(data-symptom)은 뺀다. */
const notPrinted = new Set(["herdr-statusboard: command not found", "unexpected EOF while looking for matching", "열어 둔 포트가 닫힌 것으로 나옵니다"]);
for (const [, summary] of pages["guide.html"].matchAll(/<details(?![^>]*\bdata-symptom)[^>]*><summary>(.*?)<\/summary>/g)) {
  if (notPrinted.has(summary)) continue;
  for (const part of text(summary).split(/, | \((?=15초|덮어)/)) {
    const phrase = part.replace(/\)$/, "").replace("15초", "초");
    expect(everything.includes(phrase), `guide.html: 프로그램이 출력하지 않는 문장 '${phrase}'`);
  }
}

/* 사이트 안의 링크, 파일, 앵커 */
for (const [name, html] of Object.entries(pages)) {
  const ids = (page) => new Set([...pages[page].matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  for (const [, attribute, raw] of html.matchAll(/(href|src|content)="([^"]+)"/g)) {
    if (attribute === "content" && !raw.startsWith(SITE)) continue;
    const link = raw.replace(SITE, "./").replace("/herdr-statusboard-public/", "./");
    if (!/^(\.\/|#|[\w./-]+\.(html|css|js|svg|png)\b)/.test(link)) continue;
    const [path, hash] = link.replace(/\?[^#]*/, "").split("#");
    const file = path === "" ? name : path === "./" ? "index.html" : path;
    expect(existsSync(join(dirname(join(ROOT, name)), file)), `${name}: 없는 파일 ${raw}`);
    if (hash && pages[file]) expect(ids(file).has(hash), `${name}: 없는 위치 ${raw}`);
  }
  const all = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
  expect(new Set(all).size === all.length, `${name}: 같은 id를 두 번 썼습니다`);
}

/* GitHub 릴리스 */
const seoulDate = (iso) => new Date(Date.parse(iso) + 9 * 3600e3).toISOString().slice(0, 10);
let list = null;
try {
  list = JSON.parse(execFileSync("gh", ["release", "list", "-R", REPO, "--limit", "100", "--json", "tagName,publishedAt,isLatest"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
} catch {
  console.log("건너뜀: gh CLI로 릴리스 목록을 읽지 못했습니다.");
}
for (const { tagName, publishedAt, isLatest } of list ?? []) {
  const section = new RegExp(`<section id="${tagName.replaceAll(".", "\\.")}">[\\s\\S]*?</section>`).exec(pages["releases.html"])?.[0];
  expect(Boolean(section), `releases.html: ${tagName}이 없습니다`);
  if (!section) continue;
  expect(section.includes(`datetime="${seoulDate(publishedAt)}"`), `releases.html: ${tagName}의 날짜는 ${seoulDate(publishedAt)}입니다`);
  expect(section.includes('class="tag"') === isLatest, `releases.html: '최신' 표시가 ${tagName}에서 맞지 않습니다`);
}

if (problems.length) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log(`확인한 항목 ${checked}개가 모두 v${version}과 같습니다.`);
