#!/bin/sh
set -eu

repo_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
exec python3 - "$repo_dir" "$@" <<'PY'
import argparse
from contextlib import ExitStack
import fcntl
import hashlib
import json
import os
from pathlib import Path
import plistlib
import pwd
import shutil
import stat
import subprocess
import sys
import tempfile


PROGRAM = "herdr-prompt-snippets"
MODS = ("prompt-snippets", "tabs-snippets", "factory-settings", "factory-decisions", "factory-inbox")
MANIFEST = ".herdr-prompt-snippets-install.json"
GENERATED = ("gpui-kit.d.ts", "jsconfig.json")
SCHEDULE_LABEL = "com.cskwork.herdr-prompt-snippets"


def present(path):
    return path.exists() or path.is_symlink()


def fingerprint(directory):
    """Record installed files so local changes survive an update or uninstall."""
    entries = {".": ["directory", stat.S_IMODE(directory.stat().st_mode)]}
    for path in directory.rglob("*"):
        relative = path.relative_to(directory).as_posix()
        if relative == MANIFEST:
            continue
        # GPUI creates editor metadata when it loads a mod.
        if path.name in GENERATED and not path.is_symlink() and path.is_file():
            continue
        if path.is_symlink():
            entries[relative] = ["link", os.readlink(path)]
        elif path.is_dir():
            entries[relative] = ["directory", stat.S_IMODE(path.stat().st_mode)]
        elif path.is_file():
            digest = hashlib.sha256()
            with path.open("rb") as source:
                for block in iter(lambda: source.read(1024 * 1024), b""):
                    digest.update(block)
            entries[relative] = ["file", stat.S_IMODE(path.stat().st_mode), digest.hexdigest()]
        else:
            raise ValueError(f"Unsupported file in mod directory: {path}")
    return entries


def installed_mod(directory):
    if not present(directory):
        return None
    manifest = directory / MANIFEST
    if directory.is_symlink() or manifest.is_symlink() or not manifest.is_file():
        raise ValueError(f"Refusing to replace or remove an unmanaged mod: {directory}")
    try:
        expected = json.loads(manifest.read_text(encoding="utf-8"))
    except ValueError as error:
        raise ValueError(f"Invalid installer manifest: {manifest}") from error
    if expected != fingerprint(directory):
        raise ValueError(f"Mod has local changes; move it aside before retrying: {directory}")
    return expected


def patch_layout(repo, herdr_home, action):
    subprocess.run(
        [sys.executable, str(repo / "scripts/patch-layout.py"), action,
         "--herdr-home", str(herdr_home)],
        check=True,
    )


def is_owned_program_args(program_args, resolved_cli):
    if not isinstance(program_args, list) or len(program_args) < 2:
        return False
    if program_args[:2] != [resolved_cli, "analyze"]:
        return False
    extra = program_args[2:]
    if len(extra) % 2 != 0:
        return False
    seen = set()
    for i in range(0, len(extra), 2):
        flag, value = extra[i], extra[i + 1]
        if flag not in ("--provider", "--model") or flag in seen:
            return False
        if not isinstance(value, str) or not value.strip():
            return False
        seen.add(flag)
    return True


def owned_schedule(source_cli):
    directory = Path(os.environ.get("HERDR_SNIPPETS_LAUNCH_AGENTS_DIR", "~/Library/LaunchAgents")).expanduser()
    plist = directory / f"{SCHEDULE_LABEL}.plist"
    if not present(plist):
        return
    if plist.is_symlink() or not plist.is_file():
        raise ValueError(f"Refusing to remove an unmanaged LaunchAgent: {plist}")
    try:
        with plist.open("rb") as scheduled_job:
            job = plistlib.load(scheduled_job)
    except plistlib.InvalidFileException as error:
        raise ValueError(f"Invalid LaunchAgent plist: {plist}") from error
    if (
        not isinstance(job, dict)
        or job.get("Label") != SCHEDULE_LABEL
        or not is_owned_program_args(job.get("ProgramArguments"), str(source_cli.resolve()))
    ):
        raise ValueError(f"Refusing to remove an unmanaged LaunchAgent: {plist}")
    if not source_cli.is_file() or not os.access(source_cli, os.X_OK):
        raise ValueError(f"Expected an executable CLI to disable the LaunchAgent: {source_cli}")
    return plist


def disable_schedule(source_cli, plist):
    env = os.environ.copy()
    # A disposable HOME must not operate on the signed-in user's launchd domain.
    if sys.platform == "darwin":
        account_home = Path(pwd.getpwuid(os.getuid()).pw_dir).resolve()
        if Path.home().resolve() != account_home:
            env["HERDR_SNIPPETS_SKIP_LAUNCHCTL"] = "1"
    subprocess.run([str(source_cli), "schedule", "set", "--enabled", "false"], env=env, check=True)
    if present(plist):
        raise ValueError(f"The CLI did not remove the LaunchAgent: {plist}")


