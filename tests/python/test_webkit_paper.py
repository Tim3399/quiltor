"""T-619: the paper both WebKit renderers, on Linux and on macOS, tell their print."""

from __future__ import annotations

import math
import struct
import unittest

import _isolation  # noqa: F401

from quiltor.infrastructure.pdf.book_document import webkit_paper_points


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
                self.assertEqual(webkit_paper_points(paper), points)

    def test_a_sheet_of_every_size_fits_the_page_webkit_makes_of_the_paper(self):
        # The limits of the contract, in steps that hit every fraction of a point.
        def single(value: float) -> float:
            return struct.unpack("f", struct.pack("f", value))[0]

        sides = [80 + step * 3.7 for step in range(114)] + [180.0, 255.0]
        for width_mm in sides:
            for height_mm in sides:
                width, height = webkit_paper_points((width_mm, height_mm))
                # As WebKit does it: in 32 bits, the proportion first.
                width_px = math.floor(round(width_mm * 96 / 25.4, 6))
                page = math.floor(single(width_px * single(height / width)))
                sheet = round(height_mm * 96 / 25.4, 6)
                self.assertGreaterEqual(page, sheet, (width_mm, height_mm))
                self.assertLess(abs(width - width_mm * 72 / 25.4), 1)
                # 1.7 mm, more or less: a narrow and very tall paper is the farthest off.
                self.assertLess(abs(height * 25.4 / 72 - height_mm), 1.7, (width_mm, height_mm))


if __name__ == "__main__":
    unittest.main()
