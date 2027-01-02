"""SQLite mapping for the StoryWorld aggregate."""

from __future__ import annotations

import json
import sqlite3
from contextlib import nullcontext
from pathlib import Path
from typing import Any, Literal

from quiltor.domain.story_world.entity_resolution import normalize_entity_name
from quiltor.domain.story_world.profile import LEGACY_PROFILE_FIELDS, normalize_profile
from quiltor.infrastructure.persistence.sqlite import temporal, time_system
from quiltor.infrastructure.persistence.sqlite.codec import decode_extra, encode_extra
from quiltor.infrastructure.persistence.sqlite.connection import connection, delete_missing_rows


def load(db_path: Path | None = None, conn: sqlite3.Connection | None = None) -> dict[str, Any]:
    with nullcontext(conn) if conn is not None else connection(db_path) as database:
        settings = database.execute("SELECT * FROM figure_settings WHERE id=1").fetchone()
        result = decode_extra(settings["extra_json"]) if settings else {}
        collections = _taken_collections(result)
        if settings:
            result["canvasSize"] = {
                "w": settings["canvas_width"],
                "h": settings["canvas_height"],
            }
        timeline = _load_timeline(database)
        nodes = _load_figures(database)
        edges = _load_connections(database)
        presence = _load_presence(database)
        result.update(nodes=nodes, edges=edges)
        result["timeSystem"] = time_system.load(database)
        if timeline or "timeline" in collections:
            result["timeline"] = timeline
        if presence or "presence" in collections:
            result["presence"] = presence
        return result


def _taken_collections(extra: dict[str, Any]) -> set[Any]:
    """The names of the lists that were stored empty, taken out of ``extra``."""
    names = extra.pop(temporal.COLLECTIONS_KEY, [])
    return set(names) if isinstance(names, list) else set()


def _load_timeline(database: sqlite3.Connection) -> list[dict[str, Any]]:
    timeline = []
    for row in database.execute("SELECT * FROM timeline_moments ORDER BY time,position"):
        moment, fields = temporal.decode(row["extra_json"])
        moment["id"] = row["id"]
        if fields is None or "title" in fields:
            moment["title"] = row["title"]
        if fields is None or "date" in fields:
            moment["date"] = row["legacy_date"]
        if fields is None or "note" in fields:
            moment["note"] = row["note"]
        moment["time"] = row["time"]
        moment["position"] = row["position"]
        timeline.append(moment)
    return timeline


def _load_figures(database: sqlite3.Connection) -> list[dict[str, Any]]:
    nodes = []
    for row in database.execute("SELECT * FROM figures ORDER BY position"):
        node = decode_extra(row["extra_json"])
        persisted_kind = node.get("type", row["kind"])
        node.update(
            id=row["id"],
            x=row["x"],
            y=row["y"],
            type=persisted_kind,
            label=row["label"],
            name=row["name"],
            sub=row["subtitle"],
            accent=row["accent"],
            dash=bool(row["dashed"]),
            pinned=bool(row["pinned"]),
        )
        if row["death_moment_id"] is not None:
            node["diedMomentId"] = row["death_moment_id"]
        profile = _load_profile(database, row["id"])
        if profile is not None:
            node["profile"] = profile
        aliases = _load_aliases(database, row["id"])
        if aliases:
            node["aliases"] = aliases
        nodes.append(node)
    return nodes


def _load_profile(database: sqlite3.Connection, figure_id: str) -> dict[str, Any] | None:
    row = database.execute("SELECT * FROM profiles WHERE figure_id=?", (figure_id,)).fetchone()
    if not row:
        return None
    profile = decode_extra(row["extra_json"])
    profile["notes"] = row["notes"]
    profile["fields"] = [
        {
            **decode_extra(field["extra_json"]),
            "id": field["field_id"],
            "key": field["label"],
            "value": field["value"],
        }
        for field in database.execute(
            """
            SELECT * FROM profile_fields
            WHERE figure_id=? ORDER BY position
            """,
            (figure_id,),
        )
    ]
    return profile


def _load_aliases(database: sqlite3.Connection, figure_id: str) -> list[dict[str, Any]]:
    aliases = []
    for row in database.execute(
        "SELECT * FROM entity_aliases WHERE element_id=? ORDER BY rowid", (figure_id,)
    ):
        alias = decode_extra(row["extra_json"])
        alias.update(alias=row["alias"], source=row["source"])
        aliases.append(alias)
    return aliases


