import json
import tempfile
import unittest
from os.path import relpath
from pathlib import Path
from unittest.mock import patch

from lib.history import collect_candidates, normalize_text


class HistoryTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)

    def source(self, name, records, *, field="text", ts_field="ts", enabled=True):
        path = self.root / f"{name}.jsonl"
        with path.open("wb") as stream:
            for record in records:
                line = (
                    record
                    if isinstance(record, bytes)
                    else json.dumps(record, ensure_ascii=False).encode("utf-8")
                )
                stream.write(line + b"\n")
        return {
            "name": name,
            "path": str(path),
            "field": field,
            "ts_field": ts_field,
            "enabled": enabled,
        }

    def test_normalization_preserves_internal_punctuation(self):
        self.assertEqual(
            normalize_text("  REVIEW\n a.py,   테스트까지？！  "),
            "review a.py, 테스트까지",
        )

    def test_enabled_sources_merge_variants_and_keep_most_common_surface(self):
        now = 1_800_000_000
        claude = self.source("claude", [
            {"display": "Review the release plan.", "timestamp": (now - 1) * 1000},
            {"display": "Review the release plan.", "timestamp": (now - 2) * 1000},
            {"display": "Exclude this old request", "timestamp": (now - 100_000) * 1000},
        ], field="display", ts_field="timestamp")
        claude["path"] = "~/" + relpath(claude["path"], Path.home())
        codex = self.source("codex", [
            {"text": "REVIEW  THE RELEASE PLAN", "ts": now},
            b"not json",
            b'{"text": "\xff"}',
            ["wrong record shape"],
            {"text": ["wrong prompt shape"], "ts": now},
            {"text": "Reject undated request", "ts": "invalid"},
            {"text": "Reject NaN timestamp", "ts": "NaN"},
            {"text": " \t ", "ts": now},
        ])
        agy = self.source("agy", [
            {"display": "Verify the audit test accounts", "timestamp": (now - 3) * 1000},
        ], field="display", ts_field="timestamp")
        disabled = self.source("disabled", [
            {"text": "Exclude this disabled source", "ts": now},
        ], enabled=False)
        missing = {
            "name": "missing", "path": str(self.root / "missing.jsonl"),
            "field": "text", "ts_field": "ts", "enabled": True,
        }
        with patch("lib.history.time.time", return_value=now):
            scanned, candidates = collect_candidates({
                "lookback_days": 1, "sources": [claude, codex, agy, disabled, missing],
            })

        self.assertEqual(scanned, 4)
        self.assertEqual(candidates, [
            {
                "text": "Review the release plan.",
                "count": 3,
                "sources": ["claude", "codex"],
                "last_seen": now,
            },
            {
                "text": "Verify the audit test accounts",
                "count": 1,
                "sources": ["agy"],
                "last_seen": now - 3,
            },
        ])

    def test_filters_throwaways_pasted_output_and_obvious_credentials(self):
        dropped = [
            "ok", "a b c d e", "continue.", "please continue", "진행해", "계속 진행해줘",
            "/inspect something", "/compact",
            "x" * 421, "\n".join([" line"] * 7),
            "diff --git a/a.txt b/a.txt\n+new text",
            "I saw this error:\nTraceback truncated before the header",
            '{"request": "pasted JSON"}', '["pasted JSON"]', '{"partial":', '["partial"',
            "token prefixsk-example-credential", "token ghp_",
            "token gho_example", "authorization: Bearer fake-example",
            "key AIzaExample", "key AKIAExample",
            "-----BEGIN EXAMPLE PRIVATE KEY-----",
        ]
        accepted = ["/tmp/report.txt 내용을 확인해줘", "Review the deployment workflow."]
        codex = self.source(
            "codex",
            [{"text": text} for text in dropped + accepted]
            + [b'{"text": "Ignore the \\ud800 surrogate"}', b'{"text": "Ignore \\u0000 bytes"}'],
        )

        scanned, candidates = collect_candidates({"lookback_days": 0, "sources": [codex]})

        self.assertEqual(scanned, len(dropped + accepted) + 2)
        self.assertCountEqual([candidate["text"] for candidate in candidates], accepted)
        self.assertTrue(all(candidate["last_seen"] is None for candidate in candidates))

    def test_source_read_errors_surface(self):
        codex = self.source("codex", [])
        codex["path"] = str(self.root)

        with self.assertRaises(IsADirectoryError):
            collect_candidates({"sources": [codex]})

    def test_recurring_whole_prompts_then_clauses_and_prefixes_then_singles(self):
        whole = "Review the change history"
        texts = [
            whole, whole,
            "테스트 결과를 먼저 확인해줘. 그다음 배포 로그를 비교해줘.",
            "테스트 결과를 먼저 확인해줘. 체크아웃 브랜치를 확인해줘.",
            "테스트 결과를 먼저 확인해줘. 실패한 요청을 기록해줘.",
            "Compare today's deployment logs for production",
            "Compare today's deployment logs for staging",
            "Check a unique follow-up request",
        ]
        codex = self.source("codex", [{"text": text, "ts": index}
                                     for index, text in enumerate(texts)])
        scanned, candidates = collect_candidates({"sources": [codex]})

        self.assertEqual(scanned, len(texts))
        self.assertEqual(
            [(candidate["text"], candidate["count"]) for candidate in candidates[:3]],
            [
                (whole, 2),
                ("테스트 결과를 먼저 확인해줘.", 3),
                ("Compare today's deployment logs", 2),
            ],
        )
        self.assertTrue(all(candidate["count"] == 1 for candidate in candidates[3:]))

    def test_standalone_phrase_counts_embedded_occurrences_once_per_record(self):
        clause = "Review the deployment plan"
        codex = self.source("codex", [
            {"text": clause, "ts": 100},
            {"text": f"{clause}. {clause}. Verify the build output.", "ts": 200},
        ])

        _, candidates = collect_candidates({"sources": [codex]})

        self.assertEqual(candidates[0]["text"], clause + ".")
        self.assertEqual(candidates[0]["count"], 2)
        self.assertEqual(candidates[0]["last_seen"], 200)
        self.assertEqual(len(candidates), 2)

    def test_candidate_limit_preserves_recency_for_single_prompts(self):
        codex = self.source("codex", [
            {"text": f"Unique request index-{index}", "ts": index}
            for index in range(110)
        ])

        scanned, candidates = collect_candidates({"sources": [codex]})

        self.assertEqual(scanned, 110)
        self.assertEqual(len(candidates), 100)
        self.assertEqual(candidates[0]["last_seen"], 109)
