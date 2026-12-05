"""On-disk contracts shared by the CLI, analyzer, and scheduler."""

import copy
import fcntl
import json
import os
import tempfile
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path


VERSION = "0.2.0"
VALID_PROVIDERS = ("codex", "claude", "agy", "local")
VALID_EFFORTS = ("low", "medium", "high")
DEFAULT_CONFIG = {
    "version": 1,
    "top_k": 10,
    "lookback_days": 90,
    "analyzer": {
        "provider": "claude",
        "model": "haiku",
        "reasoning_effort": "medium",
        "timeout_sec": 180,
    },
    "sources": [
        {"name": "claude", "path": "~/.claude/history.jsonl", "field": "display",
         "ts_field": "timestamp", "enabled": True},
        {"name": "codex", "path": "~/.codex/history.jsonl", "field": "text",
         "ts_field": "ts", "enabled": True},
        {"name": "agy", "path": "~/.gemini/antigravity-cli/history.jsonl",
         "field": "display", "ts_field": "timestamp", "enabled": True},
    ],
    "schedule": {
        "enabled": False,
        "cadence": "daily",
        "time": "09:00",
        "weekday": 1,
        "provider": "claude",
        "model": "haiku",
    },
}
IDLE_STATUS = {
    "running": False, "pid": None, "started_at": None, "finished_at": None,
    "stage": "idle", "provider": None, "model": None, "error": None,
}
EMPTY_STORE = {
    "version": 1, "updated_at": None, "snippets": [],
    "last_analysis": {
        "status": "idle", "provider": None, "model": None, "reasoning_effort": None,
        "started_at": None, "finished_at": None, "scanned_prompts": 0,
        "candidate_count": 0, "error": None,
    },
}


def config_dir():
    return Path(os.environ.get("HERDR_SNIPPETS_CONFIG_DIR", "~/.config/herdr-prompt-snippets")).expanduser()


def state_dir():
    return Path(os.environ.get("HERDR_SNIPPETS_STATE_DIR", "~/.local/state/herdr-prompt-snippets")).expanduser()


def launch_agents_dir():
    return Path(os.environ.get("HERDR_SNIPPETS_LAUNCH_AGENTS_DIR", "~/Library/LaunchAgents")).expanduser()


def utc_now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def new_id():
    return "snip-" + uuid.uuid4().hex


@contextmanager
def locked(path):
    # Lock a stable sibling: atomic writes replace the data file's inode.
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a+b") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def atomic_bytes(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    temp_path = None
    try:
        with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as temp:
            temp_path = Path(temp.name)
            temp.write(data)
            temp.flush()
            os.fsync(temp.fileno())
        os.replace(temp_path, path)
    finally:
        if temp_path is not None:
            temp_path.unlink(missing_ok=True)


def atomic_json(path, obj):
    payload = json.dumps(obj, ensure_ascii=False, indent=2, allow_nan=False)
    atomic_bytes(path, (payload + "\n").encode("utf-8"))


def _merge(defaults, values):
    result = copy.deepcopy(defaults)
    for key, value in values.items():
        if isinstance(result.get(key), dict):
            if not isinstance(value, dict):
                raise ValueError(f"{key} must be a JSON object")
            result[key] = _merge(result[key], value)
        else:
            result[key] = value
    return result


def _load(path, defaults):
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return copy.deepcopy(defaults)
    except ValueError as exc:
        raise ValueError(f"Invalid {path.name}: {exc}") from exc
    if not isinstance(data, dict):
        raise ValueError(f"{path.name} must contain an object")
    return _merge(defaults, data)


def load_config():
    config = _load(config_dir() / "config.json", DEFAULT_CONFIG)
    defaults = {s["name"]: s for s in DEFAULT_CONFIG["sources"]}
    for i, source in enumerate(config["sources"]):
        if not isinstance(source, dict):
            raise ValueError("Each history source must be a JSON object")
        config["sources"][i] = {**defaults.get(source.get("name"), {}), **source}
    return config


def ensure_config():
    path = config_dir() / "config.json"
    if not path.exists():
        with locked(path.parent / ".config.lock"):
            if not path.exists():
                atomic_json(path, DEFAULT_CONFIG)


def update_analyzer(provider=None, model=None, effort=None):
    directory = config_dir()
    with locked(directory / ".config.lock"):
        cfg = load_config()
        analyzer = cfg["analyzer"]
        if provider is not None:
            if provider not in VALID_PROVIDERS:
                raise ValueError("provider must be codex, claude, agy, or local")
            analyzer["provider"] = provider
        if model is not None:
            if not isinstance(model, str) or not model.strip():
                raise ValueError("model must be a nonempty string")
            analyzer["model"] = model.strip()
        if effort is not None:
            if effort not in VALID_EFFORTS:
                raise ValueError("effort must be low, medium, or high")
            analyzer["reasoning_effort"] = effort
        atomic_json(directory / "config.json", cfg)
        return cfg


def load_store():
    return _load(config_dir() / "snippets.json", EMPTY_STORE)


def save_store(store):
    store["updated_at"] = utc_now()
    atomic_json(config_dir() / "snippets.json", store)


def read_status():
    status = _load(state_dir() / "analyze.status.json", IDLE_STATUS)
    if status["running"]:
        pid = status["pid"]
        try:
            if type(pid) is not int or pid <= 0:
                raise ProcessLookupError
            os.kill(pid, 0)
        except (ProcessLookupError, OverflowError):
            status.update(running=False, pid=None, stage="stale")
        except PermissionError:
            pass  # The process exists but belongs to another user.
    return status


def write_status(status):
    atomic_json(state_dir() / "analyze.status.json", status)
