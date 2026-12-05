"""Manage the optional macOS LaunchAgent for prompt analysis."""

import os
import plistlib
import re
import subprocess
import sys
from contextlib import suppress
from pathlib import Path

from .config import (
    atomic_bytes,
    atomic_json,
    config_dir,
    launch_agents_dir,
    load_config,
    locked,
    state_dir,
)


LABEL = "com.cskwork.herdr-prompt-snippets"
CLI_PATH = (Path(__file__).resolve().parents[1] / "bin" / "herdr-prompt-snippets").resolve()


def _launchctl_enabled():
    return sys.platform == "darwin" and os.environ.get("HERDR_SNIPPETS_SKIP_LAUNCHCTL") != "1"


def _launchctl(runner, operation, *args):
    try:
        return runner(["/bin/launchctl", operation, *args], capture_output=True, text=True, timeout=15)
    except subprocess.TimeoutExpired as error:
        raise RuntimeError(f"launchctl {operation} timed out") from error


def _require_success(operation, result):
    if result.returncode:
        detail = (result.stderr or result.stdout or "").strip()
        message = f"launchctl {operation} failed (exit {result.returncode})"
        raise RuntimeError(f"{message}: {detail}" if detail else message)


def _loaded(runner, target):
    result = _launchctl(runner, "print", target)
    if result.returncode in (112, 113):  # Absent domain or service.
        return False
    _require_success("print", result)
    return True


def _status(schedule, plist_path, loaded):
    return {
        "enabled": bool(schedule["enabled"] and plist_path.is_file()),
        "loaded": loaded,
        "cadence": schedule["cadence"],
        "time": schedule["time"],
        "weekday": schedule["weekday"],
        "provider": schedule.get("provider", "claude"),
        "model": schedule.get("model", "haiku"),
        "plist_path": str(plist_path),
    }


def status(runner=None):
    """Return schedule settings and the current plist and launchd state."""
    runner = subprocess.run if runner is None else runner
    with locked(config_dir() / ".config.lock"):
        schedule = load_config()["schedule"]
        plist_path = launch_agents_dir().resolve() / f"{LABEL}.plist"
        loaded = _launchctl_enabled() and _loaded(runner, f"gui/{os.getuid()}/{LABEL}")
        return _status(schedule, plist_path, loaded)


def _plist_bytes(schedule):
    state = state_dir().resolve()
    state.mkdir(parents=True, exist_ok=True)
    log = str(state / "schedule.log")
    hour, minute = map(int, schedule["time"].split(":"))
    calendar = {"Hour": hour, "Minute": minute}
    if schedule["cadence"] == "weekly":
        calendar["Weekday"] = schedule["weekday"] % 7

    search_paths = os.get_exec_path() + [
        str(Path.home() / ".local" / "bin"),
        str(Path.home() / ".cargo" / "bin"),
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
        "/usr/sbin",
        "/sbin",
    ]
    program_args = [str(CLI_PATH), "analyze"]
    if schedule.get("provider"):
        program_args.extend(["--provider", schedule["provider"]])
    if schedule.get("model"):
        program_args.extend(["--model", schedule["model"]])
    return plistlib.dumps({
        "Label": LABEL,
        "ProgramArguments": program_args,
        "StartCalendarInterval": calendar,
        "EnvironmentVariables": {
            "PATH": os.pathsep.join(dict.fromkeys(path for path in search_paths if os.path.isabs(path))),
            "HERDR_SNIPPETS_CONFIG_DIR": str(config_dir().resolve()),
            "HERDR_SNIPPETS_STATE_DIR": str(state),
            "HERDR_SNIPPETS_LAUNCH_AGENTS_DIR": str(launch_agents_dir().resolve()),
        },
        "StandardOutPath": log,
        "StandardErrorPath": log,
        "Umask": 0o077,
    })


def _write_plist(path, contents):
    if contents is None:
        path.unlink(missing_ok=True)
    else:
        atomic_bytes(path, contents)


def _restore_plist(path, previous, runner, domain, target, was_loaded, may_have_replacement):
    try:
        if may_have_replacement and _loaded(runner, target):
            _require_success("bootout", _launchctl(runner, "bootout", target))
    finally:
        _write_plist(path, previous)
    if was_loaded and not _loaded(runner, target):
        if previous is None:
            raise RuntimeError(f"previously loaded job has no plist at {path}")
        _require_success("bootstrap", _launchctl(runner, "bootstrap", domain, str(path)))


def set_schedule(enabled, cadence=None, time_str=None, weekday=None, runner=None, provider=None, model=None):
    """Save schedule preferences and reconcile the managed LaunchAgent."""
    runner = subprocess.run if runner is None else runner
    directory = config_dir()
    with locked(directory / ".config.lock"):
        config = load_config()
        schedule = config["schedule"]
        schedule["enabled"] = enabled
        if cadence is not None:
            schedule["cadence"] = cadence
        if time_str is not None:
            schedule["time"] = time_str
        if weekday is not None:
            schedule["weekday"] = weekday
        if provider is not None:
            schedule["provider"] = provider
        if model is not None:
            schedule["model"] = model

        if type(enabled) is not bool:
            raise ValueError("enabled must be true or false")
        if schedule["cadence"] not in ("daily", "weekly"):
            raise ValueError("cadence must be daily or weekly")
        time = schedule["time"]
        if not isinstance(time, str) or not re.fullmatch(r"(?:[01][0-9]|2[0-3]):[0-5][0-9]", time):
            raise ValueError("time must be HH:MM in 24-hour format")
        if type(schedule["weekday"]) is not int or not 1 <= schedule["weekday"] <= 7:
            raise ValueError("weekday must be an integer from 1 to 7")
        if schedule.get("provider") not in ("codex", "claude", "agy", "local"):
            raise ValueError("provider must be codex, claude, agy, or local")
        if not isinstance(schedule.get("model"), str) or not schedule["model"].strip():
            raise ValueError("model must be a nonempty string")
        schedule["model"] = schedule["model"].strip()

        plist_path = launch_agents_dir().resolve() / f"{LABEL}.plist"
        live = _launchctl_enabled()
        domain = f"gui/{os.getuid()}" if live else ""
        target = f"{domain}/{LABEL}"
        was_loaded = live and _loaded(runner, target)
        try:
            previous = plist_path.read_bytes()
        except FileNotFoundError:
            previous = None
        desired = _plist_bytes(schedule) if enabled else None

        may_have_replacement = False
        try:
            if live and enabled:
                with suppress(OSError, RuntimeError):
                    _launchctl(runner, "bootout", target)
            elif was_loaded:
                result = _launchctl(runner, "bootout", target)
                if result.returncode and _loaded(runner, target):
                    _require_success("bootout", result)
            _write_plist(plist_path, desired)
            if live and enabled:
                # A timed-out bootout can still have unregistered the old job.
                may_have_replacement = not was_loaded or not _loaded(runner, target)
                _require_success("bootstrap", _launchctl(runner, "bootstrap", domain, str(plist_path)))
                may_have_replacement = True
            loaded = live and _loaded(runner, target)
            if live and loaded != enabled:
                raise RuntimeError(f"launchctl did not {'load' if enabled else 'unload'} {LABEL}")
            atomic_json(directory / "config.json", config)
        except (OSError, RuntimeError, ValueError, TypeError) as error:
            try:
                _restore_plist(plist_path, previous, runner, domain, target, was_loaded, may_have_replacement)
            except (OSError, RuntimeError) as restore_error:
                message = f"{error}; could not restore the previous schedule: {restore_error}"
                raise RuntimeError(message) from error
            raise

        return _status(schedule, plist_path, loaded)
