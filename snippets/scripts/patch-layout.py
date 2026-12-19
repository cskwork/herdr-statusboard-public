#!/usr/bin/env python3
"""Install or remove the Snippets integration in Herdr layout files."""

import argparse
import fcntl
import hashlib
import json
import os
import stat
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Optional


SHIPPED = {"main", "terminals", "win98"}
SNIPPETS = "prompt-snippets"
FACTORY = "factory-settings"
TABS = "tabs"
SNIPPETS_TABS = "tabs-snippets"
SHEET = "snippets-sheet-tabs"
TOGGLE = "snippets-toggle"


class LayoutError(Exception):
    pass


def read_file(path):
    try:
        if not stat.S_ISREG(path.lstat().st_mode):
            raise LayoutError(f"Expected a regular file: {path}")
        return path.read_bytes()
    except FileNotFoundError:
        return None


def object_from(raw, path, default=None):
    if raw is None:
        if default is not None:
            return default
        raise LayoutError(f"Missing file: {path}")
    try:
        value = json.loads(raw)
    except (UnicodeError, ValueError) as error:
        raise LayoutError(f"Invalid JSON in {path}: {error}") from error
    if not isinstance(value, dict):
        raise LayoutError(f"Expected a JSON object in {path}")
    return value


def json_bytes(value):
    return (json.dumps(value, indent=2, ensure_ascii=False) + "\n").encode("utf-8")


def layout_name(value):
    if (
        not isinstance(value, str)
        or not value
        or value in {".", ".."}
        or any(char in "/\\" or ord(char) < 32 for char in value)
    ):
        raise LayoutError(f"Invalid layout name: {value!r}")
    return value


@dataclass(frozen=True)
class Change:
    path: Path
    before: Optional[bytes]
    after: Optional[bytes]

    def write(self, before, after):
        if read_file(self.path) != before:
            raise LayoutError(f"File changed during update: {self.path}")
        if after is None:
            self.path.unlink()
            return

        with tempfile.NamedTemporaryFile(dir=self.path.parent, delete=False) as file:
            temporary = Path(file.name)
            try:
                file.write(after)
                if before is not None:
                    os.fchmod(file.fileno(), stat.S_IMODE(self.path.stat().st_mode))
                file.close()
                if before is None:
                    os.link(temporary, self.path)
                else:
                    os.replace(temporary, self.path)
            finally:
                temporary.unlink(missing_ok=True)


def apply_changes(changes):
    completed = []
    try:
        for change in changes:
            if change.before != change.after:
                change.write(change.before, change.after)
                completed.append(change)
    except (LayoutError, OSError) as error:
        failures = []
        for change in reversed(completed):
            try:
                change.write(change.after, change.before)
            except (LayoutError, OSError) as rollback_error:
                failures.append(str(rollback_error))
        if failures:
            raise LayoutError(f"{error}. Rollback also failed: {', '.join(failures)}") from error
        raise


def nodes(node):
    yield node
    for key in ("children", "floating"):
        children = node.get(key)
        if isinstance(children, list):
            for child in children:
                if isinstance(child, dict):
                    yield from nodes(child)


def node_by_id(layout, identifier):
    matches = [node for node in nodes(layout) if node.get("id") == identifier]
    if len(matches) > 1:
        raise LayoutError(f"Duplicate layout node id: {identifier}")
    return matches[0] if matches else {}


def mod_content(node):
    content = node.get("content")
    return content if node.get("type") == "block" and isinstance(content, dict) else {}


def panel_children(panel):
    children = panel.get("children")
    return children if panel.get("type") == "stack" and isinstance(children, list) else None


def sheet_toggle():
    return {"id": TOGGLE, "type": "block", "size": {"px": 86},
            "content": {"mod": SNIPPETS_TABS, "props": {"toggleOnly": True}}}


def patch(layout, record):
    panel = node_by_id(layout, "panel-body")
    children = panel_children(panel)
    if children is None:
        raise LayoutError("Layout needs a panel-body stack. Choose a compatible layout such as main.")
    tabs = node_by_id(layout, TABS)
    tabs_content = mod_content(tabs)
    snippet = node_by_id(layout, SNIPPETS)
    if snippet and (snippet not in children or mod_content(snippet).get("mod") != SNIPPETS):
        raise LayoutError(f"Layout already uses the {SNIPPETS!r} node id for another purpose.")

    if not snippet:
        record["panel_added"] = True
        record["panel_active"] = panel.get("active")
        children.append({"id": SNIPPETS, "type": "block", "content": {"mod": SNIPPETS}})
    factory = node_by_id(layout, FACTORY)
    if factory and (factory not in children or mod_content(factory).get("mod") != FACTORY):
        raise LayoutError(f"Layout already uses the {FACTORY!r} node id for another purpose.")
    if not factory:
        record["factory_added"] = True
        record.setdefault("panel_active", panel.get("active"))
        children.append({"id": FACTORY, "type": "block", "content": {"mod": FACTORY}})
    if tabs_content.get("mod") == TABS:
        record["tabs_replaced"] = True
        tabs_content["mod"] = SNIPPETS_TABS
    elif tabs_content.get("mod") == "sheet-tabs":
        if node_by_id(layout, SHEET) or node_by_id(layout, TOGGLE):
            raise LayoutError("Layout already uses the Snippets tab button IDs.")
        # Keep the installed sheet-tabs mod and its layout-specific behavior.
        record["sheet_wrapped"] = True
        tabs["type"] = "row"
        tabs["children"] = [
            {"id": SHEET, "type": "block", "content": tabs.pop("content")},
            sheet_toggle(),
        ]
    elif tabs.get("type") == "row" and mod_content(node_by_id(tabs, SHEET)).get("mod") == "sheet-tabs":
        toggle = node_by_id(layout, TOGGLE)
        if not toggle:
            tabs["children"].append(sheet_toggle())
            record["sheet_wrapped"] = True
        elif toggle not in tabs["children"] or mod_content(toggle) != sheet_toggle()["content"]:
            raise LayoutError(f"Layout uses {TOGGLE!r} for another purpose; rename that node before retrying.")


