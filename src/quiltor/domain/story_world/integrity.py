"""Pure structural integrity inspection for a story-world aggregate."""

from __future__ import annotations

import math
from collections.abc import Mapping, Sequence
from datetime import date
from itertools import pairwise
from typing import NamedTuple, TypedDict

from quiltor.domain.json_values import JsonObject, object_rows
from quiltor.domain.story_world.knowledge import moment_order


class _Issue(NamedTuple):
    text: str
    key: str
    params: dict[str, object]


class _Stop(NamedTuple):
    place_id: object
    moment_id: object
    order: int


def _moment_date_diff_days(from_date: object, to_date: object) -> int | None:
    if not from_date or not to_date:
        return None
    try:
        start, end = date.fromisoformat(str(from_date)), date.fromisoformat(str(to_date))
    except ValueError:
        return None
    return (end - start).days


def _figure_journey_stops(
    figure: Mapping[str, object],
    presence: Sequence[Mapping[str, object]],
    timeline: Sequence[Mapping[str, object]],
) -> list[_Stop]:
    died_id = figure.get("diedMomentId")
    death_index = moment_order(timeline, died_id) if died_id else math.inf
    stops: list[_Stop] = []
    for entry in presence:
        if entry.get("elementId") != figure.get("id"):
            continue
        index = moment_order(timeline, entry.get("momentId"))
        if index < -1 or index > death_index:
            continue
        stops.append(_Stop(entry.get("placeId"), entry.get("momentId"), index))
    stops.sort(key=lambda stop: stop.order)
    return [
        stop
        for index, stop in enumerate(stops)
        if index == 0 or stop.place_id != stops[index - 1].place_id
    ]


def _issue(text: str, key: str, **params: object) -> _Issue:
    return _Issue(text, key, params)


def _moment_name(moment: Mapping[str, object]) -> object:
    return moment.get("title") or moment.get("id")


def _after_death_issue_entries(
    figure: Mapping[str, object],
    presence: Sequence[Mapping[str, object]],
    timeline: Sequence[Mapping[str, object]],
) -> list[_Issue]:
    """One finding per stay that the timeline places after the figure's death."""

    died_id = figure.get("diedMomentId")
    death_index = moment_order(timeline, died_id) if died_id else -1
    if death_index < 0:
        return []
    late = sorted(
        index
        for entry in presence
        if entry.get("elementId") == figure.get("id")
        and (index := moment_order(timeline, entry.get("momentId"))) > death_index
    )
    name = figure.get("name") or figure.get("id")
    death = _moment_name(timeline[death_index])
    entries: list[_Issue] = []
    for index in late:
        moment = _moment_name(timeline[index])
        entries.append(
            _issue(
                f"{name} ist laut Anwesenheit am Zeitpunkt „{moment}“ noch an einem Ort, "
                f"stirbt aber schon am Zeitpunkt „{death}“",
                "issuePresenceAfterDeath",
                name=name,
                moment=moment,
                death=death,
            )
        )
    return entries


def _moment_date_order_issue_entries(timeline: Sequence[Mapping[str, object]]) -> list[_Issue]:
    """One finding per step back in time between two dated moments that follow each other.

    The date is the one of the figure board (`date`). The Timeline page shows `time`, which can
    say otherwise, so the sentence names the place.

    Undated moments and dates that cannot be read are stepped over. Only neighbours are
    compared, so a single wrong date is not reported again for every moment after it.
    """

    dated = [
        moment
        for moment in timeline
        if _moment_date_diff_days(moment.get("date"), moment.get("date")) is not None
    ]
    entries: list[_Issue] = []
    for previous, current in pairwise(dated):
        days = _moment_date_diff_days(previous.get("date"), current.get("date"))
        if days is None or days >= 0:
            continue
        earlier, moment = _moment_name(previous), _moment_name(current)
        entries.append(
            _issue(
                f"Zeitpunkt „{moment}“ steht in der Timeline nach „{earlier}“, trägt im "
                "Figurenboard aber ein früheres Datum",
                "issueMomentDateOrder",
                moment=moment,
                previous=earlier,
            )
        )
    return entries


def _date_of(moments_by_id: Mapping[object, JsonObject], moment_id: object) -> object:
    moment = moments_by_id.get(moment_id)
    return None if moment is None else moment.get("date")


