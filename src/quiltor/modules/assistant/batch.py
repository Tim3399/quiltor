"""Batch-mode orchestration: grouping chapters into token-budgeted calls, folding
earlier groups' proposals into a figures-shaped view for cross-group dedup, and the
rough time estimate shown before a user opts into batch mode."""

from __future__ import annotations

import math
from collections.abc import Callable
from typing import Any

from quiltor.domain.story_world.knowledge import scoped_chapters
from quiltor.modules.assistant.extraction_run import (
    ExtractionRun,
    failures_trace,
    missing_trace,
    partial_reply,
)
from quiltor.modules.assistant.kept_parts import KeptParts
from quiltor.modules.assistant.ports import AssistantProgressStore, InferenceUnavailableError
from quiltor.modules.assistant.prompts import DEFAULT_ASSISTANT_LANGUAGE, UNTITLED_CHAPTER
from quiltor.modules.assistant.sampling import EvalSampling

# Per-group ceiling for batch mode's chapter grouping. Chapters vary a lot in length (a
# confirmed 277-4679 words across one test manuscript), so groups are built by walking
# chapters and accumulating real token counts up to this ceiling, not a flat chapter count
# -- a fixed "N chapters per call" would just be a smaller version of the same fragile
# constant this whole feature exists to get away from.
BATCH_GROUP_TOKEN_BUDGET = 3500


def reads_in_groups(run_batches: bool, chapter_ids: list[str] | None, mode: str) -> bool:
    """Whether a request is taken group by group. Naming chapters makes a chat one call, also
    with `runBatches`; an extraction is always taken in parts."""
    return run_batches and (not chapter_ids or mode == "world_extraction")


def estimate_batch_seconds(chapter_count: int, factor: float = 1.0) -> float:
    """Rough estimate only, deliberately conservative and presented as a range, not a
    false-precision number: group_count * (a typical group's max_tokens / a slow-end
    tokens-per-second figure observed for this model on this machine)."""
    if chapter_count <= 0:
        return 0.0
    group_count = max(1, round(chapter_count * 1400 / BATCH_GROUP_TOKEN_BUDGET))
    seconds_per_group = 1200 / 9  # a compound-request-sized max_tokens budget / slow-end tok/s
    return group_count * seconds_per_group * factor


def _format_minutes(seconds: float) -> str:
    return str(max(1, round(seconds / 60)))


# An en dash between word joiners: a range of minutes does not break at the dash (T-534).
_RANGE = "\u2060\u2013\u2060"


def broad_scope_message(chapter_count: int) -> str:
    low, high = (
        estimate_batch_seconds(chapter_count, 0.7),
        estimate_batch_seconds(chapter_count, 1.3),
    )
    minutes = f"{_format_minutes(low)}{_RANGE}{_format_minutes(high)} Minuten"
    if chapter_count == 1:
        return (
            "Das betrifft dein ganzes Kapitel. Eine einzelne Anfrage bekäme dafür entweder "
            "nicht genug Kontext oder nicht genug Antwortraum. Ich kann das Kapitel stattdessen "
            f"Teil für Teil lesen, lokal geschätzt {minutes}. "
            "Wähle es selbst aus, oder lass mich das Kapitel in Teilen lesen."
        )
    return (
        f"Das betrifft alle {chapter_count} Kapitel. Eine einzelne Anfrage bekäme dafür entweder "
        f"nicht genug Kontext oder nicht genug Antwortraum. Ich kann die Kapitel stattdessen "
        f"Teil für Teil lesen, lokal geschätzt {minutes}. "
        f"Wähle einzelne Kapitel aus, oder lass mich alle Kapitel in Teilen lesen."
    )


def broad_scope_reply(chapter_count: int) -> dict[str, Any]:
    """Same content as broad_scope_message(), plus the messageKey/messageParams the frontend
    needs to render it in the interface language -- see locales/{de,en}/assistant.ts's
    broadScopeMessage key (and broadScopeMessageOne, which the frontend takes for one chapter)."""
    low, high = (
        estimate_batch_seconds(chapter_count, 0.7),
        estimate_batch_seconds(chapter_count, 1.3),
    )
    return {
        "message": broad_scope_message(chapter_count),
        "messageKey": "broadScopeMessage",
        "messageParams": {
            "chapterCount": chapter_count,
            "minMinutes": _format_minutes(low),
            "maxMinutes": _format_minutes(high),
        },
    }


