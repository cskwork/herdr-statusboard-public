import os
import plistlib
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from lib import config, scheduler


class FakeLaunchctl:
    def __init__(self):
        self.loaded_plist = None
        self.calls = []
        self.fail_next_bootstrap = False
        self.fail_bootout = False

    def __call__(self, command, **_kwargs):
        self.calls.append(command[1:])
        operation = command[1]
        if operation == "print":
            code = 0 if self.loaded_plist is not None else 113
            return subprocess.CompletedProcess(command, code)
        if operation == "bootout":
            if self.fail_bootout or self.loaded_plist is None:
                return subprocess.CompletedProcess(command, 5, stderr="bootout rejected")
            self.loaded_plist = None
            return subprocess.CompletedProcess(command, 0)
        if operation == "bootstrap":
            if self.fail_next_bootstrap or self.loaded_plist is not None:
                self.fail_next_bootstrap = False
                return subprocess.CompletedProcess(command, 5, stderr="bootstrap rejected")
            self.loaded_plist = Path(command[3]).read_bytes()
            return subprocess.CompletedProcess(command, 0)
        raise AssertionError(f"Unexpected launchctl operation: {operation}")


class SchedulerTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name).resolve()
        self.config_dir = root / "config"
        self.state_dir = root / "state"
        self.agents_dir = root / "agents"
        self.plist_path = self.agents_dir / f"{scheduler.LABEL}.plist"
        env_patch = patch.dict(os.environ, {
            "HOME": str(root),
            "PATH": "/custom/bin:relative:/custom/bin",
            "HERDR_SNIPPETS_CONFIG_DIR": str(self.config_dir),
            "HERDR_SNIPPETS_STATE_DIR": str(self.state_dir),
            "HERDR_SNIPPETS_LAUNCH_AGENTS_DIR": str(self.agents_dir),
        }, clear=True)
        platform_patch = patch("lib.scheduler.sys.platform", "darwin")
        for patcher in (env_patch, platform_patch):
            patcher.start()
            self.addCleanup(patcher.stop)
        self.launchctl = FakeLaunchctl()

    def test_load_weekly_sunday_and_disable_preserving_preferences(self):
        initial = scheduler.status(runner=self.launchctl)
        self.assertFalse(initial["enabled"])
        self.assertFalse(initial["loaded"])

        config.atomic_json(self.config_dir / "config.json", {"top_k": 3})
        active = scheduler.set_schedule(True, "weekly", "23:59", 7, self.launchctl)
        plist = plistlib.loads(self.plist_path.read_bytes())
        target = f"gui/{os.getuid()}/{scheduler.LABEL}"
        domain = f"gui/{os.getuid()}"
        self.assertTrue(active["enabled"])
        self.assertTrue(active["loaded"])
        self.assertEqual(active["plist_path"], str(self.plist_path))
        self.assertEqual(plist["Label"], scheduler.LABEL)
        self.assertEqual(plist["StartCalendarInterval"], {"Hour": 23, "Minute": 59, "Weekday": 0})
        expected_cli = Path(__file__).resolve().parents[1] / "bin" / "herdr-prompt-snippets"
        self.assertEqual(
            plist["ProgramArguments"],
            [str(expected_cli.resolve()), "analyze", "--provider", "claude", "--model", "haiku"],
        )
        self.assertEqual(active["provider"], "claude")
        self.assertEqual(active["model"], "haiku")
        environment = plist["EnvironmentVariables"]
        self.assertEqual(environment["HERDR_SNIPPETS_CONFIG_DIR"], str(self.config_dir))
        self.assertEqual(environment["HERDR_SNIPPETS_STATE_DIR"], str(self.state_dir))
        self.assertEqual(environment["PATH"].split(os.pathsep).count("/custom/bin"), 1)
        self.assertIn("/opt/homebrew/bin", environment["PATH"].split(os.pathsep))
        self.assertNotIn("relative", environment["PATH"].split(os.pathsep))
        self.assertIn(["bootout", target], self.launchctl.calls)
        self.assertIn(["bootstrap", domain, str(self.plist_path)], self.launchctl.calls)
        self.assertEqual(scheduler.status(runner=self.launchctl), active)

        inactive = scheduler.set_schedule(False, runner=self.launchctl)
        self.assertEqual(inactive, {**active, "enabled": False, "loaded": False})
        self.assertFalse(self.plist_path.exists())
        self.assertEqual(config.load_config()["top_k"], 3)
        self.assertEqual(config.load_config()["schedule"], {
            "enabled": False, "cadence": "weekly", "time": "23:59", "weekday": 7,
            "provider": "claude", "model": "haiku",
        })
        self.assertEqual(scheduler.set_schedule(False, runner=self.launchctl), inactive)

    def test_skip_and_non_darwin_write_daily_plist_without_launchctl(self):
        runner = Mock(side_effect=AssertionError("launchctl must not run"))
        for platform, skip in (("darwin", "1"), ("linux", "0")):
            with self.subTest(platform=platform):
                with patch("lib.scheduler.sys.platform", platform), patch.dict(
                    os.environ, {"HERDR_SNIPPETS_SKIP_LAUNCHCTL": skip}
                ):
                    changed = scheduler.set_schedule(True, time_str="00:05", runner=runner)
                    calendar = plistlib.loads(self.plist_path.read_bytes())["StartCalendarInterval"]
                    self.assertEqual(calendar, {"Hour": 0, "Minute": 5})
                    self.assertTrue(changed["enabled"])
                    self.assertFalse(changed["loaded"])
                    self.assertEqual(scheduler.status(runner=runner), changed)
                    scheduler.set_schedule(False, runner=runner)
                    self.assertFalse(self.plist_path.exists())
        runner.assert_not_called()

    def test_invalid_update_never_changes_config_or_launches_job(self):
        config.atomic_json(self.config_dir / "config.json", {"top_k": 3})
        before = (self.config_dir / "config.json").read_bytes()
        for options in (
            {"time_str": "24:00"}, {"time_str": "9:00"}, {"time_str": "00:60"},
            {"weekday": 0}, {"weekday": 8}, {"weekday": True}, {"cadence": "monthly"},
        ):
            with self.subTest(options=options), self.assertRaises(ValueError):
                scheduler.set_schedule(True, runner=self.launchctl, **options)
        self.assertEqual(self.launchctl.calls, [])
        self.assertFalse(self.plist_path.exists())
        self.assertEqual((self.config_dir / "config.json").read_bytes(), before)

    def test_failed_bootstrap_restores_previous_plist_and_job(self):
        previous_status = scheduler.set_schedule(True, time_str="11:52", runner=self.launchctl)
        before = self.plist_path.read_bytes()
        self.launchctl.fail_next_bootstrap = True
        with self.assertRaisesRegex(RuntimeError, "bootstrap rejected"):
            scheduler.set_schedule(True, time_str="13:01", runner=self.launchctl)
        self.assertEqual(self.plist_path.read_bytes(), before)
        self.assertEqual(self.launchctl.loaded_plist, before)
        self.assertEqual(scheduler.status(runner=self.launchctl), previous_status)

    def test_timeout_after_registration_restores_previous_job(self):
        previous_status = scheduler.set_schedule(True, runner=self.launchctl)
        before = self.plist_path.read_bytes()
        timed_out = set()

        def runner(command, **kwargs):
            result = self.launchctl(command, **kwargs)
            if command[1] in {"bootout", "bootstrap"} and command[1] not in timed_out:
                timed_out.add(command[1])
                raise subprocess.TimeoutExpired(command, kwargs["timeout"])
            return result

        with self.assertRaisesRegex(RuntimeError, "bootstrap timed out"):
            scheduler.set_schedule(True, time_str="19:15", runner=runner)
        self.assertEqual(self.launchctl.loaded_plist, before)
        self.assertEqual(self.plist_path.read_bytes(), before)
        self.assertEqual(scheduler.status(runner=self.launchctl), previous_status)

    def test_status_reports_missing_plist_separately_from_loaded_job(self):
        active = scheduler.set_schedule(True, runner=self.launchctl)
        self.plist_path.unlink()
        self.assertEqual(scheduler.status(runner=self.launchctl), {**active, "enabled": False})
        self.assertTrue(config.load_config()["schedule"]["enabled"])

    def test_failed_config_write_removes_new_install(self):
        with patch("lib.scheduler.atomic_json", side_effect=OSError("disk is full")):
            with self.assertRaisesRegex(OSError, "disk is full"):
                scheduler.set_schedule(True, runner=self.launchctl)
        self.assertFalse(self.plist_path.exists())
        self.assertIsNone(self.launchctl.loaded_plist)
        self.assertFalse((self.config_dir / "config.json").exists())

    def test_failed_disable_preserves_existing_plist_and_job(self):
        previous_status = scheduler.set_schedule(True, runner=self.launchctl)
        before = self.plist_path.read_bytes()
        self.launchctl.fail_bootout = True
        with self.assertRaisesRegex(RuntimeError, "bootout rejected"):
            scheduler.set_schedule(False, runner=self.launchctl)
        self.assertEqual(self.plist_path.read_bytes(), before)
        self.assertEqual(self.launchctl.loaded_plist, before)
        self.assertEqual(scheduler.status(runner=self.launchctl), previous_status)

    def test_status_reports_unexpected_launchctl_failures(self):
        runner = Mock(return_value=subprocess.CompletedProcess([], 1, stderr="permission denied"))
        with self.assertRaisesRegex(RuntimeError, "permission denied"):
            scheduler.status(runner=runner)
