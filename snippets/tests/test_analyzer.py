import json
import os
import plistlib
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path


CLI = Path(__file__).resolve().parents[1] / "bin" / "herdr-prompt-snippets"

FAKE_PROVIDER = """\
import json
import os
from pathlib import Path
import sys
import time

provider = Path(sys.argv[0]).name
args = sys.argv[1:]
root = Path(os.environ['HOME'])
call = {'provider': provider, 'args': args, 'cwd': str(Path.cwd())}
if provider == 'codex':
    call['schema'] = json.loads(Path(args[args.index('--output-schema') + 1]).read_text())
    call['prompt'] = sys.stdin.read()
elif provider == 'agy':
    call['prompt'] = next(arg[3:] for arg in args if arg.startswith('-p='))
else:
    call['prompt'] = args[-1]
with (root / 'provider-calls.jsonl').open('a', encoding='utf-8') as log:
    log.write(json.dumps(call) + '\\n')

gate = root / 'provider-gate'
if gate.exists():
    deadline = time.monotonic() + 15
    while gate.exists():
        if time.monotonic() >= deadline:
            sys.exit('Timed out waiting for test gate')
        time.sleep(0.02)
if (root / 'provider-fails').exists():
    print('synthetic provider failure: ' + call['prompt'], file=sys.stderr)
    sys.exit(7)

reply = (root / 'provider-reply.json').read_text(encoding='utf-8')
if provider == 'codex':
    output_flag = '-o' if '-o' in args else '--output-last-message'
    Path(args[args.index(output_flag) + 1]).write_text(reply, encoding='utf-8')
    print('synthetic diagnostic output distinct from the final message')
else:
    print(reply)
"""


