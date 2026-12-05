# herdr-prompt-snippets Contract (v0.2.0)

This contract defines the shared interface between the Python CLI (`bin/herdr-prompt-snippets`) and the Herdr GPUI mods (`mods/prompt-snippets`, `mods/tabs-snippets`).

## 1. Directories & Environment Overrides

- `HERDR_SNIPPETS_CONFIG_DIR`: defaults to `~/.config/herdr-prompt-snippets`
  - `config.json`: analyzer, sources, and schedule preferences
  - `snippets.json`: persisted Top-10 + pinned/custom snippets and last analysis metadata
- `HERDR_SNIPPETS_STATE_DIR`: defaults to `~/.local/state/herdr-prompt-snippets`
  - `analyze.status.json`: live status of background/foreground analyze runs
  - `analyze.log`: latest background analyze log
- `HERDR_SNIPPETS_LAUNCH_AGENTS_DIR`: defaults to `~/Library/LaunchAgents`
  - `com.cskwork.herdr-prompt-snippets.plist`: macOS LaunchAgent label `com.cskwork.herdr-prompt-snippets`

## 2. `config.json` Schema

```json
{
  "version": 1,
  "top_k": 10,
  "lookback_days": 90,
  "analyzer": {
    "provider": "claude",
    "model": "haiku",
    "reasoning_effort": "medium",
    "timeout_sec": 180
  },
  "sources": [
    { "name": "claude", "path": "~/.claude/history.jsonl", "field": "display", "ts_field": "timestamp", "enabled": true },
    { "name": "codex", "path": "~/.codex/history.jsonl", "field": "text", "ts_field": "ts", "enabled": true },
    { "name": "agy", "path": "~/.gemini/antigravity-cli/history.jsonl", "field": "display", "ts_field": "timestamp", "enabled": true }
  ],
  "schedule": {
    "enabled": false,
    "cadence": "daily",
    "time": "09:00",
    "weekday": 1,
    "provider": "claude",
    "model": "haiku"
  }
}
```

- `analyzer.provider`: `"claude"` (default for manual Analyze, model `"haiku"`) | `"codex"` (e.g. `"gpt-6.1-terra"`, `"gpt-6.2-astra"`) | `"agy"` | `"local"`.
- `schedule.provider` / `schedule.model`: default `"claude"` / `"haiku"` (used by the LaunchAgent scheduled job).
- `schedule.cadence`: `"daily"` | `"weekly"`.
- `schedule.time`: `"HH:MM"` 24-hour local time.
- `schedule.weekday`: integer `1..7` (ISO Mon=1 .. Sun=7; converted to launchd Weekday Sun=0, Mon=1..Sat=6).

## 3. `snippets.json` Schema

```json
{
  "version": 1,
  "updated_at": "2026-12-02T00:00:00Z",
  "last_analysis": {
    "status": "ok",
    "provider": "codex",
    "model": "gpt-6.2-astra",
    "reasoning_effort": "medium",
    "started_at": "2026-12-02T00:00:00Z",
    "finished_at": "2026-12-02T00:00:12Z",
    "scanned_prompts": 27197,
    "candidate_count": 80,
    "error": null
  },
  "snippets": [
    {
      "id": "snip-a1b2c3d4",
      "title": "Commit, push, and release",
      "text": "커밋하고 푸시하고 릴리즈까지 해줘",
      "count": 18,
      "source": "auto",
      "pinned": false,
      "tags": ["git"],
      "updated_at": "2026-12-02T00:00:12Z"
    }
  ]
}
```

- `source`: `"auto"` or `"custom"`.
- Merge rule during `analyze`:
  1. Keep all existing snippets where `pinned == true` OR `source == "custom"` in their existing order.
  2. Fill remaining slots up to `top_k` with newly extracted `"auto"` snippets whose normalized `text` does not duplicate any kept snippet.
  3. If `len(kept) >= top_k`, keep all `kept` items intact (never drop custom/pinned snippets).

## 4. `analyze.status.json` Schema

```json
{
  "running": false,
  "pid": null,
  "started_at": "2026-12-02T00:00:00Z",
  "finished_at": "2026-12-02T00:00:12Z",
  "stage": "done",
  "provider": "codex",
  "model": "gpt-6.2-astra",
  "error": null
}
```

- When reading status, if `running` is `true` and `pid` is no longer alive (`os.kill(pid, 0)` fails with `ProcessLookupError`), report `running: false` and `stage: "stale"` (or `"failed"`).

## 5. CLI Subcommands (all support `--json`)

Exit code `0` on success, non-zero on error (with error message on stderr; if `--json` is passed, stderr or stdout error JSON `{ "ok": false, "error": "..." }` is acceptable, and exit code != 0).

