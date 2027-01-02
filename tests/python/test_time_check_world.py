"""The action "Timeline prüfen" on the test world (T-290).

The gold part of the test world holds two time traps: a figure present after its death, and a
date that contradicts the order of the timeline. Each world goes the way the product takes: into
a fresh world database, out again in the order the server serves, then through the assistant with
the prompt the interface sends. The world itself settles the request, so no model is asked.

The worlds come from ``node tests/world/export.mjs``. A missing ``node`` fails the tests.
"""

from __future__ import annotations

import functools
import json
import re
import subprocess
import tempfile
import unittest
from pathlib import Path
from typing import Any, cast

import _isolation  # noqa: F401
from document_fakes import NullObserver, RecordingBackups

from quiltor.application.backups import BackupRepository
from quiltor.application.documents import DocumentLocation, DocumentUseCases
from quiltor.application.telemetry import UseCaseObserver
from quiltor.infrastructure.persistence.adapters.documents import SQLiteDocumentRepository
from quiltor.infrastructure.persistence.adapters.place_maps import SQLitePlaceMapRepository
from quiltor.infrastructure.persistence.sqlite import schema
from tests.python.test_assistant_replies import ReplyTestCase

REPO = Path(__file__).resolve().parents[2]
TIME_KEYS = {"issuePresenceAfterDeath", "issueMomentDateOrder"}


def exported(*arguments: str) -> dict[str, Any]:
    done = subprocess.run(
        ["node", str(REPO / "tests/world/export.mjs"), *arguments],
        cwd=REPO,
        capture_output=True,
        check=True,
        timeout=120,
    )
    return json.loads(done.stdout)


@functools.lru_cache(maxsize=2)
def time_check_world(lang: str) -> dict[str, Any]:
    return exported("--format", "gold", "--lang", lang)["worlds"]["time-check"]["figures"]


def as_served(figures: dict[str, Any]) -> dict[str, Any]:
    """The figures after one save into a fresh world database and one load."""
    with tempfile.TemporaryDirectory() as folder:
        root = Path(folder)
        location = DocumentLocation(
            database=root / "world.sqlite3",
            backups=root / "backups",
            manuscript_mirrors=root / "manuscript",
            story_world_mirrors=root / "story-world",
        )
        schema.initialize(location.database)
        documents = DocumentUseCases(
            SQLiteDocumentRepository(),
            cast(BackupRepository, RecordingBackups()),
            cast(UseCaseObserver, NullObserver()),
            SQLitePlaceMapRepository(),
        )
        revision = documents.load("figures", location.database).revision
        documents.save_with_status("figures", figures, revision, location)
        return documents.load("figures", location.database).state


def prompt(lang: str) -> str:
    """What the button "Timeline prüfen" sends, read from the interface texts."""
    source = (REPO / f"locales/{lang}/assistant.ts").read_text(encoding="utf-8")
    found = re.search(r'checkTimelinePrompt: "([^"]+)"', source)
    assert found is not None
    return found[1]


class TimelineCheckTests(ReplyTestCase):
    def check(self, figures: dict[str, Any], lang: str = "de") -> dict[str, Any]:
        result = self.ask(prompt(lang), as_served(figures), language=lang)
        self.assertEqual(self.inference.calls, [], "the check asked a model")
        return result

    def found(self, key: str, lang: str) -> list[dict[str, Any]]:
        items = self.check(time_check_world(lang), lang)["messageItems"]
        return [item["params"] for item in items if item["key"] == key]

    def test_a_figure_present_after_its_death_is_reported(self):
        self.assertEqual(
            self.found("issuePresenceAfterDeath", "de"),
            [{"name": "Wilm Asch", "moment": "Wilm Asch am Tor", "death": "Wilm Aschs Tod"}],
        )
        self.assertEqual(
            self.found("issuePresenceAfterDeath", "en"),
            [
                {
                    "name": "Wilm Asch",
                    "moment": "Wilm Asch at the gate",
                    "death": "Wilm Asch's death",
                }
            ],
        )

    def test_a_date_against_the_order_of_the_timeline_is_reported(self):
        self.assertEqual(
            self.found("issueMomentDateOrder", "de"),
            [
                {
                    "moment": "Früher datiert, später eingeordnet",
                    "previous": "Später datiert, früher eingeordnet",
                }
            ],
        )
        self.assertEqual(
            self.found("issueMomentDateOrder", "en"),
            [{"moment": "Dated earlier, placed later", "previous": "Dated later, placed earlier"}],
        )

    def test_the_server_says_what_the_german_interface_says(self):
        locale = (REPO / "locales/de/assistant.ts").read_text(encoding="utf-8")
        result = self.check(time_check_world("de"))
        self.assertEqual({item["key"] for item in result["messageItems"]}, TIME_KEYS)
        for item in result["messageItems"]:
            with self.subTest(key=item["key"]):
                found = re.search(rf'{item["key"]}:\s*"([^"]+)"', locale)
                assert found is not None
                self.assertIn(found[1].format(**item["params"]), result["message"])

    def test_the_base_world_has_no_finding(self):
        for lang in ("de", "en"):
            with self.subTest(lang=lang):
                result = self.check(exported("--lang", lang)["figures"], lang)
                self.assertEqual(result["messageKey"], "auditNoIssues")

    def test_the_edge_and_the_large_part_have_no_time_finding(self):
        figures = exported("--include", "base,edge,large")["figures"]
        items = self.check(figures).get("messageItems", [])
        self.assertEqual([item for item in items if item["key"] in TIME_KEYS], [])


if __name__ == "__main__":
    unittest.main()
