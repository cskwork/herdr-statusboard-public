"""Collect reusable prompt candidates from configured local JSONL histories."""

import json
import math
import re
import time
from collections import Counter, defaultdict
from dataclasses import dataclass, field
from pathlib import Path
from typing import Iterator, Optional


_MAX_CANDIDATES = 100
_MAX_PREFIX_WORDS = 8
_TRAILING_PUNCTUATION = re.compile(r"[\s.,!?;:…。，！？；：]+$")
_SLASH_COMMAND = re.compile(r"/[a-zA-Z0-9_-]+(?:[ \t]+[^\r\n]*)?")
_PASTED_OUTPUT = re.compile(
    r"^\s*(?:diff\s+-|@@\s|(?:---|\+\+\+)[ \t]|Traceback\b|```)",
    re.MULTILINE,
)
_SECRET = re.compile(r"sk-|gh[po]_|AIza|AKIA|(?i:bearer)(?:\s|$)|-----BEGIN(?:\s|$)")
_INVALID_CHARACTERS = re.compile(r"[\x00\ud800-\udfff]")
_CLAUSE_BREAK = re.compile(r"(?<=[.!?;])\s+|(?<=[。！？；])\s*|\n+")
_WORD = re.compile(r"\S+")
_HANGUL = re.compile(r"[가-힣]")
_THROWAWAY = frozenset(
    {
        "continue", "continue please", "please continue", "go on", "go ahead",
        "keep going", "proceed", "please proceed", "do it", "try again",
        "okay", "thanks", "thank you", "yes please", "no thanks", "sounds good",
        "looks good", "perfect",
        "계속해", "계속해줘", "계속 해줘", "계속 진행", "계속 진행해",
        "계속 진행해줘", "계속 진행해주세요", "계속해주세요", "진행해",
        "진행해줘", "진행 해줘", "진행해주세요", "진행해 주세요", "그대로 진행해",
        "좋아요", "다시 해줘", "알겠어", "감사합니다", "그렇게 해줘",
    }
)
_PREFIX_END_WORDS = frozenset(
    {
        "a", "an", "and", "as", "at", "by", "for", "from", "in", "into",
        "of", "on", "or", "the", "to", "with", "그리고", "또는", "및",
    }
)


def normalize_text(text: str) -> str:
    """Return the comparison key for a prompt or snippet."""
    collapsed = " ".join(text.casefold().split())
    return _TRAILING_PUNCTUATION.sub("", collapsed)


@dataclass
class _Cluster:
    surfaces: Counter = field(default_factory=Counter)
    sources: set[str] = field(default_factory=set)
    last_seen: Optional[float] = None
    count: int = 0

    def add(self, text: str, source: str, timestamp: Optional[float]) -> None:
        self.surfaces[text] += 1
        self.sources.add(source)
        self.count += 1
        if timestamp is not None and (self.last_seen is None or timestamp > self.last_seen):
            self.last_seen = timestamp

    def include(self, other: "_Cluster") -> None:
        self.surfaces.update(other.surfaces)
        self.sources.update(other.sources)
        self.count += other.count
        if other.last_seen is not None and (
            self.last_seen is None or other.last_seen > self.last_seen
        ):
            self.last_seen = other.last_seen

    def candidate(self) -> dict:
        return {
            "text": self.surfaces.most_common(1)[0][0],
            "count": self.count,
            "sources": sorted(self.sources),
            "last_seen": self.last_seen,
        }


@dataclass
class _Phrase:
    cluster: _Cluster = field(default_factory=_Cluster)
    parent: str = ""
    varies: bool = False
    whole_clause: bool = False


def _timestamp(value: object) -> Optional[float]:
    if isinstance(value, bool) or not isinstance(value, (int, float, str)):
        return None
    try:
        seconds = float(value)
    except (ValueError, OverflowError):
        return None
    if not math.isfinite(seconds) or seconds < 0:
        return None
    return seconds / 1000 if seconds >= 100_000_000_000 else seconds


def _records(path: Path) -> Iterator[dict]:
    try:
        with path.expanduser().open("rb") as stream:
            for line in stream:
                try:
                    record = json.loads(line)
                except (ValueError, RecursionError):
                    continue
                if isinstance(record, dict):
                    yield record
    except FileNotFoundError:
        return


