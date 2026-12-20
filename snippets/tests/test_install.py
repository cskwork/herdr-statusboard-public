import json
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
import tempfile
import unittest


REPO = Path(__file__).resolve().parents[1]
PATCH_LAYOUT = REPO / "scripts" / "patch-layout.py"
MODS = ("prompt-snippets", "tabs-snippets", "factory-settings", "factory-decisions", "factory-inbox")
LAUNCH_AGENT = "com.cskwork.herdr-prompt-snippets"


def block(block_id, mod, **content):
    return {"id": block_id, "type": "block", "content": {"mod": mod, **content}}


def desktop_layout():
    return {
        "id": "root",
        "type": "row",
        "titlebar": "none",
        "children": [
            {
                "id": "work",
                "type": "column",
                "children": [
                    block("tabs", "tabs", props={"example": True}),
                    {
                        "id": "work-body",
                        "type": "row",
                        "children": [
                            {
                                "id": "panel",
                                "type": "column",
                                "hidden": True,
                                "children": [
                                    {
                                        "id": "panel-body",
                                        "type": "stack",
                                        "active": "files",
                                        "children": [
                                            block("files", "files"),
                                            block("changes", "changes"),
                                        ],
                                    }
                                ],
                            }
                        ],
                    },
                ],
            }
        ],
    }


def find_block(layout, block_id):
    if layout.get("id") == block_id:
        return layout
    for child in layout.get("children", []):
        found = find_block(child, block_id)
        if found is not None:
            return found
    return None


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def write_json(path, payload):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")


class InstallTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.sandbox = Path(temp.name).resolve()
        self.home = self.sandbox / "home"
        self.home.mkdir()
        self.herdr_home = self.sandbox / "Herdr home"
        self.layouts = self.herdr_home / "layouts"
        self.shared = self.herdr_home / "shared.json"
        self.prefix = self.sandbox / "local prefix"
        self.fake_bin = self.sandbox / "fake-bin"
        self.fake_bin.mkdir()
        self.env = {
            "HOME": str(self.home),
            "HERDR_APP_HOME": str(self.herdr_home),
            "HERDR_SNIPPETS_CONFIG_DIR": str(self.home / "config"),
            "HERDR_SNIPPETS_STATE_DIR": str(self.home / "state"),
            "HERDR_SNIPPETS_LAUNCH_AGENTS_DIR": str(self.home / "LaunchAgents"),
            "HERDR_SNIPPETS_SKIP_LAUNCHCTL": "1",
            "PREFIX": str(self.prefix),
            "PATH": os.pathsep.join((str(self.fake_bin), str(Path(sys.executable).parent), os.defpath)),
        }
        self.executable(self.fake_bin / "launchctl", "exit 97\n")

    def executable(self, path, body):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("#!/bin/sh\n" + body, encoding="utf-8")
        path.chmod(0o755)

    def run_command(self, *args, cwd=REPO, expected_status=0):
        result = subprocess.run(
            args, cwd=cwd, env=self.env, capture_output=True, text=True, timeout=30
        )
        self.assertEqual(result.returncode, expected_status, result.stdout + result.stderr)
        return result

    def patch_layout(self, action, *options):
        self.run_command(sys.executable, PATCH_LAYOUT, action, "--herdr-home", self.herdr_home, *options)

    def assert_installed_layout(self, layout, tabs_mod="tabs-snippets"):
        tabs = find_block(layout, "tabs")
        self.assertEqual(tabs["content"], {"mod": tabs_mod, "props": {"example": True}})
        stack = find_block(layout, "panel-body")
        self.assertEqual(stack["active"], "files")
        self.assertEqual([child["id"] for child in stack["children"]], ["files", "changes", "prompt-snippets", "factory-settings"])
        self.assertEqual(find_block(layout, "prompt-snippets"), block("prompt-snippets", "prompt-snippets"))
        self.assertEqual(find_block(layout, "factory-settings"), block("factory-settings", "factory-settings"))

    def test_main_and_manifest_marked_layouts_are_cloned_and_restored(self):
        for name in ("main", "bundled-desktop"):
            with self.subTest(name=name):
                original = self.layouts / f"{name}.json"
                installed = self.herdr_home / "installed.json"
                write_json(original, desktop_layout())
                write_json(self.shared, {"layout": name, "example": "kept"})
                write_json(installed, {"layout:bundled-desktop": {"json": "example-hash"}})
                original_bytes = original.read_bytes()
                installed_bytes = installed.read_bytes()

                self.patch_layout("install")
                active = read_json(self.shared)["layout"]
                self.assertEqual(active, f"{name}-snippets")
                clone = self.layouts / f"{active}.json"
                parsed = read_json(clone)
                self.assertEqual(parsed["cloned_from"], {"name": name, "version": "installed"})
                self.assert_installed_layout(parsed)
                self.assertEqual(original.read_bytes(), original_bytes)
                clone_bytes = clone.read_bytes()

                self.patch_layout("install")
                self.assertEqual(read_json(self.shared), {"layout": active, "example": "kept"})
                self.assertEqual(clone.read_bytes(), clone_bytes)
                write_json(self.shared, {"layout": active, "example": "edited"})

                self.patch_layout("uninstall")
                self.patch_layout("uninstall")
                self.assertEqual(read_json(self.shared), {"layout": name, "example": "edited"})
                self.assertFalse(clone.exists())
                self.assertEqual(original.read_bytes(), original_bytes)
                self.assertEqual(installed.read_bytes(), installed_bytes)

    def test_personal_layout_backup_is_created_once_and_uninstall_preserves_edits(self):
        name = "personal"
        personal = self.layouts / f"{name}.json"
        backup = self.layouts / f"{name}.json.pre-snippets.bak"
        original = desktop_layout()
        custom_tabs = block("auxiliary-tabs", "custom-tabs", props={"example": "keep"})
        find_block(original, "work")["children"].append(custom_tabs)
        write_json(personal, original)
        write_json(self.layouts / "main.json", desktop_layout())
        write_json(self.shared, {"layout": "main"})
        original_bytes = personal.read_bytes()

        self.patch_layout("install", "--layout", name)
        edited = read_json(personal)
        self.assert_installed_layout(edited)
        self.assertEqual(find_block(edited, "auxiliary-tabs"), custom_tabs)
        self.assertEqual(backup.read_bytes(), original_bytes)
        self.assertEqual(read_json(self.shared), {"layout": "main"})

        find_block(edited, "panel")["size"] = {"px": 420}
        write_json(personal, edited)
        edited_bytes = personal.read_bytes()
        self.patch_layout("install", "--layout", name)
        self.assertEqual(personal.read_bytes(), edited_bytes)
        self.assertEqual(backup.read_bytes(), original_bytes)
        self.assertEqual(list(self.layouts.glob(f"{backup.name}*")), [backup])

        new_tabs = {"mod": "custom-tabs", "props": {"example": "user edit"}}
        find_block(edited, "tabs")["content"] = new_tabs
        write_json(personal, edited)
        self.patch_layout("uninstall", "--layout", name)
        self.patch_layout("uninstall", "--layout", name)

        find_block(original, "panel")["size"] = {"px": 420}
        find_block(original, "tabs")["content"] = new_tabs
        self.assertEqual(read_json(personal), original)
        self.assertEqual(read_json(self.shared), {"layout": "main"})
        self.assertEqual(backup.read_bytes(), original_bytes)

    def test_sheet_tabs_get_a_separate_button_and_survive_reinstall_and_uninstall(self):
        path = self.layouts / "personal.json"
        original = desktop_layout()
        tabs = find_block(original, "tabs")
        tabs.update(size={"px": 46}, window_drag=True)
        tabs["content"]["mod"] = "sheet-tabs"
        write_json(path, original)
        write_json(self.shared, {"layout": "personal"})
        self.patch_layout("install")
        self.patch_layout("install")
        row = find_block(read_json(path), "tabs")
        sheet, toggle = row["children"]
        self.assertEqual(sheet["content"], tabs["content"])
        self.assertEqual(toggle["content"], {"mod": "tabs-snippets", "props": {"toggleOnly": True}})
        self.patch_layout("uninstall")
        self.assertEqual(read_json(path), original)

    def test_repurposed_sheet_button_survives_uninstall_and_blocks_reinstall(self):
        path = self.layouts / "personal.json"
        layout = desktop_layout()
        find_block(layout, "tabs")["content"]["mod"] = "sheet-tabs"
        write_json(path, layout)
        write_json(self.shared, {"layout": "personal"})
        self.patch_layout("install")
        edited = read_json(path)
        find_block(edited, "snippets-toggle")["content"] = {"mod": "personal-button"}
        write_json(path, edited)
        self.patch_layout("uninstall")
        preserved = path.read_bytes()
        self.assertEqual(find_block(read_json(path), "snippets-toggle")["content"]["mod"], "personal-button")
        result = self.run_command(sys.executable, PATCH_LAYOUT, "install", "--herdr-home", self.herdr_home, expected_status=1)
        self.assertIn("another purpose", result.stderr)
        self.assertEqual(path.read_bytes(), preserved)

    def test_install_preserves_a_custom_primary_tab_bar(self):
        personal = self.layouts / "personal.json"
        layout = desktop_layout()
        find_block(layout, "tabs")["content"]["mod"] = "my-tab-bar"
        write_json(personal, layout)
        write_json(self.shared, {"layout": "personal"})

        self.patch_layout("install")
        self.assert_installed_layout(read_json(personal), tabs_mod="my-tab-bar")

        self.patch_layout("uninstall")
        self.assertEqual(read_json(personal), layout)

    def test_uninstall_preserves_edited_clone_and_another_active_layout(self):
        write_json(self.layouts / "main.json", desktop_layout())
        write_json(self.shared, {"layout": "main"})
        self.patch_layout("install")
        clone = self.layouts / (read_json(self.shared)["layout"] + ".json")
        edited = read_json(clone)
        edited["titlebar"] = "native"
        find_block(edited, "panel-body")["active"] = "prompt-snippets"
        write_json(clone, edited)
        write_json(self.layouts / "another.json", desktop_layout())
        write_json(self.shared, {"layout": "another"})

        self.patch_layout("uninstall")

        result = read_json(clone)
        self.assertEqual(result["titlebar"], "native")
        self.assertEqual(result["cloned_from"], edited["cloned_from"])
        self.assertIsNone(find_block(result, "prompt-snippets"))
        stack = find_block(result, "panel-body")
        self.assertIn(stack["active"], [child["id"] for child in stack["children"]])
        self.assertEqual(find_block(result, "tabs")["content"]["mod"], "tabs")
        self.assertEqual(read_json(self.shared), {"layout": "another"})

    def test_reinstall_reuses_an_edited_clone_after_restoring_main(self):
        main = self.layouts / "main.json"
        write_json(main, desktop_layout())
        original_bytes = main.read_bytes()
        write_json(self.shared, {"layout": "main"})
        self.patch_layout("install")
        self.assertEqual(read_json(self.shared)["layout"], "main-snippets")
        clone = self.layouts / "main-snippets.json"
        edited = read_json(clone)
        find_block(edited, "panel")["size"] = {"px": 420}
        write_json(clone, edited)

        self.patch_layout("uninstall")
        self.assertEqual(read_json(self.shared), {"layout": "main"})
        retained = read_json(clone)
        self.assertEqual(find_block(retained, "panel")["size"], {"px": 420})
        self.assertIsNone(find_block(retained, "prompt-snippets"))
        self.assertEqual(find_block(retained, "tabs")["content"]["mod"], "tabs")

        self.patch_layout("install")
        self.assertEqual(read_json(self.shared), {"layout": "main-snippets"})
        self.assertEqual(read_json(clone), edited)
        self.assertEqual(main.read_bytes(), original_bytes)

    def test_shell_installer_round_trip_is_idempotent(self):
        project = self.sandbox / "project checkout"
        project.mkdir()
        shutil.copy2(REPO / "install.sh", project)
        shutil.copytree(REPO / "scripts", project / "scripts")
        shutil.copytree(REPO / "mods", project / "mods")
        cli = project / "bin" / "herdr-prompt-snippets"
        self.executable(
            cli,
            'set -eu\n'
            'printf "%s\\n" "$*" >> "$HOME/schedule.log"\n'
            '[ "$1 $2 $3 $4" = "schedule set --enabled false" ]\n'
            '[ "$HERDR_SNIPPETS_SKIP_LAUNCHCTL" = 1 ]\n'
            f'rm -- "$HERDR_SNIPPETS_LAUNCH_AGENTS_DIR/{LAUNCH_AGENT}.plist"\n',
        )
        self.executable(
            self.fake_bin / "herdr-app",
            'set -eu\n'
            '[ "$#" -eq 2 ]\n'
            '[ "$1" = check ]\n'
            '[ -f "$2/mod.json" ]\n'
            '[ -f "$2/main.js" ]\n'
            'printf "%s\\n" "$2" >> "$HOME/checks.log"\n',
        )
        original = self.layouts / "main.json"
        write_json(original, desktop_layout())
        original_bytes = original.read_bytes()
        write_json(self.shared, {"layout": "main"})
        cli_link = self.prefix / "bin" / cli.name
        installed_mods = self.herdr_home / "mods"
        snippets_dir = Path(self.env["HERDR_SNIPPETS_CONFIG_DIR"])
        config = snippets_dir / "config.json"
        snippets = snippets_dir / "snippets.json"
        write_json(config, {"schedule": {"enabled": False}, "example": "keep"})
        write_json(snippets, {"version": 1, "snippets": [{"id": "example", "source": "custom"}]})
        config_before = config.read_bytes()
        snippets_before = snippets.read_bytes()

        for _ in range(2):
            self.run_command("./install.sh", cwd=project)
            self.assertTrue(cli_link.is_symlink())
            self.assertEqual(cli_link.resolve(), cli)
            active = read_json(self.shared)["layout"]
            self.assertEqual(active, "main-snippets")
            self.assert_installed_layout(read_json(self.layouts / f"{active}.json"))
            for mod in MODS:
                installed = installed_mods / mod
                self.assertTrue(installed.is_dir())
                self.assertFalse(installed.is_symlink())
                for name in ("mod.json", "main.js"):
                    self.assertEqual(
                        (installed / name).read_bytes(),
                        (project / "mods" / mod / name).read_bytes(),
                    )

        checks = (self.home / "checks.log").read_text(encoding="utf-8").splitlines()
        self.assertEqual(set(checks), {str(installed_mods / mod) for mod in MODS})
        agents_dir = Path(self.env["HERDR_SNIPPETS_LAUNCH_AGENTS_DIR"])
        agents_dir.mkdir(exist_ok=True)
        launch_agent = agents_dir / f"{LAUNCH_AGENT}.plist"
        with launch_agent.open("wb") as handle:
            plistlib.dump({
                "Label": LAUNCH_AGENT,
                "ProgramArguments": [str(cli), "analyze", "--provider", "claude", "--model", "haiku"],
            }, handle)
        launch_agent_bytes = launch_agent.read_bytes()
        schedule_log = self.home / "schedule.log"

        shared_bytes = self.shared.read_bytes()
        self.shared.write_text("{not valid json", encoding="utf-8")
        result = self.run_command("./install.sh", "--uninstall", cwd=project, expected_status=1)
        self.assertIn("shared.json", result.stderr)
        self.assertEqual(launch_agent.read_bytes(), launch_agent_bytes)
        self.assertFalse(schedule_log.exists())
        self.assertTrue(cli_link.is_symlink())
        self.assertEqual(cli_link.resolve(), cli)
        for mod in MODS:
            self.assertTrue((installed_mods / mod / "main.js").is_file())
        self.shared.write_bytes(shared_bytes)

        for _ in range(2):
            self.run_command("./install.sh", "--uninstall", cwd=project)
            self.assertFalse(launch_agent.exists())
            self.assertFalse(cli_link.is_symlink())
            self.assertFalse(cli_link.exists())
            for mod in MODS:
                self.assertFalse((installed_mods / mod).exists())
            self.assertEqual(read_json(self.shared), {"layout": "main"})
            self.assertEqual(config.read_bytes(), config_before)
            self.assertEqual(snippets.read_bytes(), snippets_before)
            self.assertEqual(original.read_bytes(), original_bytes)
        schedule_calls = schedule_log.read_text(encoding="utf-8").splitlines()
        self.assertEqual(schedule_calls, ["schedule set --enabled false"])
