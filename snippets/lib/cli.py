"""Command-line interface for the Herdr sidepanel and interactive use."""

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from . import analyzer, config, scheduler


class Parser(argparse.ArgumentParser):
    def error(self, message):
        raise ValueError(f"{self.prog}: {message}")


def boolean(value):
    if value not in ("true", "false"):
        raise argparse.ArgumentTypeError("expected true or false")
    return value == "true"


def parser():
    root = Parser(prog="herdr-prompt-snippets")
    commands = root.add_subparsers(dest="command", required=True)

    def command(group, name, help_text):
        sub = group.add_parser(name, help=help_text)
        sub.add_argument("--json", action="store_true", help="print machine-readable JSON")
        return sub

    command(commands, "list", "list snippets, configuration, and status")
    command(commands, "version", "print the CLI version")
    run = command(commands, "analyze", "extract reusable phrases from prompt history")
    mode = run.add_mutually_exclusive_group()
    mode.add_argument("--bg", action="store_true")
    mode.add_argument("--_bg-worker", action="store_true", help=argparse.SUPPRESS)
    run.add_argument("--no-llm", action="store_true")
    run.add_argument("--provider", choices=("codex", "claude", "agy", "local"))
    run.add_argument("--model")
    run.add_argument("--effort")

    add = command(commands, "add", "create a custom snippet")
    update = command(commands, "update", "edit a snippet")
    delete = command(commands, "delete", "delete a snippet")
    move = command(commands, "move", "move a snippet one position")
    send = command(commands, "send", "send a snippet to a Herdr terminal")
    for sub in (update, delete, move, send):
        sub.add_argument("--id", required=True)
    for sub in (add, update):
        sub.add_argument("--title", required=sub is add)
        sub.add_argument("--text", required=sub is add)
        sub.add_argument("--tags", help="comma-separated tags")
    add.add_argument("--pin", action="store_true")
    update.add_argument("--pin", type=boolean)
    move.add_argument("--direction", choices=("up", "down"), required=True)
    send.add_argument("--terminal", required=True)
    paste = command(commands, "paste", "copy exact text to the system clipboard")
    target = paste.add_mutually_exclusive_group(required=True)
    target.add_argument("--id")
    target.add_argument("--text")

    schedule = commands.add_parser("schedule", help="inspect or change the LaunchAgent")
    schedules = schedule.add_subparsers(dest="action", required=True)
    command(schedules, "status", "show the configured and loaded schedule")
    change = command(schedules, "set", "enable, disable, or change a schedule")
    change.add_argument("--enabled", type=boolean, required=True)
    change.add_argument("--cadence", choices=("daily", "weekly"))
    change.add_argument("--time")
    change.add_argument("--weekday", type=int)
    change.add_argument("--provider", choices=("codex", "claude", "agy", "local"))
    change.add_argument("--model")

    cfg = commands.add_parser("config", help="inspect or update analyzer configuration")
    cfgs = cfg.add_subparsers(dest="action", required=True)
    command(cfgs, "status", "show current configuration")
    cfg_set = command(cfgs, "set", "update manual analyzer provider, model, or reasoning effort")
    cfg_set.add_argument("--provider", choices=("codex", "claude", "agy", "local"))
    cfg_set.add_argument("--model")
    cfg_set.add_argument("--effort", choices=("low", "medium", "high"))
    return root


def find_index(snippets, snippet_id):
    for index, snippet in enumerate(snippets):
        if snippet["id"] == snippet_id:
            return index
    raise ValueError(f"Unknown snippet ID: {snippet_id}")


def apply_edit(items, args):
    if args.command == "add":
        snippet = {"id": config.new_id(), "count": 0, "tags": []}
        items.append(snippet)
    else:
        index = find_index(items, args.id)
        if args.command == "delete":
            return {"deleted": items.pop(index)}
        if args.command == "move":
            other = index + (-1 if args.direction == "up" else 1)
            if 0 <= other < len(items):
                items[index], items[other] = items[other], items[index]
            return {}
        snippet = items[index]

    for name in ("title", "text"):
        value = getattr(args, name)
        if value is not None:
            if not value.strip():
                raise ValueError(f"{name} must contain text")
            snippet[name] = value
            snippet.update(source="custom", pinned=True)
    if args.pin is not None:
        snippet["pinned"] = args.pin
    if args.tags is not None:
        snippet["tags"] = [tag.strip() for tag in args.tags.split(",") if tag.strip()]
    snippet["updated_at"] = config.utc_now()
    return {"snippet": snippet}