def _load_connections(database: sqlite3.Connection) -> list[dict[str, Any]]:
    edges = []
    for row in database.execute("SELECT * FROM connections ORDER BY rowid"):
        edge = decode_extra(row["extra_json"])
        collections = _taken_collections(edge)
        edge.update(
            id=row["id"],
            **{"from": row["source_id"]},
            to=row["target_id"],
            label=row["label"],
            style=row["style"],
            directed=bool(row["directed"]),
        )
        versions = _load_versions(database, row["id"])
        if versions or "versions" in collections:
            edge["versions"] = versions
        edges.append(edge)
    return edges


def _load_versions(database: sqlite3.Connection, relationship_id: str) -> list[dict[str, Any]]:
    versions = []
    for row in database.execute(
        """
        SELECT relationship_states.*
        FROM relationship_states
        JOIN timeline_moments
          ON timeline_moments.id=relationship_states.moment_id
        WHERE relationship_states.relationship_id=?
        ORDER BY timeline_moments.time,timeline_moments.position
        """,
        (relationship_id,),
    ):
        version, fields = temporal.decode(row["extra_json"])
        version["momentId"] = row["moment_id"]
        values = {
            "from": row["source_id"],
            "to": row["target_id"],
            "active": bool(row["active"]),
            "label": row["label"],
            "directed": bool(row["directed"]),
            "style": row["style"],
        }
        for field, value in values.items():
            if fields is None or field in fields:
                version[field] = value
        versions.append(version)
    return versions


def _load_presence(database: sqlite3.Connection) -> list[dict[str, Any]]:
    presence = []
    for row in database.execute("SELECT * FROM presence_states ORDER BY rowid"):
        entry, fields = temporal.decode(row["extra_json"])
        entry.update(
            id=row["id"],
            elementId=row["element_id"],
            placeId=row["place_id"],
        )
        if row["moment_id"] is not None or (fields is not None and "momentId" in fields):
            entry["momentId"] = row["moment_id"]
        presence.append(entry)
    return presence


_KINDS = frozenset({"person", "tier", "ort", "organisation", "objekt", "konzept"})

_ROW_ORDER_STATEMENTS: dict[str, tuple[str, str, str]] = {
    "connections": (
        "SELECT id FROM connections ORDER BY rowid",
        "SELECT COALESCE(MAX(rowid), 0) FROM connections",
        "UPDATE connections SET rowid=? WHERE id=?",
    ),
    "presence_states": (
        "SELECT id FROM presence_states ORDER BY rowid",
        "SELECT COALESCE(MAX(rowid), 0) FROM presence_states",
        "UPDATE presence_states SET rowid=? WHERE id=?",
    ),
}


def _sync_row_order(
    database: sqlite3.Connection,
    table: Literal["connections", "presence_states"],
    ordered_ids: list[str],
) -> None:
    select_ids, select_maximum, update_rowid = _ROW_ORDER_STATEMENTS[table]
    current_ids = [row[0] for row in database.execute(select_ids)]
    if current_ids == ordered_ids or not ordered_ids:
        return
    maximum = database.execute(select_maximum).fetchone()[0]
    database.executemany(
        update_rowid,
        [(maximum + position + 1, entry_id) for position, entry_id in enumerate(ordered_ids)],
    )


def _stored_kinds(database: sqlite3.Connection) -> set[str]:
    """The kinds the figures table of this database accepts."""
    raw_schema = database.execute(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='figures'"
    ).fetchone()[0]
    return {kind for kind in _KINDS if f"'{kind}'" in raw_schema}


def _upsert_figures(
    database: sqlite3.Connection, nodes: list[dict[str, Any]], moment_ids: set[str]
) -> None:
    stored_kinds = _stored_kinds(database)
    for position, node in enumerate(nodes):
        kind = node.get("type", "person")
        if kind not in _KINDS:
            kind = "person"
        database_kind = kind if kind in stored_kinds else "person"
        extra_node = dict(node)
        if database_kind != kind:
            extra_node["type"] = kind
        database.execute(
            """
            INSERT INTO figures(
              id, position, x, y, kind, label, name, subtitle,
              accent, dashed, pinned, death_moment_id, extra_json
            ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(id) DO UPDATE SET
              position=excluded.position,
              x=excluded.x,
              y=excluded.y,
              kind=excluded.kind,
              label=excluded.label,
              name=excluded.name,
              subtitle=excluded.subtitle,
              accent=excluded.accent,
              dashed=excluded.dashed,
              pinned=excluded.pinned,
              death_moment_id=excluded.death_moment_id,
              extra_json=excluded.extra_json
            """,
            (
                node["id"],
                position,
                float(node.get("x", 0)),
                float(node.get("y", 0)),
                database_kind,
                node.get("label", ""),
                node.get("name", "Ohne Namen"),
                node.get("sub", ""),
                node.get("accent", "ink"),
                int(bool(node.get("dash"))),
                int(bool(node.get("pinned"))),
                node.get("diedMomentId") if node.get("diedMomentId") in moment_ids else None,
                encode_extra(
                    extra_node,
                    {
                        "id",
                        "x",
                        "y",
                        "label",
                        "name",
                        "sub",
                        "accent",
                        "dash",
                        "pinned",
                        "diedMomentId",
                        "profile",
                        "aliases",
                    },
                ),
            ),
        )


