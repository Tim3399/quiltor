"""Old assistant jobs go away while the server runs, not only at its start (T-553)."""

from __future__ import annotations

import time
import unittest
from unittest.mock import MagicMock

import _isolation  # noqa: F401

from quiltor.modules.assistant.jobs import PRUNE_EVERY_SECONDS, AssistantJobRunner


class PruningTests(unittest.TestCase):
    def test_the_worker_prunes_once_a_day_and_survives_a_refused_prune(self) -> None:
        store = MagicMock()
        store.prune.side_effect = OSError("the disk is full")
        runner = MagicMock(store=store, _next_prune=time.monotonic() + PRUNE_EVERY_SECONDS)

        AssistantJobRunner._prune_when_due(runner)
        store.prune.assert_not_called()

        runner._next_prune = time.monotonic() - 1
        AssistantJobRunner._prune_when_due(runner)
        AssistantJobRunner._prune_when_due(runner)

        store.prune.assert_called_once_with()

    def test_the_worker_loop_prunes(self) -> None:
        runner = MagicMock()
        runner._stop.is_set.side_effect = [False, True]
        runner._claim.return_value = None

        AssistantJobRunner._run(runner)

        runner._prune_when_due.assert_called_once_with()