def _usable(text: str, key: str) -> bool:
    if (
        len(key.replace(" ", "")) < 6
        or not any(char.isalnum() for char in key)
        or key in _THROWAWAY
        or len(text) > 420
        or len(text.splitlines()) > 6
        or _SLASH_COMMAND.fullmatch(text)
        or _PASTED_OUTPUT.search(text)
        or _SECRET.search(text)
        or _INVALID_CHARACTERS.search(text)
        or text[0] in "{["
    ):
        return False
    return True


def _phrase_surfaces(text: str, parent: str) -> dict[str, tuple[str, bool]]:
    surfaces = {}
    for clause in _CLAUSE_BREAK.split(text):
        clause = clause.strip()
        key = normalize_text(clause)
        words = list(_WORD.finditer(clause))
        min_words = 2 if _HANGUL.search(clause) else 3
        if len(words) < min_words:
            continue
        if key != parent and _usable(clause, key):
            surfaces[key] = (clause, True)
        for end in range(min_words, min(len(words) - 1, _MAX_PREFIX_WORDS) + 1):
            prefix = clause[:words[end - 1].end()]
            prefix_key = normalize_text(prefix)
            if prefix_key.rsplit(" ", 1)[-1] in _PREFIX_END_WORDS:
                continue
            if prefix_key != parent and _usable(prefix, prefix_key):
                surfaces.setdefault(prefix_key, (prefix, False))
    return surfaces


def _representative_phrases(phrases: dict[str, _Phrase]) -> Iterator[tuple[str, _Cluster]]:
    # An equally frequent longer phrase carries more context than its prefix.
    redundant = set()
    for key, phrase in phrases.items():
        words = key.split()
        for end in range(2, min(len(words) - 1, _MAX_PREFIX_WORDS) + 1):
            prefix = " ".join(words[:end])
            shorter = phrases.get(prefix)
            if (
                shorter is not None
                and not shorter.whole_clause
                and shorter.cluster.count == phrase.cluster.count
            ):
                redundant.add(prefix)
    for key, phrase in phrases.items():
        if key not in redundant:
            yield key, phrase.cluster


def collect_candidates(config: dict) -> tuple[int, list[dict]]:
    """Return the number of in-window prompt records and ranked candidates."""
    days = config.get("lookback_days", 0)
    cutoff = time.time() - days * 86_400 if days > 0 else None
    scanned = 0
    whole: dict[str, _Cluster] = defaultdict(_Cluster)
    phrases: dict[str, _Phrase] = defaultdict(_Phrase)
    for source in config.get("sources", []):
        if not source.get("enabled", True):
            continue
        path = source.get("path")
        if not isinstance(path, str) or not path:
            continue
        name = source["name"]
        for record in _records(Path(path)):
            timestamp = _timestamp(record.get(source["ts_field"]))
            if cutoff is not None and (timestamp is None or timestamp < cutoff):
                continue
            text = record.get(source["field"])
            if not isinstance(text, str) or not text.strip():
                continue
            text = text.strip()
            scanned += 1
            key = normalize_text(text)
            if not _usable(text, key):
                continue
            whole[key].add(text, name, timestamp)
            for phrase_key, (surface, whole_clause) in _phrase_surfaces(text, key).items():
                phrase = phrases[phrase_key]
                if not phrase.parent:
                    phrase.parent = key
                phrase.varies |= phrase.parent != key
                phrase.whole_clause |= whole_clause
                phrase.cluster.add(surface, name, timestamp)

    recurring = {key: cluster for key, cluster in whole.items() if cluster.count > 1}
    reusable = {}
    for key, phrase in phrases.items():
        if key in recurring or not (phrase.varies or key in whole):
            continue
        if key in whole:
            phrase.cluster.include(whole[key])
            phrase.whole_clause = True
        reusable[key] = phrase

    singles = (
        (key, group)
        for key, group in whole.items()
        if key not in recurring and key not in reusable
    )
    ranked = []
    for tier in (recurring.items(), _representative_phrases(reusable), singles):
        remaining = _MAX_CANDIDATES - len(ranked)
        ranked.extend(
            sorted(
                tier,
                key=lambda item: (
                    -item[1].count,
                    item[1].last_seen is None,
                    -(item[1].last_seen or 0),
                    item[0],
                ),
            )[:remaining]
        )
        if len(ranked) >= _MAX_CANDIDATES:
            break
    return scanned, [cluster.candidate() for _, cluster in ranked]