def _sync_aliases(database: sqlite3.Connection, nodes: list[dict[str, Any]]) -> None:
    for node in nodes:
        if "aliases" not in node:
            continue
        retained: set[str] = set()
        for alias in node.get("aliases") or []:
            if not isinstance(alias, dict):
                continue
            value = alias.get("alias", "")
            normalized = normalize_entity_name(value)
            if not normalized:
                continue
            retained.add(normalized)
            database.execute(
                """
                INSERT INTO entity_aliases(
                  element_id,alias,normalized_alias,source,extra_json
                ) VALUES(?,?,?,?,?)
                ON CONFLICT(element_id,normalized_alias) DO UPDATE SET
                  alias=excluded.alias,
                  source=excluded.source,
                  extra_json=excluded.extra_json
                """,
                (
                    node["id"],
                    value,
                    normalized,
                    alias.get("source", "manual"),
                    encode_extra(alias, {"alias", "source"}),
                ),
            )
        existing = {
            row[0]
            for row in database.execute(
                """
                SELECT normalized_alias FROM entity_aliases
                WHERE element_id=?
                """,
                (node["id"],),
            )
        }
        database.executemany(
            "DELETE FROM entity_aliases WHERE element_id=? AND normalized_alias=?",
            [(node["id"], normalized) for normalized in existing - retained],
        )


def _sync_profiles(database: sqlite3.Connection, nodes: list[dict[str, Any]]) -> None:
    for node in nodes:
        # infrastructure is not strict: the profile is read untyped below.
        profile: dict[str, Any] = normalize_profile(node.get("profile"), node["id"])
        database.execute(
            """
            INSERT INTO profiles(
              figure_id, age, role, appearance, origin, voice, notes, extra_json
            ) VALUES(?,?,?,?,?,?,?,?)
            ON CONFLICT(figure_id) DO UPDATE SET
              notes=excluded.notes,
              extra_json=excluded.extra_json
            """,
            (
                node["id"],
                "",
                "",
                "",
                "",
                "",
                profile.get("notes", ""),
                encode_extra(
                    profile,
                    {
                        *(key for key, _ in LEGACY_PROFILE_FIELDS),
                        "notes",
                        "extra",
                        "fields",
                    },
                ),
            ),
        )
        _sync_profile_fields(database, node["id"], profile.get("fields") or [])


def _sync_profile_fields(
    database: sqlite3.Connection, figure_id: str, fields: list[dict[str, Any]]
) -> None:
    maximum_position = database.execute(
        "SELECT COALESCE(MAX(position), -1) FROM profile_fields WHERE figure_id=?",
        (figure_id,),
    ).fetchone()[0]
    if maximum_position >= 0:
        database.execute(
            "UPDATE profile_fields SET position=position+? WHERE figure_id=?",
            (maximum_position + len(fields) + 2, figure_id),
        )
    retained_field_ids: set[str] = set()
    for index, field in enumerate(fields):
        field_id = field.get("id", "")
        retained_field_ids.add(field_id)
        database.execute(
            """
            INSERT INTO profile_fields(
              figure_id, field_id, position, label, value, extra_json
            ) VALUES(?,?,?,?,?,?)
            ON CONFLICT(figure_id, field_id) DO UPDATE SET
              position=excluded.position,
              label=excluded.label,
              value=excluded.value,
              extra_json=excluded.extra_json
            """,
            (
                figure_id,
                field_id,
                index,
                field.get("key", ""),
                field.get("value", ""),
                encode_extra(field, {"id", "key", "value"}),
            ),
        )
    existing_field_ids = {
        row[0]
        for row in database.execute(
            "SELECT field_id FROM profile_fields WHERE figure_id=?", (figure_id,)
        )
    }
    database.executemany(
        "DELETE FROM profile_fields WHERE figure_id=? AND field_id=?",
        [(figure_id, field_id) for field_id in existing_field_ids - retained_field_ids],
    )