def install(repo, herdr_home, source_cli, cli_link, existing, has_cli, previous_cli):
    mods = herdr_home / "mods"
    checker = shutil.which("herdr-app") if os.environ.get("SKIP_HERDR_CHECK") != "1" else None
    if checker is None:
        print("Skipping mod checks (herdr-app unavailable or SKIP_HERDR_CHECK=1).", file=sys.stderr)

    # Stage on the mods filesystem so publishing a complete mod only needs a rename.
    staging = Path(tempfile.mkdtemp(prefix=f".{PROGRAM}-", dir=mods))
    previous = staging / "previous"
    try:
        previous.mkdir()
        candidates = {}
        for name in MODS:
            candidate = staging / name
            shutil.copytree(
                repo / "mods" / name, candidate, symlinks=True,
                ignore=shutil.ignore_patterns(*GENERATED),
            )
            if name == "prompt-snippets" and cli_link != Path.home() / ".local/bin" / PROGRAM:
                (candidate / "cli-path.js").write_text(
                    f"export default {json.dumps(str(cli_link))};\n", encoding="utf-8"
                )
            contents = fingerprint(candidate)
            (candidate / MANIFEST).write_text(json.dumps(contents, sort_keys=True), encoding="utf-8")
            if contents != existing[name]:
                editor_config = mods / name / "jsconfig.json"
                if editor_config.is_file():
                    shutil.copy2(editor_config, candidate / editor_config.name)
                candidates[name] = candidate

        with ExitStack() as rollback:
            for name, candidate in candidates.items():
                target = mods / name
                if existing[name] is not None:
                    backup = previous / name
                    target.rename(backup)
                    rollback.callback(backup.rename, target)
                candidate.rename(target)
                rollback.callback(target.rename, candidate)

            if previous_cli:
                cli_link.unlink()
                rollback.callback(cli_link.symlink_to, previous_cli)
            if not has_cli or previous_cli:
                cli_link.symlink_to(source_cli)
                rollback.callback(cli_link.unlink)
            if checker:
                for name in MODS:
                    subprocess.run([checker, "check", str(mods / name)], check=True)
            patch_layout(repo, herdr_home, "install")
            rollback.pop_all()
    except BaseException:
        if previous.exists() and any(previous.iterdir()):
            print(f"Could not restore previous mods. Copies remain in {previous}.", file=sys.stderr)
        else:
            shutil.rmtree(staging)
        raise
    shutil.rmtree(staging)


def main():
    repo = Path(sys.argv[1])
    parser = argparse.ArgumentParser(prog="install.sh", allow_abbrev=False)
    parser.add_argument("--uninstall", action="store_true", help="remove the Herdr integration")
    options = parser.parse_args(sys.argv[2:])

    default_prefix = (Path.home() / ".local").resolve()
    prefix = Path(os.environ.get("PREFIX") or default_prefix).expanduser().resolve()
    herdr_home = Path(os.environ.get("HERDR_APP_HOME") or Path.home() / ".config/herdr-app").expanduser().resolve()
    os.environ["HERDR_APP_HOME"] = str(herdr_home)
    bin_dir = prefix / "bin"
    mods = herdr_home / "mods"
    source_cli = repo / "bin" / PROGRAM
    cli_link = bin_dir / PROGRAM

    if not (repo / "scripts/patch-layout.py").is_file():
        raise ValueError(f"Missing layout patcher: {repo / 'scripts/patch-layout.py'}")
    if not options.uninstall:
        if not source_cli.is_file() or not os.access(source_cli, os.X_OK):
            raise ValueError(f"Expected an executable CLI at {source_cli}")
        for name in MODS:
            if not (repo / "mods" / name / "mod.json").is_file():
                raise ValueError(f"Missing source mod: {repo / 'mods' / name}")
        herdr_home.mkdir(parents=True, exist_ok=True)
        bin_dir.mkdir(parents=True, exist_ok=True)

    with ExitStack() as locks:
        # Hold the directory locks through layout changes, without leaving lock files.
        for directory in sorted({herdr_home, bin_dir.resolve()}):
            if directory.is_dir():
                fd = os.open(directory, os.O_RDONLY)
                locks.callback(os.close, fd)
                fcntl.flock(fd, fcntl.LOCK_EX)

        has_cli = present(cli_link)
        existing = {name: installed_mod(mods / name) for name in MODS}
        previous_cli = None
        if has_cli and (not cli_link.is_symlink() or os.readlink(cli_link) != str(source_cli)):
            previous_cli = cli_link.resolve()
            if (not cli_link.is_symlink() or not all(existing.values()) or not previous_cli.is_file()
                    or previous_cli.name != PROGRAM or previous_cli.parent.name != "bin"
                    or previous_cli.read_bytes() != source_cli.read_bytes()):
                raise ValueError(f"Refusing to replace or remove an unmanaged CLI: {cli_link}")
            # An older checkout may still run a scheduled analysis.
            if options.uninstall:
                print("Leaving the separately installed Snippets integration in place.")
                return
            if owned_schedule(previous_cli):
                raise ValueError("Turn Auto off in the old Snippets panel, retry this installer, "
                                 "then re-enable Auto to move the schedule to this checkout.")

        if options.uninstall:
            schedule = owned_schedule(source_cli)
            patch_layout(repo, herdr_home, "uninstall")
            if schedule is not None:
                disable_schedule(source_cli, schedule)
            for name in MODS:
                if existing[name] is not None:
                    shutil.rmtree(mods / name)
            if has_cli:
                cli_link.unlink()
            print("Uninstalled Herdr prompt snippets.")
        else:
            mods.mkdir(parents=True, exist_ok=True)
            install(repo, herdr_home, source_cli, cli_link, existing, has_cli, previous_cli)
            print(f"Installed Herdr prompt snippets. The CLI is at {cli_link}.")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        print(f"install.sh: {error}", file=sys.stderr)
        sys.exit(1)
PY
