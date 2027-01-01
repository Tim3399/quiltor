"""DOM contract shared by every book PDF renderer."""

from __future__ import annotations

import math
from ctypes import c_float

MIN_PAPER_MM = 50.0
MAX_PAPER_MM = 1000.0

# Both snippets are expressions, without a semicolon: WKWebView evaluates one, and `read_page`
# puts it in brackets.
RENDER_STATE_JS = """
(function () {
  var root = document.querySelector('.print-document');
  if (!root) return { state: 'waiting' };
  if (root.getAttribute('data-book-error') === 'true') {
    return { state: 'error' };
  }
  if (root.getAttribute('data-book-ready') === 'true' &&
      root.querySelector('.pagedjs_page')) {
    return { state: 'ready' };
  }
  return { state: 'waiting' };
})()
"""

PAPER_GEOMETRY_JS = """
(function () {
  var root = document.querySelector('.print-document[data-book-ready="true"]');
  if (!root) return null;
  return {
    widthMm: Number(root.getAttribute('data-book-width-mm')),
    heightMm: Number(root.getAttribute('data-book-height-mm'))
  };
})()
"""


def render_state(value) -> str:
    """Normalize the JavaScript result returned by the different web views."""
    if hasattr(value, "get"):
        state = value.get("state")
        if state in {"waiting", "ready", "error"}:
            return state
    return "waiting"


def validate_paper_mm(value) -> tuple[float, float]:
    """Return trustworthy DOM paper dimensions or fail before native printing."""
    if not hasattr(value, "get"):
        raise RuntimeError("The book view did not provide paper dimensions.")
    width, height = value.get("widthMm"), value.get("heightMm")
    if isinstance(width, bool) or isinstance(height, bool):
        raise RuntimeError("The book view provided invalid paper dimensions.")
    try:
        width, height = float(width), float(height)
    except (TypeError, ValueError, OverflowError):
        raise RuntimeError("The book view provided invalid paper dimensions.") from None
    if not (
        math.isfinite(width)
        and math.isfinite(height)
        and MIN_PAPER_MM <= width <= MAX_PAPER_MM
        and MIN_PAPER_MM <= height <= MAX_PAPER_MM
    ):
        raise RuntimeError("The book view provided invalid paper dimensions.")
    return width, height


def webkit_paper_points(paper_mm: tuple[float, float]) -> tuple[int, int]:
    """The paper told to a WebKit print, in whole points: high enough that every sheet fits its page.

    A sheet is as large as the paper. WebKit gives the page the width of the sheet in whole pixels
    and a height in the paper's proportion, cut to a whole pixel. Where that is a fraction less than
    the sheet, an empty page follows every sheet, as it did for A5 and A4 (T-619). So the width is
    rounded down, by less than a point (0.35 mm), and the height is the least that leaves room for
    the sheet, which WebKit scales to that width. It is less than 0.7 mm off for the usual book
    sizes, and up to 1.7 mm more or less than asked for a narrow and very tall paper. Whole
    points, as GTK's PDF has no others and a system that rounds the paper itself then has nothing
    left to round.
    """
    # Rounded first, as 152.4 mm are 432 points and not a trace less.
    width_px, height_px = (round(side * 96 / 25.4, 3) for side in paper_mm)
    width = math.floor(round(paper_mm[0] * 72 / 25.4, 3))
    height = math.ceil(round(math.ceil(height_px) * width / math.floor(width_px), 3))
    # WebKit counts in 32 bits: where the height comes out exact, it can lose the last pixel.
    while _page_pixels(math.floor(width_px), width, height) < height_px:
        height += 1
    return width, height


def _page_pixels(width_px: int, width: int, height: int) -> int:
    """The height WebKit gives a page of `width_px` on paper of `width` by `height`."""
    ratio = c_float(height / width).value
    return math.floor(c_float(width_px * ratio).value)