def batch_summary_reply(
    chapter_count: int, group_count: int, proposal_count: int
) -> dict[str, Any]:
    """Same content the batch summary previously hardcoded inline, plus the messageKey the
    frontend needs -- see locales/{de,en}/assistant.ts's batchSummary key."""
    return {
        "message": (
            f"{chapter_count} Kapitel verarbeitet, {proposal_count} Vorschläge vorbereitet. "
            "Jeder Vorschlag kann einzeln geprüft und übernommen werden."
        ),
        "messageKey": "batchSummary",
        "messageParams": {
            "chapters": chapter_count,
            "groups": group_count,
            "proposals": proposal_count,
        },
    }


def _group_chapters_by_budget(
    chapters: list[dict[str, Any]],
    identity: str,
    budget: int,
    count_tokens: Callable[[str], int],
) -> list[list[str]]:
    """Group chapter IDs so each group's combined chapter text stays within budget tokens,
    instead of a flat chapter count -- chapter length varies a lot (a confirmed
    277-4679 words across one test manuscript), so a fixed "N chapters per call" would
    just reintroduce the same fixed-constant fragility batch mode exists to get away from."""
    groups: list[list[str]] = []
    current: list[str] = []
    used = 0
    for chapter in chapters:
        tokens = count_tokens(str(chapter.get("body") or ""))
        if current and used + tokens > budget:
            groups.append(current)
            current, used = [], 0
        current.append(chapter["id"])
        used += tokens
    if current:
        groups.append(current)
    return groups


def open_choice_ids(results: list[dict[str, Any]]) -> set[str]:
    """The tempIds of the ambiguous creates in ``results``: proposals that wait for the
    author's choice and are never created as they stand (proposal_resolution, T-344)."""

    return {
        str((envelope.get("proposal") or {}).get("tempId"))
        for result in results
        for envelope in result.get("proposalEnvelopes") or []
        if isinstance(envelope, dict)
        and (envelope.get("resolution") or {}).get("outcome") == "ambiguous"
    }


def without_open_candidates(result: dict[str, Any], open_ids: set[str]) -> dict[str, Any]:
    """``result`` with the open choices of earlier parts or groups taken out of its own
    ambiguous proposals' candidates.

    Earlier proposals stay folded into the next part's world, so the same name resolves to the
    open proposal instead of becoming a second card (F-344-12). Only as a candidate of
    another ambiguous mention it is wrong: it is not an element yet (F-344-10).
    """

    if not open_ids:
        return result
    envelopes = []
    for envelope in result.get("proposalEnvelopes") or []:
        resolution = envelope.get("resolution") if isinstance(envelope, dict) else None
        if not isinstance(resolution, dict) or resolution.get("outcome") != "ambiguous":
            envelopes.append(envelope)
            continue
        own = str((envelope.get("proposal") or {}).get("tempId"))
        hidden = open_ids - {own}
        envelopes.append(
            {
                **envelope,
                "resolution": {
                    **resolution,
                    "candidateIds": [
                        item for item in resolution.get("candidateIds") or [] if item not in hidden
                    ],
                    **(
                        {
                            "candidates": [
                                item
                                for item in resolution["candidates"]
                                if str(item.get("id")) not in hidden
                            ]
                        }
                        if isinstance(resolution.get("candidates"), list)
                        else {}
                    ),
                },
            }
        )
    return {**result, "proposalEnvelopes": envelopes}