def edit_snippets(args):
    with config.locked(config.config_dir() / ".store.lock"):
        store = config.load_store()
        result = apply_edit(store["snippets"], args)
        config.save_store(store)
        return {"store": store, **result}


def run_text_command(argv, data=None, env=None):
    # Clipboard owners can fork and keep stderr open after their launcher exits.
    with tempfile.TemporaryFile() as errors:
        result = subprocess.run(argv, input=data, stdout=subprocess.DEVNULL, stderr=errors, env=env)
        if result.returncode:
            errors.seek(0)
            detail = errors.read(2048).decode("utf-8", errors="replace").strip()
            raise RuntimeError(f"{Path(argv[0]).name} exited {result.returncode}: {detail}")


def transfer(args):
    if args.id is None:
        text = args.text
    else:
        items = config.load_store()["snippets"]
        text = items[find_index(items, args.id)]["text"]
    if args.command == "send":
        local = Path.home() / ".local/bin/hc"
        hc = str(local) if local.is_file() and os.access(local, os.X_OK) else shutil.which("hc")
        if not hc:
            raise ValueError("Cannot find the Herdr hc executable")
        # A custom snippet such as "--help" must reach hc as literal text.
        separator = ["--"] if args.terminal.startswith("-") or text.startswith("-") else []
        run_text_command([hc, "send", *separator, args.terminal, text])
        return {"terminal": args.terminal}

    if sys.platform == "darwin":
        choices = [("pbcopy",)]
    elif sys.platform.startswith("linux"):
        choices = [("wl-copy",), ("xclip", "-selection", "clipboard"), ("xsel", "--clipboard", "--input")]
        if os.environ.get("DISPLAY") and not os.environ.get("WAYLAND_DISPLAY"):
            choices.append(choices.pop(0))
    else:
        raise ValueError(f"Unsupported clipboard platform: {sys.platform}")
    for name, *options in choices:
        executable = shutil.which(name)
        if executable:
            # pbcopy decodes its input according to the locale, including under launchd.
            env = dict(os.environ, LC_ALL="en_US.UTF-8") if name == "pbcopy" else None
            run_text_command([executable, *options], text.encode("utf-8"), env=env)
            return {"length": len(text)}
    raise ValueError("Cannot find a clipboard program: " + ", ".join(c[0] for c in choices))


def dispatch(args):
    if args.command == "version":
        return {"version": config.VERSION}
    config.ensure_config()
    if args.command == "list":
        return {"version": config.VERSION, "config": config.load_config(),
                "store": config.load_store(), "analysis_status": config.read_status(),
                "schedule_status": scheduler.status()}
    if args.command == "schedule":
        if args.action == "status":
            status = scheduler.status()
        else:
            status = scheduler.set_schedule(
                args.enabled, args.cadence, args.time, args.weekday,
                provider=args.provider, model=args.model,
            )
        return {"schedule_status": status}
    if args.command == "config":
        if args.action == "status":
            return {"config": config.load_config()}
        if args.provider is None and args.model is None and args.effort is None:
            raise ValueError("Provide at least one of --provider, --model, or --effort")
        return {"config": config.update_analyzer(provider=args.provider, model=args.model, effort=args.effort)}
    if args.command == "analyze":
        return analyzer.run_analysis(bg=args.bg, worker=args._bg_worker, local=args.no_llm,
                                     provider=args.provider, model=args.model, effort=args.effort)
    if args.command in ("paste", "send"):
        return transfer(args)
    return edit_snippets(args)


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    try:
        args = parser().parse_args(argv)
        result = dispatch(args)
        if args.command == "analyze" and args._bg_worker:
            print("Analysis finished")
        elif args.command == "version" and not args.json:
            print(f"herdr-prompt-snippets {config.VERSION}")
        else:
            print(json.dumps({"ok": True, **result}, ensure_ascii=False, indent=None if args.json else 2))
        return 0
    except (ValueError, OSError, RuntimeError, TypeError, KeyError) as exc:
        message = str(exc)
        if "--json" in argv:
            message = json.dumps({"ok": False, "error": message}, ensure_ascii=False)
        print(message, file=sys.stderr)
        return 1
