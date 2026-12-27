"""T-619: how work reaches the GTK thread and its answer or its error comes back.

`idle_add` is handed in, so no GTK is needed; the print itself runs in the window smoke.
"""

from __future__ import annotations

import threading
import unittest

import _isolation  # noqa: F401

from quiltor.infrastructure.pdf import webkitgtk


class GtkThreadTests(unittest.TestCase):
    def setUp(self) -> None:
        self.returned: list[object] = []

    def idle_add(self, work) -> None:
        """What GLib does: call it on the thread of the main loop, again while it says true."""
        loop = threading.Thread(target=lambda: self.returned.append(work()), name="gtk-loop")
        loop.start()
        self.addCleanup(loop.join, 10)

    def test_the_work_runs_on_the_main_loop_once_and_its_value_comes_back(self) -> None:
        value = webkitgtk._on_gtk_thread(
            self.idle_add, lambda: threading.current_thread().name, timeout=10
        )
        self.assertEqual(value, "gtk-loop")
        for thread in threading.enumerate():
            if thread.name == "gtk-loop":
                thread.join(10)
        self.assertEqual(self.returned, [None], "GLib would call it again")

    def test_an_error_of_the_work_is_raised_to_the_caller(self) -> None:
        problem = ValueError("no such paper")

        def work() -> None:
            raise problem

        with self.assertRaisesRegex(RuntimeError, "WebKitGTK failed: no such paper") as caught:
            webkitgtk._on_gtk_thread(self.idle_add, work, timeout=10)
        self.assertIs(caught.exception.__cause__, problem)

    def test_a_main_loop_that_never_calls_ends_in_a_timeout(self) -> None:
        with self.assertRaisesRegex(RuntimeError, "did not respond within 0s"):
            webkitgtk._on_gtk_thread(lambda _work: None, lambda: None, timeout=0)


if __name__ == "__main__":
    unittest.main()