def _merge_accumulated(
    figures: dict[str, Any], accumulated: list[dict[str, Any]]
) -> dict[str, Any]:
    """Fold earlier batch proposals into the next group's resolver snapshot.

    Creates use their temp IDs as canonical staged IDs; element updates and presence
    changes are applied to the copied snapshot. A later group therefore sees the full
    proposed state and cannot emit the same logical operation again.
    """
    nodes, edges, timeline, presence = (
        [dict(item) for item in figures.get("nodes") or []],
        [dict(item) for item in figures.get("edges") or []],
        [dict(item) for item in figures.get("timeline") or []],
        [dict(item) for item in figures.get("presence") or []],
    )
    for proposal in accumulated:
        kind = proposal.get("kind")
        if kind == "create_element":
            nodes.append({**(proposal.get("element") or {}), "id": proposal.get("tempId")})
        elif kind == "update_element":
            identifier = proposal.get("elementId")
            patch = proposal.get("patch") or {}
            nodes = [{**node, **patch} if node.get("id") == identifier else node for node in nodes]
        elif kind == "create_relationship":
            relation = proposal.get("relationship") or {}
            edges.append(
                {
                    "id": f"temp:edge:{len(edges)}",
                    "from": relation.get("from"),
                    "to": relation.get("to"),
                    "directed": relation.get("directed"),
                    "label": relation.get("label"),
                }
            )
        elif kind == "create_timeline_moment":
            timeline.append({**(proposal.get("moment") or {}), "id": proposal.get("tempId")})
        elif kind == "set_presence":
            canonical = {
                key: proposal[key]
                for key in ("elementId", "placeId", "momentId")
                if key in proposal
            }
            identity = (canonical.get("elementId"), canonical.get("momentId"))
            matching = next(
                (
                    index
                    for index, item in enumerate(presence)
                    if (item.get("elementId"), item.get("momentId")) == identity
                ),
                None,
            )
            if matching is None:
                presence.append({"id": f"temp:presence:{len(presence)}", **canonical})
            else:
                presence[matching] = {**presence[matching], **canonical}
    return {
        **figures,
        "nodes": nodes,
        "edges": edges,
        "timeline": timeline,
        "presence": presence,
    }


class _PartCount:
    """Reports the running part of a batch job, counted over all its groups (T-530).

    ``done`` holds the finished parts only. A part is reported when it begins and never when it
    ends, so the count is not full while the job still works. ``total`` is an estimate.

    How many parts a later group takes is known only once it runs. A group is estimated from
    its size (``sizes``, its manuscript tokens) at the tokens one part was seen to carry, so the
    total barely moves when the group starts (T-530, N1). The tokens per part are a lower bound
    (size / parts), so the guess leans to more parts, not fewer.

    A group of one part says only that the part held at least that much: a short first chapter
    would make every later one look like hundreds of parts (F-530-2). So a group teaches when it
    took more than one part, or when its one part carried more than assumed (F-530-3). Until
    then a later group counts at ``per_part`` tokens a part, the group budget, and the very first
    group counts as one until its first part.
    """

    def __init__(
        self,
        report: Callable[[int, int, str], None],
        groups: int,
        sizes: list[int] | None = None,
        per_part: float = BATCH_GROUP_TOKEN_BUDGET,
    ) -> None:
        self._report = report
        self._assumed = per_part
        self._opened = False
        self._sizes = list(sizes) if sizes is not None else [0] * groups
        self._finished = 0
        self._titles = ""
        self._part = 0
        self._size = 0
        self._per_part = 0.0

    def open_group(self, titles: str) -> None:
        self._finished += self._part
        self._size = self._sizes.pop(0) if self._sizes else 0
        self._titles = titles
        # Its own size gives the guess, as it did while the group waited (N1, F-530-5). Only the
        # very first group opens as one: its first model call reports one part, not a guess
        # (F-530-4).
        first, self._opened = not self._opened, True
        self._emit(1, 1 if first else self._guess(self._size))

    def part(self, part: int, parts: int) -> None:
        # One part teaches only once it carried more than assumed (F-530-3).
        if self._size and (parts > 1 or self._size > self._assumed):
            self._per_part = max(self._per_part, self._size / parts)
        self._emit(part, parts)

    def _later(self) -> int:
        return sum(self._guess(size) for size in self._sizes)

    def _guess(self, size: int) -> int:
        per_part = self._per_part or self._assumed
        return max(1, math.ceil(size / per_part)) if per_part else 1

    def _emit(self, part: int, parts: int) -> None:
        self._part = part
        done = self._finished + part - 1
        total = self._finished + max(part, parts) + self._later()
        self._report(done, total, self._titles)