def _upsert_connections(database: sqlite3.Connection, edges: list[dict[str, Any]]) -> None:
    for edge in edges:
        edge_extra = {
            key: value
            for key, value in edge.items()
            if key
            not in {
                "id",
                "from",
                "to",
                "label",
                "style",
                "directed",
                "versions",
            }
        }
        if "versions" in edge:
            edge_extra[temporal.COLLECTIONS_KEY] = ["versions"]
        database.execute(
            """
            INSERT INTO connections(
              id, source_id, target_id, label, style, directed, extra_json
            ) VALUES(?,?,?,?,?,?,?)
            ON CONFLICT(id) DO UPDATE SET
              source_id=excluded.source_id,
              target_id=excluded.target_id,
              label=excluded.label,
              style=excluded.style,
              directed=excluded.directed,
              extra_json=excluded.extra_json
            """,
            (
                edge["id"],
                edge["from"],
                edge["to"],
                edge.get("label", ""),
                edge.get("style", "solid"),
                int(bool(edge.get("directed"))),
                json.dumps(edge_extra, ensure_ascii=False),
            ),
        )


def _sync_settings(state: dict[str, Any], database: sqlite3.Connection) -> None:
    canvas = state.get("canvasSize") or {"w": 2400, "h": 1600}
    extra_settings = {
        key: value
        for key, value in state.items()
        if key
        not in {
            "nodes",
            "edges",
            "canvasSize",
            "timeline",
            "presence",
            "timeSystem",
        }
    }
    collections = [key for key in ("timeline", "presence") if key in state]
    if collections:
        extra_settings[temporal.COLLECTIONS_KEY] = collections
    settings_extra = json.dumps(extra_settings, ensure_ascii=False)
    database.execute(
        """
        INSERT INTO figure_settings(id, canvas_width, canvas_height, extra_json)
        VALUES(1,?,?,?)
        ON CONFLICT(id) DO UPDATE SET
          canvas_width=excluded.canvas_width,
          canvas_height=excluded.canvas_height,
          extra_json=excluded.extra_json
        """,
        (
            int(canvas.get("w", 2400)),
            int(canvas.get("h", 1600)),
            settings_extra,
        ),
    )


def _sync(state: dict[str, Any], database: sqlite3.Connection) -> None:
    timeline = [moment for moment in state.get("timeline") or [] if isinstance(moment, dict)]
    moment_ids = temporal.upsert_timeline_moments(database, timeline)
    if "timeSystem" in state:
        time_system.sync(database, state["timeSystem"])
    else:
        time_system.ensure_primary(database)
    nodes = state.get("nodes", [])
    _upsert_figures(database, nodes, moment_ids)
    _sync_aliases(database, nodes)
    _sync_profiles(database, nodes)

    ids = {node["id"] for node in nodes}
    edges = [
        edge for edge in state.get("edges", []) if edge.get("from") in ids and edge.get("to") in ids
    ]
    _upsert_connections(database, edges)
    relationship_states = temporal.upsert_relationship_states(database, edges, moment_ids)
    temporal.delete_missing_relationship_states(database, relationship_states)
    # Direct/legacy calls historically accepted any figure as a place.
    place_ids = ids
    presence_ids = temporal.upsert_presence_states(
        database,
        state.get("presence") or [],
        ids,
        place_ids,
        moment_ids,
    )

    # What refers to a row goes before the row itself.
    delete_missing_rows(database, "presence_states", set(presence_ids))
    _sync_row_order(database, "presence_states", presence_ids)
    connection_ids = [edge["id"] for edge in edges]
    delete_missing_rows(database, "connections", set(connection_ids))
    _sync_row_order(database, "connections", connection_ids)
    delete_missing_rows(database, "figures", ids)
    delete_missing_rows(database, "timeline_moments", moment_ids)
    _sync_settings(state, database)


def save(
    state: dict[str, Any],
    conn: sqlite3.Connection | None = None,
    db_path: Path | None = None,
) -> None:
    if conn is not None:
        _sync(state, conn)
        return
    with connection(db_path) as managed:
        _sync(state, managed)


__all__ = ["load", "save"]
