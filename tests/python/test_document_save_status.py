"""A failed derived mirror never misreports an already committed document."""

from __future__ import annotations

import errno
import tempfile
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import patch

import _isolation  # noqa: F401

from quiltor.application.document_wire_v1 import encode_document_v1
from quiltor.application.documents.types import DocumentWriter
from quiltor.bootstrap import (
    build_application_services,
    build_feature_availability,
    build_observability,
)
from quiltor.delivery.http.routes import Request
from quiltor.delivery.http.routes.documents import write_manuscript
from quiltor.infrastructure.persistence.sqlite.config import SQLitePaths


class DocumentSaveStatusTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.services = build_application_services(
            build_feature_availability(),
            build_observability(),
            SQLitePaths.from_data_directory(Path(self.temp.name)),
        )
        world = self.services.worlds.create("Schreibprojekt", "", "author")
        self.location = self.services.worlds.open(world["id"], "author").paths.documents

    def test_success_ack_separates_failed_mirror_and_retry_uses_committed_revision(self):
        document = {"chapters": [{"id": "c", "title": "Anfang", "body": "Neu.", "note": ""}]}
        responses = []
        handler = SimpleNamespace(
            headers={"If-Match": '"0"'},
            _read_json_body=lambda: encode_document_v1("manuscript", document, 0),
            send_json=lambda payload, headers: responses.append((payload, headers)),
        )
        request = Request(
            path="/api/manuscript",
            world=SimpleNamespace(document_location=self.location),
            session=SimpleNamespace(sub="author"),
        )
        with patch.object(
            self.services.documents._local_backups,
            "mirror_manuscript",
            side_effect=OSError(errno.ENOSPC, "mirror volume full"),
        ):
            write_manuscript(
                handler,
                request,
                SimpleNamespace(
                    documents=self.services.documents,
                    lock=threading.Lock(),
                    before_save=lambda *_: None,
                ),
            )

        payload, headers = responses[0]
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["revision"], 1)
        self.assertEqual(payload["warnings"], ["backup.mirror_failed"])
        self.assertEqual(headers["ETag"], '"1"')
        persisted = self.services.documents.load("manuscript", self.location.database)
        self.assertEqual(persisted.revision, 1)
        state: dict[str, Any] = persisted.state
        self.assertEqual(state["chapters"][0]["body"], "Neu.")
        saved = self.services.documents.save_with_status("manuscript", document, 1, self.location)
        self.assertEqual(saved.revision, 2)
        self.assertEqual(saved.warnings, ())

    def _save_with_damaged_copy(self, **options):
        """Save while the safety copy made before the write finds the world damaged."""
        document = {"chapters": [{"id": "c", "title": "Anfang", "body": "Neu.", "note": ""}]}
        with patch.object(
            self.services.documents._local_backups, "backup_if_due", return_value="damaged"
        ):
            return self.services.documents.save_with_status(
                "manuscript", document, 0, self.location, **options
            )

    def test_a_repeated_save_still_says_the_health_of_its_copy(self):
        writer = DocumentWriter("page", 1)
        self._save_with_damaged_copy(writer=writer)

        repeated = self._save_with_damaged_copy(writer=writer)

        self.assertEqual(repeated.outcome, "repeated")
        self.assertEqual(repeated.health, "damaged")

    def test_a_failed_mirror_still_says_the_health_of_the_copy(self):
        with patch.object(
            self.services.documents._local_backups,
            "mirror_manuscript",
            side_effect=OSError(errno.ENOSPC, "mirror volume full"),
        ):
            saved = self._save_with_damaged_copy()

        self.assertEqual(saved.warnings, ("backup.mirror_failed",))
        self.assertEqual(saved.health, "damaged")

    def test_unadopted_mirrors_still_say_the_health_of_the_copy(self):
        with patch.object(
            self.services.documents._local_backups,
            "adopt_mirrors",
            side_effect=OSError(errno.ENOSPC, "mirror volume full"),
        ):
            saved = self._save_with_damaged_copy()

        self.assertEqual(saved.warnings, ("backup.mirror_failed",))
        self.assertEqual(saved.health, "damaged")

    def test_failed_prewrite_safety_copy_keeps_current_document_and_revision(self):
        before = self.services.documents.load("manuscript", self.location.database)
        with (
            patch.object(
                self.services.documents._local_backups,
                "backup_if_due",
                side_effect=OSError(errno.ENOSPC, "backup volume full"),
            ),
            self.assertRaises(OSError),
        ):
            self.services.documents.save_with_status(
                "manuscript", {"chapters": []}, before.revision, self.location
            )
        self.assertEqual(self.services.documents.load("manuscript", self.location.database), before)


if __name__ == "__main__":
    unittest.main()
