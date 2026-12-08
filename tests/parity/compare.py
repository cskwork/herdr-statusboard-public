"""Compare the legacy CLI and the Rust CLI in an isolated fixture home."""

import difflib
import functools
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from itertools import product
import json
import os
from pathlib import Path
import pty
import re
import select
import shutil
import signal
import socket
import sqlite3
import subprocess
import sys
import tempfile
import termios
import threading
import time

FIXTURES = Path(__file__).resolve().parent
ROOT = FIXTURES.parent.parent
BASELINE = Path(os.environ.get("PARITY_BASELINE", "/tmp/hsb-rust/baseline")).resolve()
OLD = BASELINE / "bin/herdr-statusboard"
NEW = Path(os.environ.get("PARITY_BINARY", ROOT / "target/release/herdr-statusboard")).resolve()
NORMAL = {"foreground": {"name": "zsh", "argv": ["-zsh", "-l"]}}
OLD_VERSION = b"0.6.0"
NEW_VERSION = re.search(r'(?m)^version = "([^"]+)"', (ROOT / "Cargo.toml").read_text()).group(1).encode()


def dump(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False))


def fixture(name):
    return json.loads((FIXTURES / name).read_text())


def normalize(data, version=False):
    # Match only the display forms that are generated from the current clock.
    data = re.sub(r"\d{4}-\d{2}-\d{2} \d\d:\d\d:\d\d(?= 갱신)".encode(), b"<clock>", data)
    data = re.sub(r"\d\d:\d\d(?= 확인)".encode(), b"<clock>", data)
    data = re.sub(rb'("checkedAt": ")[^"\n]+(")', rb"\1<clock>\2", data)
    # The legacy CLI prints python3 argparse and jq errors whose wording depends on the installed
    # version. Fold the older spellings into the newer ones.
    data = re.sub(rb"\(choose from '([^)]*)'\)",
                  lambda m: b"(choose from " + m.group(1).replace(b"', '", b", ") + b")", data)
    data = re.sub(rb'with string \("([^"\n]*)"\)', rb'with string "\1"', data)
    if version:
        versions = b"|".join(re.escape(v) for v in [OLD_VERSION, NEW_VERSION])
        data = re.sub(rb"(?m)^herdr-statusboard (?:" + versions + rb")$", b"herdr-statusboard <version>", data)
    return data


def run_captured(binary, args, env, cwd):
    with subprocess.Popen([binary, *args], env=env, cwd=cwd, stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True) as proc:
        try:
            out, err = proc.communicate(timeout=40)
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGTERM)
            try:
                proc.communicate(timeout=2)
            except subprocess.TimeoutExpired:
                os.killpg(proc.pid, signal.SIGKILL)
                proc.communicate(timeout=2)
            raise
        return proc.returncode if proc.returncode >= 0 else 128 - proc.returncode, out, err