1. `herdr-prompt-snippets list --json`
   Returns:
   ```json
   {
     "ok": true,
     "version": "0.2.0",
     "config": { ... },
     "store": { ... },
     "analysis_status": { "running": false, ... },
     "schedule_status": {
       "enabled": false,
       "loaded": false,
       "cadence": "daily",
       "time": "09:00",
       "weekday": 1,
       "provider": "claude",
       "model": "haiku",
       "plist_path": "..."
     }
   }
   ```
2. `herdr-prompt-snippets analyze [--bg] [--no-llm] [--provider <p>] [--model <m>] [--effort <e>] [--json]`
   - Without `--bg`: runs synchronously, writes `snippets.json` and `analyze.status.json`, prints `{ "ok": true, "store": ..., "analysis_status": ... }`.
   - With `--bg`: if already running (alive pid), returns `{ "ok": true, "started": false, "already_running": true, "analysis_status": ... }`; otherwise spawns detached background worker (`start_new_session=True`), records pid in `analyze.status.json`, returns immediately with `{ "ok": true, "started": true, "analysis_status": ... }`.
3. `herdr-prompt-snippets add --title <str> --text <str> [--pin] [--tags a,b] [--json]`
   - Adds a `"custom"` snippet (pinned by default if `--pin` passed, or `--pin` boolean; custom items are always preserved across re-analysis). Returns `{ "ok": true, "snippet": ..., "store": ... }`.
4. `herdr-prompt-snippets update --id <id> [--title <str>] [--text <str>] [--pin true|false] [--tags a,b] [--json]`
   - Editing `title` or `text` marks `source = "custom"` and `pinned = true` (unless `--pin false` explicitly passed).
   - Toggling `--pin` alone updates `pinned` without changing `source`.
   - Returns `{ "ok": true, "snippet": ..., "store": ... }`.
5. `herdr-prompt-snippets delete --id <id> [--json]`
   - Removes snippet by id. Returns `{ "ok": true, "deleted": <snippet>, "store": ... }`.
6. `herdr-prompt-snippets move --id <id> --direction up|down [--json]`
   - Swaps snippet one position up or down. Returns `{ "ok": true, "store": ... }`.
7. `herdr-prompt-snippets paste (--id <id> | --text <str>) [--json]`
   - Copies exact snippet text to system clipboard (`pbcopy` on macOS, `wl-copy`/`xclip`/`xsel` on Linux). Returns `{ "ok": true, "length": <int> }`.
8. `herdr-prompt-snippets send --id <id> --terminal <addr> [--json]`
   - Invokes `hc send <addr> <text>` to paste and press Enter in that terminal. Returns `{ "ok": true, "terminal": <addr> }`.
9. `herdr-prompt-snippets schedule status [--json]`
   - Returns `{ "ok": true, "schedule_status": ... }`.
10. `herdr-prompt-snippets schedule set --enabled true|false [--cadence daily|weekly] [--time HH:MM] [--weekday 1..7] [--provider <p>] [--model <m>] [--json]`
    - Updates `config.json`, writes/loads or unloads/removes macOS LaunchAgent plist (`com.cskwork.herdr-prompt-snippets`), and returns `{ "ok": true, "schedule_status": ... }`.
11. `herdr-prompt-snippets config status [--json]`
    - Returns `{ "ok": true, "config": ... }`.
12. `herdr-prompt-snippets config set [--provider codex|claude|agy|local] [--model <str>] [--effort low|medium|high] [--json]`
    - Updates `config.json["analyzer"]` atomically and returns `{ "ok": true, "config": ... }`.
13. `herdr-prompt-snippets version`
    - Prints `herdr-prompt-snippets 0.2.0`.

## 6. Herdr Mod & Layout Integration

- Sidepanel mod name: `prompt-snippets` (`mods/prompt-snippets/main.js`, `mod.json`, `snippets.svg`).
- Tab bar mod name: `tabs-snippets` (`mods/tabs-snippets/main.js`, `mod.json`, `win-*.svg`), cloned from Herdr's shipped `tabs` mod, adding a `Snippets` toggle button right after `Files` and `Changes`.
- Layout block id inside `panel-body` stack: `"prompt-snippets"` with `"content": { "mod": "prompt-snippets" }`.
- Clicking `Snippets` in the tab bar runs:
  - if open: `run("layout.hide", { id: "panel" })`
  - if closed/other: `run("layout.select", { stack: "panel-body", child: "prompt-snippets" }); run("layout.show", { id: "panel" })`.
- `tabs-snippets` always shows the `Snippets` button whenever `"prompt-snippets"` exists in `panel-body` (in addition to `enabled` panels for `files` and `changes`), and remembers `"prompt-snippets"` per space in `localStorage`.
