"""A comparison holds off saves and versions only while it reads, not while it renders (T-549)."""

from __future__ import annotations

import os
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.parse import quote

import _isolation  # noqa: F401

from quiltor.infrastructure.backup.snapshots import SnapshotStore
from tests.python.test_example_world_preview import _Server

WAIT = 30


class Held:
    """Holds every call of one method of the store until it is released."""

    def __init__(self, case: unittest.TestCase, name: str) -> None:
        self.entered = threading.Semaphore(0)
        self.release = threading.Event()
        #: A held call that went on by itself: whatever waited for it proves nothing then.
        self.expired = False
        real = getattr(SnapshotStore, name)

        def held(*args, **kwargs):
            self.entered.release()
            if not self.release.wait(WAIT):
                self.expired = True
            return real(*args, **kwargs)

        patcher = patch.object(SnapshotStore, name, held)
        patcher.start()
        case.addCleanup(patcher.stop)
        case.addCleanup(self.release.set)


class ComparisonBesideSaves(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        environment = patch.dict(
            os.environ, {"QUILTOR_HOST": "127.0.0.1", "QUILTOR_PUBLIC_URL": ""}
        )
        environment.start()
        self.addCleanup(environment.stop)
        root = Path(temporary.name).resolve()
        self.server = _Server(root)
        self.addCleanup(self.server.close)
        # Not about automatic versions: one beside these would be a second reader (T-233).
        self.server.application.periodic_versions = None
        self.threads: list[threading.Thread] = []
        self.addCleanup(self._join)
        status, answer, _ = self.server.json(
            "POST", "/api/worlds/create", {"title": "Nordhafen", "backupUrl": ""}
        )
        self.assertEqual(200, status, answer)
        self.world = answer["world"]["id"]
        self._save("Erste Fassung.", "Bleibt gleich.")
        self._keep_version("eins")
        self._save("Zweite Fassung.", "Bleibt gleich.")

    def _join(self) -> None:
        for thread in self.threads:
            thread.join(WAIT)

    def _save(self, first: str, second: str, title: str = "Anfang") -> None:
        status, envelope, _ = self.server.json("GET", f"/api/manuscript?world={self.world}")
        self.assertEqual(200, status, envelope)
        envelope["payload"] = {
            "chapters": [
                {"id": "a", "title": title, "body": first, "note": ""},
                {"id": "z", "title": "Zweites", "body": second, "note": ""},
            ]
        }
        status, answer, _ = self.server.json(
            "PUT",
            f"/api/manuscript?world={self.world}",
            envelope,
            {"If-Match": f'"{envelope["revision"]}"'},
        )
        self.assertEqual(200, status, answer)

    def _keep_version(self, message: str) -> dict:
        status, answer, _ = self.server.json(
            "POST", "/api/backup", {"worldId": self.world, "message": message}
        )
        self.assertEqual(200, status, answer)
        return answer

    def _compare(self, ref: str = "WORK") -> list:
        """Ask for a comparison on a thread of its own; the list receives status and answer."""
        box: list = []

        def ask() -> None:
            status, answer, _ = self.server.json(
                "GET", f"/api/history/diff?ref={ref}&world={self.world}"
            )
            box.extend((status, answer))

        thread = threading.Thread(target=ask, daemon=True)
        self.threads.append(thread)
        thread.start()
        return box

    def test_a_version_and_a_save_go_through_while_a_comparison_renders(self) -> None:
        held = Held(self, "_render")
        box = self._compare()
        self.assertTrue(held.entered.acquire(timeout=WAIT))

        self.assertTrue(self._keep_version("zwei")["created"])
        self._save("Dritte Fassung.", "Bleibt gleich.")
        self.assertEqual([], box, "the comparison is still held")
        self.assertFalse(held.expired, "the version or the save waited for the comparison")

        held.release.set()
        self._join()
        self.assertEqual(200, box[0], box)
        # The state it read: neither the version nor the save made meanwhile.
        self.assertIn("Zweite", box[1]["diff"])
        self.assertNotIn("Dritte", box[1]["diff"])

    def test_an_account_compares_once_at_a_time_and_saves_go_on(self) -> None:
        held = Held(self, "_render")
        boxes = [self._compare()]
        self.assertTrue(held.entered.acquire(timeout=WAIT))
        boxes.append(self._compare())
        self.assertFalse(held.entered.acquire(timeout=1), "a second comparison rendered")

        self.assertTrue(self._keep_version("zwei")["created"])
        self._save("Dritte Fassung.", "Bleibt gleich.")
        self.assertFalse(held.expired, "the version or the save waited for a comparison")

        held.release.set()
        self._join()
        self.assertEqual([200, 200], [box[0] for box in boxes])

    def test_a_comparison_that_waited_too_long_is_told_so(self) -> None:
        held = Held(self, "_render")
        first = self._compare()
        self.assertTrue(held.entered.acquire(timeout=WAIT))
        with patch.object(self.server.application.application.history._comparisons, "_wait", 0.1):
            status, answer, _ = self.server.json(
                "GET", f"/api/history/diff?ref=WORK&world={self.world}"
            )
        self.assertEqual(503, status, answer)
        self.assertEqual("history.comparison_busy", answer["error"]["code"])
        self.assertTrue(answer["error"]["retryable"])
        held.release.set()
        self._join()
        self.assertEqual(200, first[0], first)

    def test_a_version_reads_the_world_once(self) -> None:
        # The ordinary case. A world whose mirrors had a refused name is read a second time,
        # after they were written anew (N3-F2).
        real = SnapshotStore._collect
        for changed in (True, False):
            with self.subTest(changed=changed):
                if changed:
                    self._save(f"Fassung {changed}.", "Bleibt gleich.")
                calls = []

                def counted(*args, _calls=calls, **kwargs):
                    _calls.append(kwargs)
                    return real(*args, **kwargs)

                parsed = []
                parse = SnapshotStore._parse_index

                def parsing(*args, _parsed=parsed, _parse=parse):
                    _parsed.append(1)
                    return _parse(*args)

                with (
                    patch.object(SnapshotStore, "_collect", counted),
                    patch.object(SnapshotStore, "_parse_index", parsing),
                ):
                    answer = self._keep_version("zwei")
                self.assertEqual(1, len(parsed), "the index was parsed more than once")
                self.assertEqual(changed, answer["created"])
                self.assertEqual(1, len(calls))
                self.assertEqual(0, answer["status"]["changeCount"])

    def test_only_what_is_shown_and_differs_is_read(self) -> None:
        self._keep_version("zwei")
        _, history, _ = self.server.json("GET", f"/api/history?world={self.world}")
        newest = history["commits"][0]["hash"]
        copies = patch.object(
            SnapshotStore,
            "world_copy_staging",
            side_effect=AssertionError("the database was copied"),
        )
        with copies:
            box = self._compare()
            self._join()
        self.assertEqual(200, box[0], box)
        read: list[str] = []
        real = SnapshotStore._read_blob

        def counted(store, ctx, digest):
            read.append(digest)
            return real(store, ctx, digest)

        with copies, patch.object(SnapshotStore, "_read_blob", counted):
            box = self._compare(newest)
            self._join()
        self.assertEqual(200, box[0], box)
        # The one changed chapter, before and after: not the other one, not the database.
        self.assertEqual(2, len(read), read)

    def _ask(self, path: str) -> list:
        """A request on a thread of its own; the list receives status and answer."""
        box: list = []

        def ask() -> None:
            status, answer, _ = self.server.json("GET", f"/api/history/{path}&world={self.world}")
            box.extend((status, answer))

        thread = threading.Thread(target=ask, daemon=True)
        self.threads.append(thread)
        thread.start()
        return box

    def test_saves_go_through_while_a_chapter_is_read_from_versions(self) -> None:
        for number in range(2, 21):
            self._save(f"Fassung {number}.", "Bleibt gleich.")
            self._keep_version(f"v{number}")
        held = Held(self, "_chapter_record")
        cases = {
            "chapter-timeline?chapterId=a": lambda answer: len(answer["entries"]) == 20,
            "chapter-comparison?chapterId=a": lambda answer: answer["selected"]["exists"],
        }
        for turn, (path, expected) in enumerate(cases.items()):
            with self.subTest(path=path):
                held.release.clear()
                held.expired = False
                while held.entered.acquire(blocking=False):  # left from the turn before
                    pass
                box = self._ask(path)
                self.assertTrue(held.entered.acquire(timeout=WAIT))
                started = time.monotonic()
                self._save(f"Daneben {turn}.", "Bleibt gleich.")
                self.assertTrue(self._keep_version(f"daneben {turn}")["created"])
                self.assertLess(time.monotonic() - started, 10)
                self.assertEqual([], box, "the reading is still held")
                self.assertFalse(held.expired, "the version or the save waited for the reading")
                held.release.set()
                self._join()
                self.assertEqual(200, box[0], box)
                self.assertTrue(expected(box[1]), box[1])

    def test_chapter_history_shares_the_place_of_the_account(self) -> None:
        held = Held(self, "_chapter_record")
        rendering = Held(self, "_render")
        boxes = [self._compare()]
        self.assertTrue(rendering.entered.acquire(timeout=WAIT))
        boxes.append(self._ask("chapter-comparison?chapterId=a"))
        boxes.append(self._ask("chapter-timeline?chapterId=a"))
        self.assertFalse(held.entered.acquire(timeout=1), "a second request read versions")
        self._save("Dritte Fassung.", "Bleibt gleich.")
        self.assertFalse(held.expired or rendering.expired, "the save waited for a request")

        rendering.release.set()
        held.release.set()
        self._join()
        self.assertEqual([200, 200, 200], [box[0] for box in boxes])

    def test_a_world_purged_while_its_chapter_is_read_is_not_found(self) -> None:
        held = Held(self, "_read_blob")
        box = self._ask("chapter-comparison?chapterId=a")
        self.assertTrue(held.entered.acquire(timeout=WAIT))
        for command in ("delete", "purge"):
            status, answer, _ = self.server.json(
                "POST", f"/api/worlds/{command}", {"id": self.world}
            )
            self.assertEqual(200, status, answer)
        held.release.set()
        self._join()
        self.assertEqual(404, box[0], box)

    def test_all_files_line_by_line_go_through_the_two_steps(self) -> None:
        path = f"/api/history/diff?ref=WORK&all=1&mode=line&world={self.world}"
        status, answer, _ = self.server.json("GET", path)
        self.assertEqual(200, status, answer)
        self.assertEqual("line", answer["mode"])
        self.assertIn("Binary files a/world.sqlite3", answer["diff"])
        self.assertIn("@@", answer["diff"])

        self._keep_version("zwei")
        status, answer, _ = self.server.json("GET", path)
        self.assertEqual(200, status, answer)
        self.assertEqual("", answer["diff"])

    def test_chapter_text_of_a_version_is_read_beside_saves(self) -> None:
        # A title the file name cannot carry as it is.
        title = "Was: nun?"
        self._save("Fassung mit Titel.", "Bleibt gleich.", title)
        self._keep_version("zwei")
        _, history, _ = self.server.json("GET", f"/api/history?world={self.world}")
        kept = history["commits"][0]["hash"]
        self._save("Spätere Fassung.", "Bleibt gleich.", title)
        path = f"chapter-text?ref={kept}&chapter=1&title={quote(title)}"
        expected = {"ok": True, "isNew": False, "text": "Fassung mit Titel."}
        held = Held(self, "_read_blob")

        box = self._ask(path)
        self.assertTrue(held.entered.acquire(timeout=WAIT))
        self._save("Daneben.", "Bleibt gleich.", title)
        self.assertEqual([], box, "the reading is still held")
        self.assertFalse(held.expired, "the save waited for the reading")

        held.release.set()
        self._join()
        self.assertEqual([200, expected], box)

    def test_a_damaged_version_of_a_world_that_exists_is_no_404(self) -> None:
        _, history, _ = self.server.json("GET", f"/api/history?world={self.world}")
        first = history["commits"][0]["hash"]
        index = next(Path(self.server.application.data_directory).rglob("index.jsonl"))
        kept = {index.name, "labels.jsonl"}
        for path in index.parent.rglob("*"):
            if path.is_file() and path.name not in kept:
                path.unlink()

        for path in (
            f"diff?ref={first}",
            f"chapter-text?ref={first}&chapter=1&title=Anfang",
            "chapter-comparison?chapterId=a",
            "chapter-timeline?chapterId=a",
        ):
            with self.subTest(path=path):
                box = self._ask(path)
                self._join()
                self.assertNotIn(box[0], (200, 404), box)

    def test_a_world_deleted_for_good_meanwhile_is_not_found(self) -> None:
        _, history, _ = self.server.json("GET", f"/api/history?world={self.world}")
        first = history["commits"][0]["hash"]
        held = Held(self, "_read_blob")
        box = self._compare(first)
        self.assertTrue(held.entered.acquire(timeout=WAIT))

        for command in ("delete", "purge"):
            status, answer, _ = self.server.json(
                "POST", f"/api/worlds/{command}", {"id": self.world}
            )
            self.assertEqual(200, status, answer)

        held.release.set()
        self._join()
        self.assertEqual(404, box[0], box)


if __name__ == "__main__":
    unittest.main()
