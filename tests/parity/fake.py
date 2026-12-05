#!/usr/bin/env python3
"""Stand-ins for the external commands used by the parity fixtures."""

import json
import os
from pathlib import Path
import sys


def app(args):
    if args == ["ls"]:
        state = Path(os.environ["FAKE_STATE"])
        path = Path(os.environ["FAKE_LS"])
        if state.is_file():
            path = Path(os.environ["FAKE_CREATED"])
        print(path.read_text(), end="")
    elif args[:2] == ["do", "space.new"]:
        Path(os.environ["FAKE_STATE"]).touch()
        print('{"terminal":"top-terminal"}')
    elif args[:2] == ["do", "pane.split"] and os.environ.get("FAKE_SPLIT_ERROR"):
        print('{"error":"split failed"}')
    elif args[:2] == ["do", "pane.close"] and os.environ.get("FAKE_CLOSE_ERROR"):
        print('{"error":"close failed"}')
    else:
        print("{}")


def log_herdr(tool, args):
    args = list(args)
    if "--argv" in args:
        i = args.index("--argv") + 1
        raw = args[i]
        argv = json.loads(raw)
        assert len(argv) == 4, argv
        expected = os.environ["FAKE_ENTRY"]
        assert argv[2] == expected, (argv, expected)
        args[i] = raw.replace(json.dumps(expected, ensure_ascii=False), '"<canonical entry>"')
    with open(os.environ["FAKE_LOG"], "a") as stream:
        print(json.dumps([tool, *args], ensure_ascii=False), file=stream)


tool = Path(sys.argv[0]).name
args = sys.argv[1:]
if tool == "herdr-app":
    log_herdr(tool, args)
    app(args)
elif tool == "hc":
    log_herdr(tool, args)
    print(os.environ.get("FAKE_HC", ""), end="")
elif tool == "jk":
    assert args[:4] == ["-c", "fixture", "run", "ls"] and args[5:] == ["--limit", "1", "--json"], args
    job = args[4]
    if job == "broken":
        print("offline message\n" * 4, file=sys.stderr)
        sys.exit(3)
    if job == "empty":
        payload = {"items": []}
    else:
        row = dict(number=42, status="completed", result="SUCCESS", startTime="2026-01-02T12:34:56Z")
        if job == "running":
            row.update(status="running", result=None, startTime="unchanged")
        if job == "failed":
            row.update(result="FAILURE", startTime=None)
        payload = {"items": [row]}
    print(json.dumps(payload))
elif tool == "scheduler":
    assert args == ["fixture account", "ls", "--json"], args
    print(Path(os.environ["FIXTURES"], "schedules.json").read_text(), end="")
elif tool == "scheduler-ok":
    assert args == ["ls", "--json"], args
    print('[{"name":"ok","loaded":true}]')
elif tool == "scheduler-bad":
    print("not json")
elif tool == "security":
    assert args == ["find-generic-password", "-s", "Claude Code-credentials", "-w"], args
    if "FAKE_KEYCHAIN" in os.environ:
        print(os.environ["FAKE_KEYCHAIN"])
    else:
        sys.exit(44)
elif tool == "agy-tty":
    import fcntl
    import struct
    import termios

    assert all(os.isatty(fd) for fd in (0, 1, 2))
    pid = os.getpid()
    assert pid == os.getsid(0) == os.getpgrp() == os.tcgetpgrp(0)
    with open("/dev/tty", "rb", buffering=0) as tty:
        rows, cols, *_ = struct.unpack("HHHH", fcntl.ioctl(tty, termios.TIOCGWINSZ, bytes(8)))
        assert (rows, cols) == (50, 140)
    assert os.environ["TERM"] == "xterm-256color"
    assert Path.cwd() == Path(os.environ["QUOTA_AGY_CWD"]).resolve()
    script = Path(os.environ["FIXTURES"], "agy")
    os.execv(script, [script])
else:
    raise SystemExit(f"Unexpected fixture command {tool!r}")