def run_batches(
    question: str,
    manuscript: dict[str, Any],
    figures: dict[str, Any],
    history: list[dict[str, Any]] | None,
    progress_id: str | None,
    language: str = DEFAULT_ASSISTANT_LANGUAGE,
    owner_sub: str = "",
    world_id: str = "",
    world_revision: int = 0,
    chapter_ids: list[str] | None = None,
    mode: str = "chat",
    *,
    complete: Callable[..., dict[str, Any]],
    progress: AssistantProgressStore,
    identity: str,
    count_tokens: Callable[[str], int],
    should_stop: Callable[[], bool] | None = None,
    kept: KeptParts | None = None,
    sampling: EvalSampling | None = None,
) -> dict[str, Any]:
    """Run an explicitly approved broad request through token-budgeted groups.

    Runtime-owned collaborators are supplied as ports/callables, keeping the product
    batching policy independent from process lifecycle and inference infrastructure.
    """
    # One state for the whole extraction (T-416); chat groups fail as a whole, as before.
    run = ExtractionRun(kept=kept) if mode == "world_extraction" else None
    chapters = scoped_chapters(manuscript, chapter_ids)
    groups = _group_chapters_by_budget(
        chapters,
        identity,
        BATCH_GROUP_TOKEN_BUDGET,
        count_tokens,
    )
    untitled = UNTITLED_CHAPTER.get(language, UNTITLED_CHAPTER[DEFAULT_ASSISTANT_LANGUAGE])
    titles = {
        chapter["id"]: title
        if isinstance(title := chapter.get("title"), str) and title
        else untitled
        for chapter in chapters
    }
    trace: list[dict[str, Any]] = [
        {"step": "batch_start", "groups": len(groups), "chapters": len(chapters)}
    ]
    accumulated: list[dict[str, Any]] = []
    # The ambiguous creates of earlier groups: no candidate for a later one (F-344-10).
    earlier: list[dict[str, Any]] = []
    notes: list[str] = []
    citations: list[str] = []
    sources: list[dict[str, Any]] = []
    envelopes: list[dict[str, Any]] = []
    clarification_candidates: list[dict[str, Any]] = []

    def report(done: int, total: int, titles: str) -> None:
        if progress_id:
            progress.update(
                owner_sub,
                world_id,
                progress_id,
                done,
                "chapterGroupPartLabel" if total > 1 else "chapterGroupLabel",
                {"titles": titles, "part": done + 1, "parts": total},
                total,
            )

    bodies = {chapter["id"]: str(chapter.get("body") or "") for chapter in chapters}
    count = _PartCount(
        report,
        len(groups),
        [sum(count_tokens(bodies.get(cid, "")) for cid in group) for group in groups],
    )
    if progress_id:
        progress.start(owner_sub, world_id, progress_id, len(groups))
    try:
        for index, group in enumerate(groups, start=1):
            if should_stop is not None and should_stop():
                # A cancelled job starts no further group (T-330); the runner knows the error.
                # Asked after `start`: the job's world may be gone, and its entry with it (T-705).
                if progress_id:
                    progress.forget(owner_sub, world_id, progress_id)
                raise InferenceUnavailableError("cancelled")
            if run is not None and run.stopped:
                run.skip(manuscript, group)
                continue
            group_titles = ", ".join(titles[cid] for cid in group)
            count.open_group(group_titles)
            merged_figures = _merge_accumulated(figures, accumulated)

            # A chapter taken in parts (T-330) shows which part is running.
            extra: dict[str, Any] = {"on_part": count.part}
            if should_stop is not None:
                extra["should_stop"] = should_stop
            if run is not None:
                extra["run"] = run
            if sampling is not None:
                extra["sampling"] = sampling
            result = complete(
                question,
                manuscript,
                merged_figures,
                history,
                chapter_ids=group,
                language=language,
                owner_sub=owner_sub,
                world_id=world_id,
                world_revision=world_revision,
                mode=mode,
                **extra,
            )
            if run is not None and not result:
                # Not one part of this group was answered: it leaves nothing but what is missing.
                continue
            result = without_open_candidates(result, open_choice_ids(earlier))
            if result.get("clarification"):
                known_ids = {str(item.get("id")) for item in clarification_candidates}
                clarification_candidates.extend(
                    dict(item)
                    for item in result["clarification"].get("candidates") or []
                    if isinstance(item, dict) and str(item.get("id")) not in known_ids
                )
                if result.get("message"):
                    notes.append(f"{group_titles}: {result['message']}")
                trace.extend(
                    [
                        {
                            "step": "batch_group",
                            "index": index,
                            "chapterIds": group,
                            "proposalKinds": [],
                            "needsClarification": True,
                        },
                        *(result.get("agentTrace") or []),
                    ]
                )
                continue
            proposals = result.get("proposals") or []
            result_sources = [
                dict(item) for item in result.get("sources") or [] if isinstance(item, dict)
            ]
            source_ids = {str(item.get("id")) for item in sources}
            sources.extend(item for item in result_sources if str(item.get("id")) not in source_ids)
            citations.extend(
                str(item) for item in result.get("citations") or [] if str(item) not in citations
            )
            result_envelopes = result.get("proposalEnvelopes") or []
            if isinstance(result_envelopes, list) and len(result_envelopes) == len(proposals):
                envelopes.extend(dict(item) for item in result_envelopes if isinstance(item, dict))
            else:
                envelopes.extend(
                    {
                        "proposal": proposal,
                        "evidence": result_sources,
                        **({"claimStatus": "unresolved"} if mode == "world_extraction" else {}),
                    }
                    for proposal in proposals
                )
            accumulated.extend(proposals)
            earlier.append(result)
            if result.get("message"):
                notes.append(f"{group_titles}: {result['message']}")
            # The parts a chapter of this group was taken in, and what each carried (T-330).
            trace.extend(
                step
                for step in result.get("agentTrace") or []
                if isinstance(step, dict)
                and step.get("step") in {"extraction_part", "extraction_sent"}
            )
            trace.append(
                {
                    "step": "batch_group",
                    "index": index,
                    "chapterIds": group,
                    "proposalKinds": [item.get("kind") for item in proposals],
                    # The prompt parts of this group's model call (T-307), for the trace reader.
                    "budget": next(
                        (
                            step
                            for step in result.get("agentTrace") or []
                            if isinstance(step, dict) and step.get("step") == "budget"
                        ),
                        None,
                    ),
                }
            )
    finally:
        if progress_id:
            progress.finish(owner_sub, world_id, progress_id)
    if run is not None and not run.succeeded and run.first_error is not None:
        raise run.first_error
    missing = run.missing(manuscript, chapter_ids, language) if run is not None else []
    if missing:
        trace.extend([failures_trace(run.failures if run else []), missing_trace(missing)])
    group_order = ("elements", "updates", "relationships", "timeline", "presence")
    group_for_kind = {
        "create_element": "elements",
        "update_element": "updates",
        "create_relationship": "relationships",
        "set_relationship_at_moment": "relationships",
        "create_timeline_moment": "timeline",
        "mark_deceased": "timeline",
        "set_presence": "presence",
    }
    proposal_groups = [
        {
            "id": group,
            "proposalIndexes": [
                index
                for index, proposal in enumerate(accumulated)
                if group_for_kind.get(str(proposal.get("kind"))) == group
            ],
        }
        for group in group_order
    ]
    proposal_groups = [group for group in proposal_groups if group["proposalIndexes"]]
    summary = batch_summary_reply(len(chapters), len(groups), len(accumulated))
    if mode == "world_extraction" and not accumulated:
        summary = {
            "message": "In der gewählten Kapitelauswahl wurde kein neuer prüfbarer Weltzustand gefunden.",
            "messageKey": "extractionEmpty",
        }
    if missing:
        summary = partial_reply(len(accumulated), language)
    return {
        **summary,
        "citations": citations,
        "sources": sources,
        "proposals": accumulated,
        "proposalEnvelopes": envelopes,
        "proposalGroups": proposal_groups,
        **(
            {"clarification": {"candidates": clarification_candidates}}
            if clarification_candidates
            else {}
        ),
        "mode": mode,
        "extraction": {
            "chapterIds": [str(chapter.get("id")) for chapter in chapters],
            "chapterCount": len(chapters),
            "groupCount": len(groups),
            **({"complete": False, "missing": missing} if missing else {}),
        }
        if mode == "world_extraction"
        else None,
        "agentTrace": trace,
        "batchNotes": notes,
    }