def _presence_issue_entries(figures: Mapping[str, object]) -> list[_Issue]:
    nodes = object_rows(figures.get("nodes"))
    presence = object_rows(figures.get("presence"))
    timeline = object_rows(figures.get("timeline"))
    moments_by_id = {moment.get("id"): moment for moment in timeline}
    entries: list[_Issue] = []
    for figure in nodes:
        name = figure.get("name") or figure.get("id")
        stops = _figure_journey_stops(figure, presence, timeline)
        for previous, current in pairwise(stops):
            from_date = _date_of(moments_by_id, previous.moment_id)
            to_date = _date_of(moments_by_id, current.moment_id)
            days = _moment_date_diff_days(from_date, to_date)
            if days is None:
                continue
            if days < 0:
                entries.append(
                    _issue(
                        f"{name} wechselt laut Anwesenheit den Ort, aber das Zieldatum "
                        "liegt vor dem Ausgangsdatum",
                        "issuePresenceBackward",
                        name=name,
                    )
                )
            elif days == 0:
                entries.append(
                    _issue(
                        f"{name} wechselt laut Anwesenheit am selben Tag den Ort",
                        "issuePresenceSameDay",
                        name=name,
                    )
                )
        entries.extend(_after_death_issue_entries(figure, presence, timeline))
    return entries


def presence_consistency_issues(figures: Mapping[str, object]) -> list[str]:
    return [issue.text for issue in _presence_issue_entries(figures)]


class IssueItem(TypedDict):
    """An issue as a locale key with its parameters, for the interface to word."""

    key: str
    params: dict[str, object]


class WorldInspection(TypedDict):
    elements: int
    relationships: int
    timelineMoments: int
    relationshipStates: int
    presenceEntries: int


class WorldValidation(TypedDict):
    # The German texts, for the assistant and older readers; issueItems carries the same.
    issues: list[str]
    issueItems: list[IssueItem]
    inspected: WorldInspection


def validate_world(figures: Mapping[str, object]) -> WorldValidation:
    """Inspect references and duplicates without mutating or repairing the aggregate."""

    nodes = {node.get("id") for node in object_rows(figures.get("nodes"))}
    moments = {moment.get("id") for moment in object_rows(figures.get("timeline"))}
    edges = object_rows(figures.get("edges"))
    presence = object_rows(figures.get("presence"))
    entries: list[_Issue] = []
    seen: set[tuple[object, ...]] = set()
    for edge in edges:
        edge_id = edge.get("id")
        if edge.get("from") not in nodes or edge.get("to") not in nodes:
            entries.append(
                _issue(
                    f"Beziehung {edge_id} hat einen fehlenden Endpunkt",
                    "issueMissingEndpoint",
                    id=edge_id,
                )
            )
        endpoints = (edge.get("from"), edge.get("to"))
        key = endpoints if edge.get("directed") else tuple(sorted(endpoints, key=str))
        duplicate_key = (bool(edge.get("directed")), *key)
        if duplicate_key in seen:
            entries.append(
                _issue(
                    f"Beziehung {edge_id} ist strukturell doppelt",
                    "issueDuplicateRelationship",
                    id=edge_id,
                )
            )
        seen.add(duplicate_key)
        version_moments: set[object] = set()
        for version in object_rows(edge.get("versions")):
            moment_id = version.get("momentId")
            if moment_id not in moments:
                entries.append(
                    _issue(
                        f"Beziehung {edge_id} verweist auf einen fehlenden Zeitpunkt {moment_id}",
                        "issueMissingMoment",
                        id=edge_id,
                        momentId=moment_id,
                    )
                )
            if moment_id in version_moments:
                entries.append(
                    _issue(
                        f"Beziehung {edge_id} hat mehrere Stände am selben Zeitpunkt {moment_id}",
                        "issueDuplicateMomentState",
                        id=edge_id,
                        momentId=moment_id,
                    )
                )
            version_moments.add(moment_id)
    entries.extend(_presence_issue_entries(figures))
    entries.extend(_moment_date_order_issue_entries(object_rows(figures.get("timeline"))))
    return {
        "issues": [issue.text for issue in entries],
        "issueItems": [{"key": issue.key, "params": issue.params} for issue in entries],
        "inspected": {
            "elements": len(nodes),
            "relationships": len(edges),
            "timelineMoments": len(moments),
            "relationshipStates": sum(len(object_rows(edge.get("versions"))) for edge in edges),
            "presenceEntries": len(presence),
        },
    }


__all__ = [
    "IssueItem",
    "WorldInspection",
    "WorldValidation",
    "presence_consistency_issues",
    "validate_world",
]