def unpatch(layout, record):
    for flag, ident in (("factory_added", FACTORY), ("panel_added", SNIPPETS)):
        if not record.get(flag):
            continue
        panel = node_by_id(layout, "panel-body")
        children = panel_children(panel)
        snippet = node_by_id(layout, ident)
        if children is not None and snippet in children and mod_content(snippet).get("mod") == ident:
            children.remove(snippet)
            if panel.get("active") == ident:
                child_ids = [child["id"] for child in children if isinstance(child, dict) and "id" in child]
                previous = record.get("panel_active")
                if previous in child_ids:
                    panel["active"] = previous
                elif child_ids:
                    panel["active"] = child_ids[0]
                else:
                    panel.pop("active")

    if record.get("sheet_wrapped"):
        tabs = node_by_id(layout, TABS)
        if tabs.get("type") == "row":
            sheet = node_by_id(tabs, SHEET)
            toggle = node_by_id(tabs, TOGGLE)
            if (tabs.get("children") == [sheet, sheet_toggle()]
                    and sheet.get("type") == "block" and set(sheet) == {"id", "type", "content"}):
                tabs["type"] = "block"
                tabs["content"] = sheet["content"]
                del tabs["children"]
            elif toggle == sheet_toggle() and toggle in tabs.get("children", []):
                tabs["children"].remove(toggle)

    if record.get("tabs_replaced"):
        tabs_content = mod_content(node_by_id(layout, TABS))
        if tabs_content.get("mod") == SNIPPETS_TABS:
            tabs_content["mod"] = TABS


def shipped(name, layout, installed):
    origin = layout.get("cloned_from")
    has_provenance = isinstance(origin, dict) and bool(origin.get("name") and origin.get("version"))
    return name in SHIPPED or (f"layout:{name}" in installed and not has_provenance)


def owned_clone(layout, source):
    return layout.get("cloned_from") == {"name": source, "version": "installed"}


def layout_digest(layout):
    canonical = json.dumps(layout, sort_keys=True).encode("utf-8")
    return hashlib.sha256(canonical).hexdigest()