class AnalyzerCliTests(unittest.TestCase):
    def setUp(self):
        home = tempfile.TemporaryDirectory(prefix="herdr snippets test ")
        self.addCleanup(home.cleanup)
        self.home = Path(home.name).resolve()
        self.config = self.home / "config"
        self.state = self.home / "state"
        self.launch_agents = self.home / "launch-agents"
        self.bin = self.home / ".local" / "bin"
        self.bin.mkdir(parents=True)
        self.link = self.bin / CLI.name
        self.link.symlink_to(CLI)
        (self.bin / "python3").symlink_to(sys.executable)
        self.env = {
            "HOME": str(self.home),
            "PATH": os.pathsep.join([str(self.bin), "/usr/bin", "/bin"]),
            "TMPDIR": str(self.home),
            "PYTHONIOENCODING": "utf-8",
            "PYTHONUTF8": "1",
            "HERDR_SNIPPETS_CONFIG_DIR": str(self.config),
            "HERDR_SNIPPETS_STATE_DIR": str(self.state),
            "HERDR_SNIPPETS_LAUNCH_AGENTS_DIR": str(self.launch_agents),
            "HERDR_SNIPPETS_SKIP_LAUNCHCTL": "1",
            "XDG_CONFIG_HOME": str(self.home / "xdg-config"),
            "XDG_STATE_HOME": str(self.home / "xdg-state"),
        }
        self.history = self.home / "synthetic-history.jsonl"
        self.reply = self.home / "provider-reply.json"
        self.calls = self.home / "provider-calls.jsonl"
        self.gate = self.home / "provider-gate"
        self.addCleanup(self.gate.unlink, missing_ok=True)
        self.fake_tool("launchctl", "raise SystemExit('unexpected launchctl invocation')\n")
        for name in ("codex", "agy", "claude"):
            self.fake_tool(name, FAKE_PROVIDER)

    def fake_tool(self, name, script):
        path = self.bin / name
        path.write_text("#!/usr/bin/env python3\n" + script, encoding="utf-8")
        path.chmod(0o755)

    def configure(self, top_k=10, **analyzer):
        self.config.mkdir(exist_ok=True)
        self.write_json(self.config / "config.json", {
            "version": 1,
            "top_k": top_k,
            "lookback_days": 90,
            "analyzer": {
                "provider": "codex",
                "model": "gpt-6.2-astra",
                "reasoning_effort": "medium",
                "timeout_sec": 10,
                **analyzer,
            },
            "sources": [{
                "name": "fixtures",
                "path": str(self.history),
                "field": "text",
                "ts_field": "ts",
                "enabled": True,
            }],
        })

    def seed_history(self, *weighted_texts):
        timestamp = int(time.time())
        entries = [
            json.dumps({"text": phrase, "ts": timestamp})
            for phrase, count in weighted_texts
            for _ in range(count)
        ]
        self.history.write_text("\n".join(entries) + "\n", encoding="utf-8")

    def run_cli(self, *args):
        return subprocess.run(
            [str(self.link), *args], cwd=self.home, env=self.env,
            stdin=subprocess.DEVNULL, capture_output=True, encoding="utf-8", timeout=15,
        )

    def cli(self, *args):
        result = self.run_cli(*args, "--json")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        payload = json.loads(result.stdout)
        self.assertIs(payload["ok"], True)
        return payload

    def failed_cli(self, *args):
        result = self.run_cli(*args, "--json")
        self.assertNotEqual(result.returncode, 0, result.stdout)
        for output in (result.stdout, result.stderr):
            try:
                payload = json.loads(output)
            except json.JSONDecodeError:
                continue
            self.assertIs(payload["ok"], False)
            self.assertTrue(payload["error"])
            return payload["error"]
        self.assertTrue(result.stderr.strip(), result.stdout)
        return result.stderr

    @staticmethod
    def write_json(path, value):
        path.write_text(json.dumps(value), encoding="utf-8")

    @staticmethod
    def read_json(path):
        return json.loads(path.read_text(encoding="utf-8"))

    def provider_reply(self):
        self.write_json(self.reply, {"snippets": [{
            "title": "Review fixture", "text": "Review fixture output", "count": 3,
            "tags": ["qa"],
        }]})

    def provider_calls(self):
        return [json.loads(line) for line in self.calls.read_text(encoding="utf-8").splitlines()]

    def test_version_and_list_work_through_installed_symlink_from_another_directory(self):
        result = self.run_cli("version")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), "herdr-prompt-snippets 0.2.0")
        self.assertEqual(self.cli("version"), {"ok": True, "version": "0.2.0"})
        listed = self.cli("list")
        self.assertEqual(listed["version"], "0.2.0")
        self.assertEqual(listed["config"]["top_k"], 10)
        self.assertEqual(listed["config"]["analyzer"]["provider"], "claude")
        self.assertEqual(listed["config"]["analyzer"]["model"], "haiku")
        self.assertEqual(listed["store"]["snippets"], [])
        self.assertIs(listed["analysis_status"]["running"], False)
        self.assertIs(listed["schedule_status"]["enabled"], False)
        self.assertFalse(self.calls.exists())

    def test_partial_config_inherits_analyzer_source_and_schedule_defaults(self):
        self.config.mkdir()
        self.write_json(self.config / "config.json", {
            "analyzer": {"provider": "local"},
            "sources": [{"name": "codex", "path": str(self.history)}],
            "schedule": {"time": "14:05"},
        })
        self.seed_history(("Review fixture output", 3))
        listed = self.cli("list")
        config = listed["config"]
        self.assertEqual(config["top_k"], 10)
        self.assertEqual(config["analyzer"], {
            "provider": "local", "model": "haiku",
            "reasoning_effort": "medium", "timeout_sec": 180,
        })
        self.assertEqual(config["sources"], [{
            "name": "codex", "path": str(self.history), "field": "text", "ts_field": "ts", "enabled": True,
        }])
        schedule = listed["schedule_status"]
        self.assertEqual((schedule["enabled"], schedule["cadence"], schedule["time"], schedule["weekday"]),
                         (False, "daily", "14:05", 1))
        self.assertEqual(self.cli("analyze")["store"]["snippets"][0]["count"], 3)

    def test_codex_uses_model_effort_and_schema_and_reads_final_message_file(self):
        self.configure()
        self.seed_history(("Review fixture output", 3), ("Run checks again", 2))
        self.provider_reply()
        result = self.cli("analyze")

        call, = self.provider_calls()
        args = call["args"]
        self.assertEqual(call["provider"], "codex")
        cwd = Path(call["cwd"])
        self.assertEqual(cwd.parent, self.home)
        self.assertEqual(args, [
            "exec", "-m", "gpt-6.2-astra", "-c", "model_reasoning_effort=medium",
            "-s", "read-only", "--ephemeral", "--skip-git-repo-check", "-C", str(cwd),
            "--output-schema", str(cwd / "schema.json"), "-o", str(cwd / "output.json"), "-",
        ])
        candidates = json.loads(call["prompt"].splitlines()[-1].partition(": ")[2])
        self.assertEqual(candidates, [
            {"text": "Review fixture output", "count": 3}, {"text": "Run checks again", "count": 2},
        ])
        self.assertNotIn(str(self.history), call["prompt"])
        self.assertEqual(call["schema"]["required"], ["snippets"])
        snippets_schema = call["schema"]["properties"]["snippets"]
        self.assertEqual(snippets_schema["type"], "array")
        self.assertEqual(set(snippets_schema["items"]["required"]), {"title", "text", "count", "tags"})

        snippet, = result["store"]["snippets"]
        self.assertEqual(snippet["title"], "Review fixture")
        self.assertEqual(snippet["text"], "Review fixture output")
        self.assertEqual(snippet["count"], 3)
        self.assertEqual(snippet["source"], "auto")
        self.assertEqual(snippet["tags"], ["qa"])
        metadata = result["store"]["last_analysis"]
        self.assertEqual(metadata["status"], "ok")
        self.assertEqual(metadata["provider"], "codex")
        self.assertEqual(metadata["model"], "gpt-6.2-astra")
        self.assertEqual(metadata["reasoning_effort"], "medium")
        self.assertEqual(metadata["scanned_prompts"], 5)
        self.assertEqual(metadata["candidate_count"], 2)
        self.assertIsNone(metadata["error"])
        self.assertLessEqual(metadata["started_at"], metadata["finished_at"])
        status = result["analysis_status"]
        self.assertIs(status["running"], False)
        self.assertIsNone(status["pid"])
        self.assertEqual(status["stage"], "done")
        self.assertEqual(status, self.read_json(self.state / "analyze.status.json"))
        self.assertEqual(result["store"], self.read_json(self.config / "snippets.json"))

    def test_agy_and_claude_use_selected_provider_and_overrides(self):
        self.configure()
        self.seed_history(("Review fixture output", 3))
        self.provider_reply()
        for provider in ("agy", "claude"):
            with self.subTest(provider=provider):
                model = f"{provider}-fixture-model"
                result = self.cli("analyze", "--provider", provider, "--model", model, "--effort", "high")
                call = self.provider_calls()[-1]
                self.assertEqual(call["provider"], provider)
                self.assertIn("Review fixture output", call["prompt"])
                if provider == "agy":
                    self.assertEqual(call["args"], ["--model", model, f"-p={call['prompt']}"])
                else:
                    self.assertEqual(call["args"], ["-p", "--model", model, call["prompt"]])
                metadata = result["store"]["last_analysis"]
                self.assertEqual(metadata["provider"], provider)
                self.assertEqual(metadata["model"], model)
                self.assertEqual(metadata["reasoning_effort"], "high")
                self.assertEqual(result["store"]["snippets"][0]["title"], "Review fixture")
        self.assertEqual([call["provider"] for call in self.provider_calls()], ["agy", "claude"])

    def test_local_and_no_llm_rank_repeated_history_without_running_a_provider(self):
        self.configure(top_k=2, provider="local")
        self.seed_history(("Review fixture output", 4), ("Run checks again", 2), ("One-off request", 1))
        for args in ((), ("--provider", "codex", "--no-llm")):
            with self.subTest(args=args):
                result = self.cli("analyze", *args)
                self.assertEqual(result["store"]["last_analysis"]["provider"], "local")
                snippets = result["store"]["snippets"]
                self.assertEqual([(s["text"], s["count"]) for s in snippets], [
                    ("Review fixture output", 4), ("Run checks again", 2),
                ])
                self.assertFalse(self.calls.exists())
        self.configure(top_k=10, provider="local")
        self.assertEqual([(s["text"], s["count"]) for s in self.cli("analyze")["store"]["snippets"]], [
            ("Review fixture output", 4), ("Run checks again", 2), ("One-off request", 1),
        ])
        self.assertFalse(self.calls.exists())

    def test_provider_failure_preserves_snippets_and_records_error(self):
        self.configure()
        self.seed_history(("Review fixture output", 3))
        self.provider_reply()
        existing = self.cli("analyze", "--no-llm")["store"]["snippets"]

        examples = {
            "nonzero": self.reply.read_text(encoding="utf-8"),
            "invalid-json": "{broken",
            "invalid-shape": json.dumps({"snippets": "not an array"}),
        }
        valid_item, = self.read_json(self.reply)["snippets"]
        for field, invalid in (("title", "t" * 49), ("text", "t" * 321), ("count", True), ("tags", "qa")):
            examples[f"invalid-{field}"] = json.dumps({"snippets": [{**valid_item, field: invalid}]})
        for failure, reply in examples.items():
            with self.subTest(failure=failure):
                marker = self.home / "provider-fails"
                if failure == "nonzero":
                    marker.touch()
                else:
                    marker.unlink(missing_ok=True)
                self.reply.write_text(reply, encoding="utf-8")
                error = self.failed_cli("analyze")
                if failure == "nonzero":
                    self.assertIn("synthetic provider failure", error)
                    self.assertNotIn("Review fixture output", error)
                listed = self.cli("list")
                self.assertEqual(listed["store"]["snippets"], existing)
                metadata = listed["store"]["last_analysis"]
                self.assertNotEqual(metadata["status"], "ok")
                self.assertEqual(metadata["provider"], "codex")
                self.assertTrue(metadata["error"])
                self.assertTrue(metadata["finished_at"])
                status = listed["analysis_status"]
                self.assertIs(status["running"], False)
                self.assertIsNone(status["pid"])
                self.assertEqual(status["stage"], "failed")
                self.assertTrue(status["error"])
                self.assertEqual(status, self.read_json(self.state / "analyze.status.json"))

    def test_provider_timeout_reports_failed_and_does_not_fall_back(self):
        self.configure(timeout_sec=1)
        self.seed_history(("Review fixture output", 3))
        self.provider_reply()
        self.gate.touch()
        try:
            error = self.failed_cli("analyze")
        finally:
            self.gate.unlink(missing_ok=True)
        self.assertIn("timed out", error)
        listed = self.cli("list")
        self.assertEqual(listed["store"]["snippets"], [])
        self.assertEqual(listed["analysis_status"]["stage"], "failed")
        self.assertEqual(listed["store"]["last_analysis"]["provider"], "codex")

    def test_reanalysis_keeps_pinned_and_custom_items_in_order_and_deduplicates(self):
        self.configure(top_k=3, provider="local")
        self.seed_history(("Review fixture output", 4), ("Run old checks", 2))
        before = self.cli("analyze")["store"]["snippets"]
        pinned = self.cli("update", "--id", before[0]["id"], "--pin", "true")["snippet"]
        self.assertEqual(pinned["source"], "auto")
        custom = self.cli("add", "--title", "Manual check", "--text", "RUN NEW   CHECKS")["snippet"]
        self.assertIs(custom["pinned"], False)

        self.seed_history(("Run new checks", 8), ("Review fixture output", 6), ("Check report exports", 3))
        snippets = self.cli("analyze")["store"]["snippets"]
        self.assertEqual(snippets[:2], [pinned, custom])
        self.assertEqual([s["text"] for s in snippets[2:]], ["Check report exports"])

        extra = self.cli("add", "--title", "Extra task", "--text", "Write notes", "--pin")["snippet"]
        self.assertIs(extra["pinned"], True)
        self.assertEqual(self.cli("analyze")["store"]["snippets"], [pinned, custom, extra])
        fourth = self.cli("add", "--title", "Fourth task", "--text", "Publish notes")["snippet"]
        self.assertEqual(self.cli("analyze")["store"]["snippets"], [pinned, custom, extra, fourth])

    def test_crud_returns_updated_records_and_persists_moves_and_deletion(self):
        self.configure(provider="local")
        self.seed_history(("Review fixture output", 3), ("Run checks again", 2))
        first, second = self.cli("analyze")["store"]["snippets"]
        edited = self.cli("update", "--id", first["id"], "--title", "Reviewed", "--tags", "qa,review")["snippet"]
        self.assertEqual(edited["title"], "Reviewed")
        self.assertEqual(edited["source"], "custom")
        self.assertIs(edited["pinned"], True)
        self.assertEqual(edited["tags"], ["qa", "review"])
        edited = self.cli("update", "--id", first["id"], "--text", "Review all output", "--pin", "false")["snippet"]
        self.assertEqual(edited["text"], "Review all output")
        self.assertIs(edited["pinned"], False)
        self.assertEqual(edited["source"], "custom")

        moved = self.cli("move", "--id", first["id"], "--direction", "down")["store"]["snippets"]
        self.assertEqual([s["id"] for s in moved], [second["id"], first["id"]])
        moved = self.cli("move", "--id", first["id"], "--direction", "up")["store"]["snippets"]
        self.assertEqual([s["id"] for s in moved], [first["id"], second["id"]])
        removed = self.cli("delete", "--id", second["id"])
        self.assertEqual(removed["deleted"]["id"], second["id"])
        self.assertEqual([s["id"] for s in removed["store"]["snippets"]], [first["id"]])
        self.assertEqual(self.cli("list")["store"]["snippets"], removed["store"]["snippets"])
        self.failed_cli("delete", "--id", second["id"])

    def test_paste_and_send_preserve_text_exactly(self):
        clipboard = """\
import os
from pathlib import Path
import sys

if Path(sys.argv[0]).name == "pbcopy":
    assert os.environ["LC_ALL"] == "en_US.UTF-8"
(Path.home() / 'clipboard').write_bytes(sys.stdin.buffer.read())
"""
        self.env["LC_ALL"] = "C"
        for executable in ("pbcopy", "wl-copy", "xclip", "xsel"):
            self.fake_tool(executable, clipboard)
        self.fake_tool("hc", """\
import json
from pathlib import Path
import sys

(Path.home() / 'hc-args.json').write_text(json.dumps(sys.argv[1:]), encoding='utf-8')
""")
        text = " \t한글 '’\" $HOME \\\nsecond line\n\n"
        snippet = self.cli("add", "--title", "Literal", "--text", text, "--tags", "quoted,unicode")["snippet"]
        self.assertEqual(snippet["tags"], ["quoted", "unicode"])
        for args in (("--id", snippet["id"]), ("--text", text)):
            with self.subTest(args=args):
                self.assertEqual(self.cli("paste", *args)["length"], len(text))
                self.assertEqual((self.home / "clipboard").read_bytes(), text.encode("utf-8"))
        terminal = "space:terminal-1"
        self.assertEqual(self.cli("send", "--id", snippet["id"], "--terminal", terminal)["terminal"], terminal)
        self.assertEqual(self.read_json(self.home / "hc-args.json"), ["send", terminal, text])
        flag = self.cli("add", "--title", "Help flag", "--text=--help")["snippet"]
        self.cli("send", "--id", flag["id"], "--terminal", terminal)
        self.assertEqual(self.read_json(self.home / "hc-args.json"), ["send", "--", terminal, "--help"])

    def test_schedule_status_and_set_persist_weekly_plist_and_disable(self):
        initial = self.cli("schedule", "status")["schedule_status"]
        self.assertEqual((initial["enabled"], initial["cadence"], initial["time"], initial["weekday"]),
                         (False, "daily", "09:00", 1))
        result = self.cli("schedule", "set", "--enabled", "true", "--cadence", "weekly",
                          "--time", "16:35", "--weekday", "7")["schedule_status"]
        self.assertEqual(result, self.cli("schedule", "status")["schedule_status"])
        self.assertEqual((result["enabled"], result["loaded"], result["cadence"], result["time"], result["weekday"]),
                         (True, False, "weekly", "16:35", 7))
        plist_path = self.launch_agents / "com.cskwork.herdr-prompt-snippets.plist"
        self.assertEqual(Path(result["plist_path"]), plist_path)
        with plist_path.open("rb") as handle:
            config = plistlib.load(handle)
        self.assertEqual(config["Label"], "com.cskwork.herdr-prompt-snippets")
        self.assertEqual(config["StartCalendarInterval"], {"Hour": 16, "Minute": 35, "Weekday": 0})
        self.assertIn("analyze", config["ProgramArguments"])
        self.assertIn(CLI, [Path(arg).resolve() for arg in config["ProgramArguments"] if Path(arg).is_absolute()])
        self.failed_cli("schedule", "set", "--enabled", "true", "--time", "25:00")
        self.assertEqual(self.cli("schedule", "status")["schedule_status"], result)
        disabled = self.cli("schedule", "set", "--enabled", "false")["schedule_status"]
        self.assertIs(disabled["enabled"], False)
        self.assertFalse(plist_path.exists())
        self.assertIs(self.read_json(self.config / "config.json")["schedule"]["enabled"], False)

    def test_missing_analysis_pid_is_reported_as_stale(self):
        with subprocess.Popen([sys.executable, "-c", "pass"]) as process:
            process.wait(timeout=5)
            pid = process.pid
        self.state.mkdir()
        self.write_json(self.state / "analyze.status.json", {
            "running": True, "pid": pid, "started_at": "2026-12-02T00:00:00Z",
            "finished_at": None, "stage": "analyzing", "provider": "codex",
            "model": "gpt-6.2-astra", "error": None,
        })
        status = self.cli("list")["analysis_status"]
        self.assertIs(status["running"], False)
        self.assertIn(status["stage"], {"stale", "failed"})

    def test_simultaneous_background_starts_run_once_and_preserve_concurrent_add(self):
        self.configure()
        self.seed_history(("Review fixture output", 3))
        self.provider_reply()
        self.gate.touch()
        barrier = threading.Barrier(2)

        def start():
            barrier.wait(timeout=5)
            return self.cli("analyze", "--bg")

        with ThreadPoolExecutor(max_workers=2) as pool:
            starts = [pool.submit(start) for _ in range(2)]
            results = [task.result(timeout=15) for task in starts]

        launched = [result for result in results if result["started"]]
        self.assertEqual(len(launched), 1, results)
        existing = next(result for result in results if not result["started"])
        self.assertIs(existing["already_running"], True)
        self.assertEqual(existing["analysis_status"]["pid"], launched[0]["analysis_status"]["pid"])
        deadline = time.monotonic() + 8
        while not self.calls.exists() and time.monotonic() < deadline:
            time.sleep(0.02)
        self.assertTrue(self.calls.exists(), "background worker did not invoke the provider")

        try:
            custom = self.cli("add", "--title", "Concurrent", "--text", "Write notes during analysis")["snippet"]
        finally:
            self.gate.unlink(missing_ok=True)

        deadline = time.monotonic() + 8
        status = self.cli("list")
        while status["analysis_status"]["running"] and time.monotonic() < deadline:
            time.sleep(0.02)
            status = self.cli("list")
        self.assertEqual(status["analysis_status"]["stage"], "done", status)
        self.assertIs(status["analysis_status"]["running"], False)
        self.assertEqual(len(self.provider_calls()), 1)
        self.assertEqual(status["store"]["snippets"][0], custom)
        self.assertEqual(status["store"]["snippets"][1]["text"], "Review fixture output")
        self.assertTrue((self.state / "analyze.log").is_file())

    def test_claude_fenced_json_is_parsed_cleanly(self):
        self.configure()
        self.seed_history(("커밋하고 푸시해줘", 4))
        self.reply.write_text(
            '```json\n{"snippets":[{"title":"Commit & Push","text":"커밋하고 푸시해줘","count":4,"tags":["git"]}]}\n```\n',
            encoding="utf-8",
        )
        result = self.cli("analyze", "--provider", "claude", "--model", "haiku")
        self.assertEqual(result["store"]["snippets"][0]["text"], "커밋하고 푸시해줘")
        self.assertEqual(result["store"]["last_analysis"]["provider"], "claude")
        self.assertEqual(result["store"]["last_analysis"]["model"], "haiku")

    def test_config_status_and_set_updates_analyzer_and_validates(self):
        initial = self.cli("config", "status")["config"]["analyzer"]
        self.assertEqual((initial["provider"], initial["model"]), ("claude", "haiku"))

        updated = self.cli(
            "config", "set", "--provider", "codex", "--model", "gpt-6.1-terra", "--effort", "low"
        )["config"]["analyzer"]
        self.assertEqual(updated["provider"], "codex")
        self.assertEqual(updated["model"], "gpt-6.1-terra")
        self.assertEqual(updated["reasoning_effort"], "low")
        self.assertEqual(self.cli("config", "status")["config"]["analyzer"], updated)

        empty = self.run_cli("config", "set", "--json")
        self.assertNotEqual(empty.returncode, 0)
        blank_model = self.run_cli("config", "set", "--model", "   ", "--json")
        self.assertNotEqual(blank_model.returncode, 0)


if __name__ == "__main__":
    unittest.main()
