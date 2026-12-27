"""Old assistant jobs go away while the server runs, not only at its start (T-705)."""

from __future__ import annotations

import sqlite3
import time
import unittest
from unittest.mock import MagicMock, call

import _isolation  # noqa: F401

from quiltor.modules.assistant.jobs import AssistantJobRunner


class PruningTests(unittest.TestCase):
    def test_the_worker_prunes_once_a_day_and_survives_a_refused_prune(self) -> None:
        """The jobs and the progress file (F-705s4-2): neither keeps the other from its turn."""
        store, progress, logger = MagicMock(), MagicMock(), MagicMock()
        store.prune.side_effect = OSError("the disk is full")
        progress.prune.side_effect = sqlite3.OperationalError("database is locked")
        runner = AssistantJobRunner(
            MagicMock(),
            store_factory=lambda: store,
            interaction_logger=MagicMock(),
            world_access=MagicMock(),
            structured_logger=logger,
            metrics=MagicMock(),
            progress=progress,
        )

        runner._prune_when_due()
        store.prune.assert_not_called()
        progress.prune.assert_not_called()

        runner._next_prune = time.monotonic() - 1
        runner._prune_when_due()
        runner._prune_when_due()

        store.prune.assert_called_once_with()
        progress.prune.assert_called_once_with()
        self.assertEqual(
            logger.event.call_args_list,
            [
                call("error", "assistant.prune_failed", operation=file, error_type=error)
                for file, error in (("jobs", "OSError"), ("progress", "OperationalError"))
            ],
        )

    def test_the_worker_loop_prunes(self) -> None:
        runner = MagicMock()
        runner._stop.is_set.side_effect = [False, True]
        runner._claim.return_value = None

        AssistantJobRunner._run(runner)

        runner._prune_when_due.assert_called_once_with()
