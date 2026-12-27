"""T-619: how work reaches the GTK thread and its answer or its error comes back, and the paper
the print is told.

`idle_add` is handed in, so no GTK is needed; the print itself runs in the window smoke.
"""

from __future__ import annotations

import math
import struct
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


class PaperTests(unittest.TestCase):
    def test_the_papers_of_the_book_formats(self):
        for paper, points in (
            ((152.4, 228.6), (432, 648)),  # whole points and pixels: nothing is added
            ((139.7, 215.9), (396, 612)),
            ((148.0, 210.0), (419, 596)),
            ((210.0, 297.0), (595, 843)),
            # 723 points are exactly enough, and in 32 bits a trace too little: printed 6 pages for 3.
            ((180.0, 255.0), (510, 724)),
            ((207.5, 226.4), (588, 643)),
        ):
            with self.subTest(paper=paper):
                self.assertEqual(webkitgtk._paper_points(paper), points)

    def test_a_sheet_of_every_size_fits_the_page_webkit_makes_of_the_paper(self):
        # The limits of the contract, in steps that hit every fraction of a point.
        def single(value: float) -> float:
            return struct.unpack("f", struct.pack("f", value))[0]

        sides = [80 + step * 3.7 for step in range(114)] + [180.0, 255.0]
        for width_mm in sides:
            for height_mm in sides:
                width, height = webkitgtk._paper_points((width_mm, height_mm))
                # As WebKit does it: in 32 bits, the proportion first.
                width_px = math.floor(round(width_mm * 96 / 25.4, 6))
                page = math.floor(single(width_px * single(height / width)))
                sheet = round(height_mm * 96 / 25.4, 6)
                self.assertGreaterEqual(page, sheet, (width_mm, height_mm))
                self.assertLess(abs(width - width_mm * 72 / 25.4), 1)


if __name__ == "__main__":
    unittest.main()