class HerdrLayouts:
    def __init__(self, home):
        self.layouts = home / "layouts"
        self.state_path = home / "data" / "prompt-snippets-install.json"
        self.shared_path = home / "shared.json"
        self.installed_path = home / "installed.json"
        for directory in (self.layouts, self.state_path.parent):
            if directory.is_symlink():
                raise LayoutError(f"Expected a Herdr directory, got a symlink: {directory}")
        self.state_raw = read_file(self.state_path)
        state = object_from(self.state_raw, self.state_path, {"version": 1, "layouts": {}})
        self.records = state.get("layouts")
        if state.get("version") != 1 or not isinstance(self.records, dict):
            raise LayoutError(f"Unsupported install metadata in {self.state_path}")
        for name, record in self.records.items():
            layout_name(name)
            if not isinstance(record, dict):
                raise LayoutError(f"Invalid install metadata for layout {name!r}")
            if record.get("source") is not None:
                source = layout_name(record["source"])
                if name != f"{source}-snippets":
                    raise LayoutError(f"Invalid clone name in metadata: {name!r}")
                if "retained_digest" not in record:
                    layout_name(record.get("previous_layout"))

    def read_shared(self):
        raw = read_file(self.shared_path)
        shared = object_from(raw, self.shared_path, {})
        return raw, shared, layout_name(shared.get("layout", "main"))

    def read_installed(self):
        return object_from(read_file(self.installed_path), self.installed_path, {})

    def path(self, name):
        return self.layouts / f"{name}.json"

    def metadata_change(self):
        value = json_bytes({"version": 1, "layouts": self.records}) if self.records else None
        return Change(self.state_path, self.state_raw, value)

    def install(self, selected):
        shared_raw, shared, active = self.read_shared()
        name = selected or active
        path = self.path(name)
        raw = read_file(path)
        layout = object_from(raw, path)
        installed = self.read_installed()
        create_clone = False

        if shipped(name, layout, installed):
            source = name
            name = f"{source}-snippets"
            path = self.path(name)
            raw = read_file(path)
            record = self.records.get(name)
            if raw is None:
                if shipped(name, {}, installed) or (record is not None and record.get("source") != source):
                    raise LayoutError(f"Clone name {name!r} is already reserved by another layout.")
                layout["cloned_from"] = {"name": source, "version": "installed"}
                previous = source if name == active else active
                self.records[name] = {"source": source, "previous_layout": previous}
                create_clone = True
            else:
                if record is None or record.get("source") != source:
                    raise LayoutError(f"Cannot create clone {name!r}: {path} already exists.")
                layout = object_from(raw, path)

        record = self.records.setdefault(name, {})
        source = record.get("source")
        if source is not None and not owned_clone(layout, source):
            raise LayoutError(f"Cannot use clone {name!r}: its origin has changed.")
        if "retained_digest" in record:
            if layout_digest(layout) != record["retained_digest"]:
                raise LayoutError(f"Cannot reuse clone {name!r}: the retained layout has changed since uninstall.")
            record.pop("retained_digest")
            record["previous_layout"] = active
        original = json_bytes(layout)
        patch(layout, record)
        patched = json_bytes(layout)
        changes = []
        if create_clone:
            record["clone_digest"] = hashlib.sha256(patched).hexdigest()
        elif source is None and patched != original:
            backup = path.with_suffix(".json.pre-snippets.bak")
            if read_file(backup) is None:
                changes.append(Change(backup, None, raw))

        switch = source is not None and name != active
        if switch:
            record["previous_layout"] = active
        updated = patched if create_clone or patched != original else raw
        changes.extend((self.metadata_change(), Change(path, raw, updated)))
        if switch:
            shared["layout"] = name
            changes.append(Change(self.shared_path, shared_raw, json_bytes(shared)))

        made_data_directory = not self.state_path.parent.exists()
        self.state_path.parent.mkdir(exist_ok=True)
        try:
            apply_changes(changes)
        except (LayoutError, OSError):
            if made_data_directory and not any(self.state_path.parent.iterdir()):
                self.state_path.parent.rmdir()
            raise

    def restore_layout(self, record, removing):
        names = [record["previous_layout"], record["source"], "main"]
        visited = set()
        while names:
            name = names.pop(0)
            if name in visited:
                continue
            visited.add(name)
            prior = removing.get(name, {})
            if prior.get("source") is not None and prior["previous_layout"] != name:
                names[:0] = [prior["previous_layout"], prior["source"]]
            elif read_file(self.path(name)) is not None:
                return name
        raise LayoutError("No previous Herdr layout is available to restore.")

    def uninstall(self, selected):
        removing = {
            name: record
            for name, record in self.records.items()
            if "retained_digest" not in record and selected in (None, name, record.get("source"))
        }
        if not removing:
            return

        installed = self.read_installed()
        shared_raw, shared, active = self.read_shared()
        changes = []
        restore = None
        for name, record in removing.items():
            path = self.path(name)
            raw = read_file(path)
            source = record.get("source")
            retained = None
            if raw is not None:
                layout = object_from(raw, path)
                if shipped(name, layout, installed) or (source is not None and not owned_clone(layout, source)):
                    raise LayoutError(f"Cannot remove Snippets from {name!r}: layout ownership changed.")
                if source is not None and hashlib.sha256(raw).hexdigest() == record.get("clone_digest"):
                    changes.append(Change(path, raw, None))
                else:
                    original = json_bytes(layout)
                    unpatch(layout, record)
                    updated = json_bytes(layout)
                    if updated != original:
                        changes.append(Change(path, raw, updated))
                    if source is not None:
                        retained = {"source": source, "retained_digest": layout_digest(layout)}
            if source is not None and name == active and record["previous_layout"] != name:
                restore = self.restore_layout(record, removing)
            if retained is None:
                del self.records[name]
            else:
                self.records[name] = retained

        if restore is not None:
            shared["layout"] = restore
            changes.insert(0, Change(self.shared_path, shared_raw, json_bytes(shared)))
        changes.append(self.metadata_change())
        apply_changes(changes)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("install", "uninstall"))
    parser.add_argument("--herdr-home", required=True, type=Path)
    parser.add_argument("--layout", help="Layout name (default: active layout on install)")
    args = parser.parse_args()
    try:
        selected = layout_name(args.layout) if args.layout is not None else None
        home = args.herdr_home.expanduser().resolve()
        if args.action == "uninstall" and not home.exists():
            return 0
        if not home.is_dir():
            raise LayoutError(f"Herdr home is not a directory: {home}")
        try:
            lock = os.open(home / "layouts", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        except FileNotFoundError:
            if args.action == "uninstall":
                HerdrLayouts(home).uninstall(selected)
                return 0
            raise
        try:
            fcntl.flock(lock, fcntl.LOCK_EX)
            layouts = HerdrLayouts(home)
            if args.action == "install":
                layouts.install(selected)
            else:
                layouts.uninstall(selected)
        finally:
            os.close(lock)
    except (LayoutError, OSError, UnicodeError) as error:
        print(f"patch-layout: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