class Server(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/slow":
            time.sleep(1.25)
        code = {"/missing": 404, "/redirect": 302}.get(self.path, 200)
        self.send_response(code)
        if code == 302:
            self.send_header("Location", "/match")
        self.end_headers()
        try:
            self.wfile.write(b"prefix OK|yes suffix\n")
        except (BrokenPipeError, ConnectionResetError):
            pass

    def log_message(self, *_):
        pass


class FixtureHTTPServer(ThreadingHTTPServer):
    # The board starts all six requests at once. The default backlog holds only five.
    request_queue_size = 32


def run_terminal(binary, args, env, cwd, cycle=False):
    master, slave = pty.openpty()
    attrs = termios.tcgetattr(slave)
    attrs[1] &= ~termios.OPOST
    termios.tcsetattr(slave, termios.TCSANOW, attrs)
    with subprocess.Popen([binary, *args], env=env, cwd=cwd, stdin=subprocess.DEVNULL,
                          stdout=slave, stderr=subprocess.PIPE, start_new_session=True) as proc:
        os.close(slave)
        chunks = bytearray()
        sent_winch = False
        stopped = False
        deadline = time.monotonic() + 15
        try:
            while time.monotonic() < deadline:
                readable, _, _ = select.select([master], [], [], 0.05)
                if readable:
                    try:
                        block = os.read(master, 65536)
                    except OSError as exc:
                        if exc.errno != 5:
                            raise
                        break
                    if not block:
                        break
                    chunks.extend(block)
                    if cycle and not sent_winch and chunks.count(b'\x1b[H') == 1:
                        os.kill(proc.pid, signal.SIGWINCH)
                        sent_winch = True
                    if cycle and not stopped and chunks.count(b'\x1b[H') >= 3:
                        os.kill(proc.pid, signal.SIGTERM)
                        stopped = True
            else:
                raise AssertionError(f"PTY fixture timed out for {binary}")
            stderr = proc.stderr.read()
            code = proc.wait(timeout=3)
        finally:
            os.close(master)
            if proc.poll() is None:
                os.killpg(proc.pid, signal.SIGTERM)
                try:
                    proc.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    os.killpg(proc.pid, signal.SIGKILL)
        if cycle:
            assert sent_winch and stopped and chunks.count(b'\x1b[H') == 3, chunks
        return code if code >= 0 else 128 - code, bytes(chunks), stderr


class Suite:
    def __init__(self, root, http_port, closed_port, selected):
        self.root = Path(root)
        self.http_port = str(http_port)
        self.closed_port = str(closed_port)
        self.selected = selected
        self.count = 0
        self.failed = []
        self.python = Path(sys.executable).resolve()
        self.jq = shutil.which("jq")
        if not self.jq:
            raise SystemExit("Baseline fixtures require jq on PATH.")

    def compare(self, name, args, config="", setup=None, settings=None, tty=False,
                cycle=False, version=False, log=False, expect=None, inspect=None):
        if self.selected and not any(word in name for word in self.selected):
            return
        self.count += 1
        results = []
        for binary in [OLD, NEW]:
            sandbox = self.root / "case"
            if sandbox.exists():
                shutil.rmtree(sandbox)
            home, tools, work = [sandbox / part for part in ["home", "bin", "work"]]
            for path in [home, tools, work]:
                path.mkdir(parents=True)
            for tool in ["herdr-app", "jk", "scheduler", "scheduler-ok", "scheduler-bad", "security"]:
                (tools / tool).symlink_to(FIXTURES / "fake.py")
            (tools / "python3").symlink_to(self.python)
            (tools / "jq").symlink_to(self.jq)
            cfg = home / ".config/herdr-statusboard/config"
            if config is not None:
                cfg.parent.mkdir(parents=True)
                cfg.write_text(config)
            env = {
                "HOME": str(home),
                "PATH": f"{tools}:/usr/bin:/bin:/usr/sbin:/sbin",
                "PWD": str(work),
                "LC_ALL": "en_US.UTF-8",
                "TZ": "UTC",
                "HERDR_APP": str(tools / "herdr-app"),
                "FIXTURES": str(FIXTURES),
                "HTTP_PORT": self.http_port,
                "CLOSED_PORT": self.closed_port,
                "FAKE_ENTRY": str(binary),
                "FAKE_LOG": str(sandbox / "argv"),
                "FAKE_STATE": str(sandbox / "created"),
                "FAKE_LS": str(sandbox / "ls.json"),
                "FAKE_CREATED": str(sandbox / "created.json"),
                "TIMEOUT_LOG": str(sandbox / "timeout"),
                "INTERVAL_LOG": str(sandbox / "intervals"),
                "AGY_BIN": str(tools / "missing-agy"),
                "CLAUDE_BIN": str(tools / "missing-claude"),
                "CODEX_BIN": str(tools / "missing-codex"),
                "KIRO_BIN": str(tools / "missing-kiro"),
            }
            if settings:
                env.update(settings)
            if setup:
                setup(sandbox, env)
            try:
                if tty:
                    result = run_terminal(binary, args, env, work, cycle)
                else:
                    result = run_captured(binary, args, env, work)
                code, stdout, stderr = result
                if version:
                    expected = OLD_VERSION if binary == OLD else NEW_VERSION
                    assert b"herdr-statusboard " + expected in stdout + stderr
                if expect:
                    assert code == expect[0], (code, stdout, stderr)
                    assert expect[1] in stdout + stderr, (stdout, stderr)
                extras = []
                if log:
                    argv = Path(env["FAKE_LOG"])
                    extras.append(argv.read_bytes() if argv.exists() else b"")
                if inspect:
                    extras.extend(inspect(sandbox, env, stdout, binary))
                results.append((code, normalize(stdout, version), normalize(stderr, version), *extras))
            except (AssertionError, subprocess.TimeoutExpired) as exc:
                self.failed.append(name)
                print(f"FAIL {name} ({binary}): {exc}", file=sys.stderr)
                return
        if results[0] != results[1]:
            self.failed.append(name)
            print(f"FAIL {name}", file=sys.stderr)
            for label, old, new in zip(["exit", "stdout", "stderr", "artifact", "artifact"], *results):
                if old != new:
                    if isinstance(old, bytes):
                        before = old.decode(errors="backslashreplace").splitlines(keepends=True)
                        after = new.decode(errors="backslashreplace").splitlines(keepends=True)
                        sys.stderr.writelines(difflib.unified_diff(before, after, f"old {label}", f"new {label}"))
                    else:
                        print(f"{label}: {old} != {new}", file=sys.stderr)
        else:
            print(f"PASS {name}")


def cli_cases(s):
    for flag in [[], ["help"], ["-h"], ["--help"], ["version"], ["-V"], ["--version"], ["oops"]]:
        s.compare("cli " + str(flag), flag, config=None, version=True)
    def copied(name, sandbox, _env, _out, binary):
        # Each side must copy its own bundled example; the examples may differ between releases.
        value = (sandbox / "home/.config/herdr-statusboard/config").read_bytes()
        source = BASELINE if binary == OLD else ROOT
        example = source / f"examples/{name}.conf"
        assert example.is_file() and value == example.read_bytes(), name
        return [f"copied examples/{name}.conf".encode()]
    for path in sorted((BASELINE / "examples").glob("*.conf")):
        s.compare(f"init {path.stem}", ["init", path.stem], config=None,
                  inspect=functools.partial(copied, path.stem))
    s.compare("init default", ["init"], config=None, inspect=functools.partial(copied, "minimal"))
    s.compare("init existing", ["init"], config="TITLE=keep\n", expect=(1, "이미 있습니다".encode()))
    s.compare("init unknown", ["init", "unknown"], version=True)
    for cmd in ["env", "factory", "up", "replace-bottom"]:
        s.compare(f"{cmd} missing config", [cmd, "--once"] if cmd in ["env", "factory"] else [cmd], config=None)
    s.compare("relative config path", ["env", "--once"], settings={"HERDR_STATUSBOARD_CONFIG": "../home/.config/herdr-statusboard/config"})
    s.compare("xdg config path", ["help"], settings={"XDG_CONFIG_HOME": "relative-xdg"}, version=True)
    s.compare("config stdout, heredoc and unset", ["env", "--once"],
              config="printf 'config output\\n'\nunset QUOTA_PROVIDERS\nA=custom\nCOMMAND_CHECKS='x|y||echo \"$A\"'\n")
    s.compare("replace unknown flag", ["replace-bottom", "--bad"], config=None)
    s.compare("up invalid bottom", ["up"], config="BOTTOM_PANE=x")
    s.compare("up invalid quota pane", ["up"], config="QUOTA_PANE=x")
    s.compare("env invalid quota pane", ["env", "--once"], config="QUOTA_PANE=x")
    s.compare("env ignores bottom validation", ["env", "--once"], config="BOTTOM_PANE=x")
    s.compare("factory disabled feed", ["factory", "--once"])
    for name, value in [("INTERVAL", "00"), ("CHECK_TIMEOUT", "abc"), ("QUOTA_INTERVAL", "-1"),
                        ("QUOTA_TIMEOUT", "0"), ("COMMAND_CHECKS", "그룹|name|+3|true")]:
        s.compare(f"env invalid {name}", ["env", "--once"], config=f"{name}='{value}'")
    for key, value in [("FACTORY_INTERVAL", "0"), ("FACTORY_STALE_MIN", "-1"), ("FACTORY_RUNS", "-2")]:
        s.compare(f"factory invalid {key}", ["factory", "--once"], config=f"FACTORY_FEED=fake\n{key}={value}")
    for key, value in [("QUOTA_INTERVAL", "0"), ("QUOTA_TIMEOUT", "no"), ("QUOTA_STALE_MIN", "-1"),
                       ("QUOTA_WARN_PCT", "101"), ("QUOTA_CRIT_PCT", "0"),
                       ("QUOTA_ACCOUNTS", " UNKNOWN "), ("QUOTA_METRIC", "percent")]:
        s.compare(f"quota invalid {key}", ["quota", "--json"], config=f"{key}='{value}'")
    for args in [["--nope"], ["--color=maybe"], ["--color"], ["--once=true"], ["--col", "never"], ["--help"]]:
        s.compare(f"quota option {args}", ["quota", "--once", *args], config="QUOTA_PROVIDERS=''\n", expect=None if args == ["--col", "never"] else (2, b"error:"))


def codex_home(sandbox, _env):
    target = sandbox / "home/.codex/sessions/2026/session.jsonl"
    target.parent.mkdir(parents=True)
    target.write_bytes((FIXTURES / "codex.jsonl").read_bytes())


def quota_home(sandbox, env):
    codex_home(sandbox, env)
    home = sandbox / "home"
    backup = home / ".claude-swap-backup"
    dump(backup / "sequence.json", fixture("claude-sequence.json"))
    dump(backup / "cache/usage.json", fixture("claude-usage.json"))
    dump(backup / "cache/subscription_plans.json", {
        "same@example.invalid\none": {"plan": {"organizationType": "claude_max"}},
        "same@second.invalid\ntwo": {"plan": {"planDisplayName": "Pro 이름이 매우 긴 구독 플랜 표시"}},
    })
    database = home / "kiro.sqlite"
    with sqlite3.connect(database) as db:
        db.execute("CREATE TABLE auth_kv(key TEXT PRIMARY KEY, value TEXT)")
        db.execute("INSERT INTO auth_kv VALUES (?, ?)",
                   ("kirocli:odic:token", '{"access_token":"synthetic-fixture","expires_at":"2000-01-01T00:00:00Z"}'))
    env["KIRO_DB_PATH"] = str(database)
    env["AGY_BIN"] = str(FIXTURES / "agy")


def quota_cases(s):
    for mode, metric in product(["ok", "active", "all"], ["used", "remaining"]):
        config = f'QUOTA_PROVIDERS="auto"\nQUOTA_ACCOUNTS={mode}\nQUOTA_METRIC={metric}\n'
        for args in [["--once"], ["--json"], ["--section", "--color=never"], ["--section", "--color=always"]]:
            s.compare(f"quota {mode} {metric} {args}", ["quota", *args], config, setup=quota_home)
    s.compare("quota missing providers/tools", ["quota", "--json"], 'QUOTA_PROVIDERS="claude,codex,agy,kiro"')
    s.compare("quota disabled section", ["quota", "--section", "--json"], "QUOTA_PROVIDERS=''")
    s.compare("quota missing config defaults to auto", ["quota", "--once"], None, setup=codex_home)
    s.compare("quota provider aliases and dedupe", ["quota", "--json"],
              'QUOTA_PROVIDERS="antigravity,kiro-cli,claude-code,claudecode,codex,claude,other"', setup=quota_home)

    def installed_without_login(p, env):
        for name, var in [("claude", "CLAUDE_BIN"), ("codex", "CODEX_BIN"), ("kiro-cli", "KIRO_BIN")]:
            target = p / "bin" / name
            target.symlink_to("/usr/bin/true")
            env[var] = str(target)
    for show in ["0", "1"]:
        s.compare(f"quota unsupported={show}", ["quota", "--json"],
                  f"QUOTA_PROVIDERS=auto\nQUOTA_SHOW_UNSUPPORTED={show}", setup=installed_without_login)

    def credentials(p, env):
        dump(p / "home/.claude/.credentials.json", {"claudeAiOauth": {"accessToken": "synthetic-fixture", "subscriptionType": "pro"}})
        env["https_proxy"] = f"http://127.0.0.1:{env['CLOSED_PORT']}"
    s.compare("quota Claude credentials offline", ["quota", "--json"], "QUOTA_PROVIDERS=claude\nQUOTA_TIMEOUT=1", setup=credentials)

    def keychain(_p, env):
        env["FAKE_KEYCHAIN"] = '{"claudeAiOauth":{"accessToken":"synthetic-fixture"}}'
        env["https_proxy"] = f"http://127.0.0.1:{env['CLOSED_PORT']}"
    s.compare("quota Claude keychain offline", ["quota", "--once"], "QUOTA_PROVIDERS=claude\nQUOTA_TIMEOUT=1", setup=keychain)

    def registry(p, _env):
        dump(p / "home/.codex/accounts/registry.json", {
            "active_account_key": "key-a",
            "accounts": [{"account_key": "key-a", "email": "a@example.invalid", "alias": "alt", "plan": "plus"},
                         {"account_key": "key-b", "email": "b@example.invalid"}],
        })
    s.compare("quota Codex registry missing credentials", ["quota", "--json"], "QUOTA_PROVIDERS=codex", setup=registry)
    for mode in ["trust", "login", "startup", "error"]:
        s.compare(f"quota AGY {mode}", ["quota", "--json"], "QUOTA_PROVIDERS=agy",
                  settings={"AGY_BIN": str(FIXTURES / "agy"), "FAKE_AGY_MODE": mode}, expect=(0, b"agy-usage"))
    s.compare("quota AGY inherited SIGPIPE", ["quota", "--json"], "QUOTA_PROVIDERS=agy",
              settings={"AGY_BIN": str(FIXTURES / "agy"), "FAKE_AGY_MODE": "sigpipe"}, expect=(0, b"GEMINI MODELS"))

    def agy_terminal(p, env):
        codex_home(p, env)
        target = p / "bin/agy-tty"
        target.symlink_to(FIXTURES / "fake.py")
        env["AGY_BIN"] = str(target)
        env["QUOTA_AGY_CWD"] = str(p / "work")
    s.compare("quota AGY controlling terminal alongside other providers", ["quota", "--json"],
              "QUOTA_PROVIDERS=claude,codex,agy,kiro", setup=agy_terminal, expect=(0, b"GEMINI MODELS"))

    if sys.platform == "darwin":
        def forced_fork_failure(p, env):
            agy_terminal(p, env)
            # Inject only into the Rust parent. The baseline still supplies the expected output.
            if env["FAKE_ENTRY"] == str(NEW):
                dylib = p / "deny-fork.dylib"
                subprocess.run(["/usr/bin/cc", "-Wall", "-Wextra", "-Werror", "-dynamiclib",
                                FIXTURES / "deny-fork.c", "-o", dylib], check=True)
                env["DYLD_INSERT_LIBRARIES"] = str(dylib)
                env["PARITY_FORK_MARKER"] = str(p / "interposer-loaded")

        def check_loaded(_p, env, _out, _binary):
            if "PARITY_FORK_MARKER" in env:
                assert Path(env["PARITY_FORK_MARKER"]).is_file(), "fork interposer failed to load"
            return []

        s.compare("quota AGY survives injected fork-child SIGKILL", ["quota", "--json"],
                  "QUOTA_PROVIDERS=claude,codex,agy,kiro", setup=forced_fork_failure,
                  inspect=check_loaded, expect=(0, b"GEMINI MODELS"))
    s.compare("quota refresh and WINCH", ["quota"], "QUOTA_PROVIDERS=codex\nQUOTA_INTERVAL=1\n",
              setup=codex_home, tty=True, cycle=True, expect=(143, b"Codex"))


def env_cases(s):
    config = (FIXTURES / "env.conf").read_text()

    def child_terminated(p, _env, _out, _binary):
        log = (p / "timeout").read_bytes()
        assert log == b"child terminated\n", log
        return [log]
    s.compare("env HTTP, ports, Jenkins, commands and inline quota", ["env", "--once"], config, setup=codex_home,
              inspect=child_terminated, tty=True)
    s.compare("env side quota suppressed", ["env", "--once"], config + "\nQUOTA_PANE=side\n", setup=codex_home)
    s.compare("env quota providers disabled", ["env", "--once"], config + "\nQUOTA_PROVIDERS=''\n", setup=codex_home)
    s.compare("env inline quota invalid setting", ["env", "--once"],
              "QUOTA_PROVIDERS=codex\nQUOTA_PANE=inline\nQUOTA_METRIC=unsupported\n", setup=codex_home)
    s.compare("env Jenkins executable missing", ["env", "--once"], "JENKINS_JOBS=x\\|y\nJK_BIN=missing-jk")

    def mixed_path(_p, env):
        env["PATH"] = os.fsdecode(b"missing-\xff") + os.pathsep + env["PATH"]
    s.compare("env Jenkins with non-UTF-8 PATH component", ["env", "--once"],
              "JENKINS_JOBS='fixture|passed'\n", setup=mixed_path, expect=(0, b"SUCCESS"))
    s.compare("env decimal intervals", ["env", "--once"], "INTERVAL=0060\nCHECK_TIMEOUT=01\nCOMMAND_CHECKS='x|y|0120|true'\n")
    s.compare("env sourced timezone", ["env", "--once"], "TZ=Asia/Seoul\nJENKINS_JOBS='fixture|passed'\n",
              expect=(0, b"01-02 21:34"))

    def intervals(p, _env, _out, _binary):
        log = (p / "intervals").read_bytes()
        assert log == b"slow\n", log
        return [log]
    s.compare("env refresh and WINCH preserve per-check intervals", ["env"],
              "INTERVAL=1\nCOMMAND_CHECKS='check|slow|3|echo slow >> \"$INTERVAL_LOG\"; echo cached'\n",
              tty=True, cycle=True, inspect=intervals, expect=(143, b"cached"))


def factory_cases(s):
    def feed(p, env):
        payload = fixture("feed.json")
        # Future by under one minute, so the generated time stays fresh through both runs.
        payload["generatedAt"] = env.pop("FIXTURE_GENERATED", "2099-10-22T12:34:00Z")
        dump(p / "home/feed.json", payload)

    config = 'FACTORY_FEED=~/feed.json\nSCHED_CMD="scheduler \'fixture account\'"\n'
    s.compare("factory fresh feed, health, runs and schedule problems", ["factory", "--once"], config, setup=feed, tty=True)
    s.compare("factory stale feed", ["factory", "--once"], config, setup=feed,
              settings={"FIXTURE_GENERATED": "2000-01-01T12:00:00Z"}, expect=(0, "오래됨".encode()))
    s.compare("factory no runs, alternate health and healthy scheduler", ["factory", "anything", "--once"],
              config + "FACTORY_RUNS=0\nFACTORY_HEALTH_TITLE=숨김\nSCHED_CMD=scheduler-ok\n", setup=feed)
    s.compare("factory missing feed file", ["factory", "--once"], config)
    s.compare("factory unreadable scheduler data", ["factory", "--once"], config + "SCHED_CMD=scheduler-bad\n", setup=feed)
    s.compare("factory missing scheduler", ["factory", "--once"], config + "SCHED_CMD=missing-scheduler\n", setup=feed)
    s.compare("factory refresh and WINCH", ["factory"], "FACTORY_FEED=~/feed.json\nFACTORY_INTERVAL=1\n",
              setup=feed, tty=True, cycle=True, expect=(143, "공장 가동".encode()))


def layout(terms, tab="상황판", name="상황판"):
    return {"spaces": [{"name": name, "tabs": [{"name": tab, "terminals": terms}]}]}


TOP = {"terminal": "top-terminal", "pane": "top-pane"}
BOTTOM = {"terminal": "bottom-terminal", "pane": "bottom-pane"}


def app_setup(existing=None, hc=NORMAL, conflict=False):
    def setup(p, env):
        dump(Path(env["FAKE_LS"]), existing if existing is not None else {"spaces": []})
        dump(Path(env["FAKE_CREATED"]), layout([TOP]))
        if hc is not None:
            (p / "bin/hc").symlink_to(FIXTURES / "fake.py")
            env["FAKE_HC"] = json.dumps(hc) if hc != "" else ""
        if conflict:
            (p / "home/.config/herdr-app/mods/statusboard-agents").mkdir(parents=True)
    return setup


def assert_mod(p, _env, _out, _binary):
    mod = p / "home/.config/herdr-app/mods/statusboard-agents"
    assert (mod / ".herdr-statusboard-managed").is_file()
    return [(mod / "mod.json").read_bytes(), (mod / "main.js").read_bytes()]


def assert_replace(p, env, out, binary):
    actions = [json.loads(line)[1:] for line in Path(env["FAKE_LOG"]).read_text().splitlines()]
    assert actions[:4] == [["ls"], ["get", "bottom-terminal", "--json"],
                           ["do", "pane.split", "--direction", "down", "--pane", "bottom-pane", "--mod", "statusboard-agents"],
                           ["do", "pane.close", "--pane", "bottom-pane"]], actions
    return assert_mod(p, env, out, binary)


def herdr_cases(s):
    for factory, bottom, quota in product([False, True], ["agents", "shell", "none"], ["side", "inline"]):
        config = f"FACTORY_FEED={'feed.json' if factory else ''}\nBOTTOM_PANE={bottom}\nQUOTA_PANE={quota}\nQUOTA_PROVIDERS=codex\n"
        s.compare(f"up factory={factory} bottom={bottom} quota={quota}", ["up"], config, setup=app_setup(), log=True,
                  inspect=assert_mod if bottom == "agents" else None)
    s.compare("up existing space", ["up"], setup=app_setup(layout([TOP, BOTTOM])), log=True, inspect=assert_mod)
    s.compare("up unmanaged mod", ["up"], setup=app_setup(conflict=True), log=True)
    s.compare("up malformed ls schema", ["up"], setup=app_setup({}), log=True)
    s.compare("up no pane after creation", ["up"], setup=lambda p, e: (app_setup()(p, e), dump(Path(e["FAKE_CREATED"]), {"spaces": []})), log=True)
    for no_focus in [False, True]:
        s.compare(f"replace success no-focus={no_focus}", ["replace-bottom"] + (["--no-focus"] if no_focus else []),
                  setup=app_setup(layout([TOP, BOTTOM])), log=True, inspect=assert_replace)
    for label, existing, info, config in [
        ("missing tab", layout([TOP, BOTTOM], tab="other"), NORMAL, ""),
        ("already replaced", layout([TOP]), NORMAL, ""),
        ("bottom pane missing", layout([TOP, {"terminal": "bottom-terminal"}]), NORMAL, ""),
        ("hc missing", layout([TOP, BOTTOM]), None, ""),
        ("hc empty", layout([TOP, BOTTOM]), "", ""),
        ("agent running", layout([TOP, BOTTOM]), {"status": {"state": "working"}}, ""),
        ("malformed agent status", layout([TOP, BOTTOM]), {"status": "working"}, ""),
        ("foreground process", layout([TOP, BOTTOM]), {"foreground": {"name": "vim"}}, ""),
        ("shell script", layout([TOP, BOTTOM]), {"foreground": {"name": "bash", "argv": ["bash", "script"]}}, ""),
        ("bottom setting shell", layout([TOP, BOTTOM]), NORMAL, "BOTTOM_PANE=shell"),
        ("invalid quota pane", layout([TOP, BOTTOM]), NORMAL, "QUOTA_PANE=bad"),
    ]:
        s.compare(f"replace {label}", ["replace-bottom"], config, setup=app_setup(existing, info), log=True)
    for action in ["SPLIT", "CLOSE"]:
        s.compare(f"replace {action.lower()} failed", ["replace-bottom"],
                  setup=app_setup(layout([TOP, BOTTOM])), settings={f"FAKE_{action}_ERROR": "1"}, log=True)


def main():
    for path in [OLD, NEW]:
        if not path.is_file():
            raise SystemExit(f"Missing executable {path}. Build with cargo build --release --locked.")
    with tempfile.TemporaryDirectory(prefix="herdr-parity-") as scratch, socket.socket() as closed:
        # Hold a local, non-listening socket so the connection-failure port cannot be claimed.
        closed.bind(("127.0.0.1", 0))
        with FixtureHTTPServer(("127.0.0.1", 0), Server) as server:
            server.daemon_threads = False
            server_thread = threading.Thread(target=server.serve_forever)
            server_thread.start()
            try:
                suite = Suite(scratch, server.server_port, closed.getsockname()[1], sys.argv[1:])
                cli_cases(suite)
                env_cases(suite)
                quota_cases(suite)
                factory_cases(suite)
                herdr_cases(suite)
            finally:
                server.shutdown()
                server_thread.join()
    print(f"{suite.count - len(suite.failed)}/{suite.count} parity cases passed")
    return int(bool(suite.failed) or suite.count == 0)


if __name__ == "__main__":
    sys.exit(main())
