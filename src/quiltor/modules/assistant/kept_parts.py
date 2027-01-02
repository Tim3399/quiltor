"""The finished parts of a world extraction, kept so that a later run goes on from part k (T-346).

A kept part is what the model answered, with the paragraphs it cites, and which text it had
carried. The next run goes through the same loop and takes a kept part where it would call the
model, so folding, order and duplicates are settled by the same code either way. Two hashes
decide whether it may: one over everything the run reads (`fingerprint`), one over what this part
was asked with (`part_key`).
"""

from __future__ import annotations

import json
from collections.abc import Callable, Mapping, Sequence
from dataclasses import replace
from typing import Any

from quiltor.domain.canonical_json import canonical_digest
from quiltor.domain.story_world.knowledge import KnowledgeChunk, build_knowledge, scoped_chapters

#: What a run reads beside the chapters. The engine is its kind and provider; a browser names its
#: model beside it.
_READ = ("mode", "question", "language", "engine", "engineModel", "figures", "worldRevision")
#: The chunks that carry manuscript text; the others tell of the world.
MANUSCRIPT_KINDS = frozenset({"chapter", "chapter-note"})
#: What the parts of one job may take in the queue file. A part beyond it is asked again.
MAX_KEPT_BYTES = 8 * 1024 * 1024


def _digest(value: object) -> str:
    return canonical_digest(value, errors="surrogatepass")


def fingerprint(payload: Mapping[str, Any], *, model: str, release: str) -> str:
    """Equal for two runs that would ask the same model the same things in the same order: a
    changed chapter, world, model, option or product version starts from the first part."""
    chapters = scoped_chapters(payload.get("manuscript") or {}, payload.get("chapterIds") or [])
    return _digest([chapters, [payload.get(key) for key in _READ], model, release])


def part_key(
    current: Mapping[str, Any], chapter_ids: Sequence[str], world: Mapping[str, Any], done: int
) -> str:
    """What one part is asked with: the text still to read and the world with every proposal so
    far. After a gap that brings a new proposal, no later part matches any more."""
    return _digest([scoped_chapters(current, chapter_ids), world, done])


class KeptParts:
    """The kept parts of one job. ``state`` is what an earlier run left, ``save`` stores it.

    ``earlier`` is the other job ``state`` comes from. Where its parts were
    taken, it has them until this one ends with parts to go on from; then they are this one's
    alone (D-838)."""

    def __init__(
        self,
        of: str,
        state: Mapping[str, Any] | None,
        save: Callable[[dict[str, Any]], None],
        *,
        earlier: str = "",
    ) -> None:
        same = state is not None and state.get("of") == of
        self._of = of
        self._save = save
        self._parts: dict[str, dict[str, Any]] = (
            {str(part["key"]): dict(part) for part in state.get("parts") or []}
            if state is not None and same
            else {}
        )
        #: The part a later run begins with: the first one without an answer.
        self._next = int(state.get("next") or 1) if state is not None and same else 1
        #: Only where its parts were taken: else they stay where they are.
        self._from = (earlier or str(state.get("from") or "")) if state is not None and same else ""
        self._number = 0
        self.gap = False
        if earlier:
            # The calls of another job are counted there, not a second time.
            for part in self._parts.values():
                result = part["result"]
                steps = [step for step in result.get("agentTrace") or [] if not _is_metrics(step)]
                part["result"] = {**result, "agentTrace": steps}
        self._bytes = sum(_size(part) for part in self._parts.values())
        self._full = False

    def _store(self) -> None:
        state = {"of": self._of, "next": self._next, "parts": list(self._parts.values())}
        self._save({**state, "from": self._from} if self._from else state)

    def take(
        self, key: str, current: Mapping[str, Any], chapter_ids: Sequence[str]
    ) -> tuple[dict[str, Any], list[KnowledgeChunk], dict[str, Any] | None, int] | None:
        """The answer of this part, the chunks it had carried, the world it had written out and
        how many parts were ahead; None when it has to be asked."""
        part = self._parts.get(key)
        if part is None:
            return None
        chunks = {chunk.id: chunk for chunk in build_knowledge(current, {}, chapter_ids)}
        sent = [
            replace(chunks[chunk_id], text=chunks[chunk_id].text[:length])
            for chunk_id, length in part["sent"]
            if chunk_id in chunks
        ]
        if len(sent) != len(part["sent"]):
            return None
        self._number += 1
        self._advance()
        return part["result"], sent, part["world"], int(part["ahead"])

    def keep(
        self,
        key: str,
        result: dict[str, Any],
        sent: Sequence[KnowledgeChunk],
        world: dict[str, Any] | None,
        ahead: int,
    ) -> None:
        """Keep this answer. The text that was sent is not stored, only the ids of its chunks and
        how much of each went; the answer itself holds the paragraphs it cites in full."""
        self._number += 1
        part = {
            "key": key,
            "result": result,
            "sent": [
                [chunk.id, len(chunk.text)] for chunk in sent if chunk.kind in MANUSCRIPT_KINDS
            ],
            "world": world,
            "ahead": ahead,
        }
        self._bytes += _size(part)
        self._full = self._full or self._bytes > MAX_KEPT_BYTES
        if self._full:
            return
        self._advance()
        self._parts[key] = part
        self._store()

    def lost(self, *, again: bool) -> None:
        """This part has no answer. A later run begins here if it can be answered ``again``, so
        not when its text is too much for the model."""
        self._number += 1
        if again and not self.gap:
            if not self._full:
                self._next = self._number
            self.gap = True
            self._store()

    def _advance(self) -> None:
        if not self.gap and not self._full:
            self._next = max(self._next, self._number + 1)


def _size(part: Mapping[str, Any]) -> int:
    text = json.dumps(part, ensure_ascii=False, separators=(",", ":"))
    return len(text.encode("utf-8", "surrogatepass"))


def _is_metrics(step: object) -> bool:
    return isinstance(step, dict) and step.get("step") == "metrics"


__all__ = ["MAX_KEPT_BYTES", "KeptParts", "fingerprint", "part_key"]
