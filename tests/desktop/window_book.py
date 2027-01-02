"""The broken words of a book in the desktop's own web view (T-336), for step E of window_smoke.py.

Each system has another web view, and none of them may choose where a word breaks. So the breaks
are judged against one list, on Windows, macOS and Linux alike, and so is every page that ends
inside a word: one hyphen, a whole syllable on the next page, no letter lost or doubled.
"""

from __future__ import annotations

import json
import re
from typing import Any

SOFT_HYPHEN = "\u00ad"
#: The chapter that LINES_JS reads.
CHAPTER = "lange-woerter"
#: Where these words may break: the same on every system.
WORDS = (
    "Nach|bar|schafts|übung",
    "Trep|pen|haus|öff|nung",
    "Ar|beits|ärz|tin",
    "Stra|ßen|über|gang",
    "Ge|zei|ten|ar|chiv",
)
FILLERS = ("", "am", "und dann", "auch", "in der", "noch", "bei")
REPEATS = 240
#: Small pages, so that many of them end inside a word.
PAPER = {"pageFormat": "custom", "pageWidthMm": 105, "pageHeightMm": 120}

#: The lines of every page's part of the chapter, read from the boxes of its letters, and whether
#: the web view would break a German word itself. An expression, as RENDER_STATE_JS is.
#: `torn` holds the boxes around a line that ends inside a word without a hyphen: a letter that
#: really stands on the next line pushes its neighbour to the right, a box told wrongly does not.
LINES_JS = """
(function () {
  var parts = document.querySelectorAll('[data-chapter-id="lange-woerter"] .book-paragraph');
  if (!parts.length) return null;
  var probe = document.createElement('p');
  probe.lang = 'de';
  probe.textContent = 'Gezeitenarchiv';
  probe.style.cssText = 'position:absolute;width:4em;line-height:20px;hyphens:auto;' +
    '-webkit-hyphens:auto';
  document.body.appendChild(probe);
  var own = probe.offsetHeight > 25;
  probe.remove();
  var torn = [];
  function boxesAround(node, at) {
    var found = [];
    for (var i = Math.max(0, at - 3); i < Math.min(node.length, at + 4); i += 1) {
      var sign = document.createRange();
      sign.setStart(node, i);
      sign.setEnd(node, i + 1);
      found.push([node.data[i], Array.from(sign.getClientRects()).map(function (box) {
        return [box.left, box.top, box.width, box.height].map(Math.round);
      })]);
    }
    return found;
  }
  var read = Array.from(parts).map(function (part) {
    var lines = [''], bottom = NaN, node;
    var walker = document.createTreeWalker(part, NodeFilter.SHOW_TEXT);
    while ((node = walker.nextNode())) {
      for (var at = 0; at < node.length; at += 1) {
        var letter = document.createRange();
        letter.setStart(node, at);
        letter.setEnd(node, at + 1);
        var boxes = letter.getClientRects(), box = boxes[boxes.length - 1];
        if (box && box.width && node.data[at] !== '\\u00ad' &&
            !(Math.abs(box.bottom - bottom) < box.height / 2)) {
          if (bottom === bottom) {
            if (/[a-zäöüß]{2}$/i.test(lines[lines.length - 1].slice(-1) + node.data[at]))
              torn.push(boxesAround(node, at));
            lines.push('');
          }
          bottom = box.bottom;
        }
        lines[lines.length - 1] += node.data[at];
      }
    }
    return lines;
  });
  return JSON.stringify({ own: own, parts: read, torn: torn.slice(0, 3) });
})()
"""


def chapter() -> dict[str, Any]:
    """The long words, every second one with bold text from its umlaut or its last break on."""
    # A paragraph of one sign first: it takes the drop cap, whose letter stands on no line.
    body, marks = "1\n\n", []
    for at in range(REPEATS * len(WORDS)):
        filler = FILLERS[at % len(FILLERS)]
        # The number makes every place unique: Paged.js looks a page's text up in the paragraph.
        body += (" " if at else "") + f"{at} " + (f"{filler} " if filler else "")
        pieces = WORDS[at % len(WORDS)].split("|")
        word = "".join(pieces)
        if at % 2:
            edge = next((n for n, piece in enumerate(pieces) if piece[0] in "äöü"), len(pieces) - 1)
            start = len(body) + len("".join(pieces[:edge]))
            marks.append({"kind": "bold", "from": start, "to": len(body) + len(word)})
        body += word
    return {"id": CHAPTER, "title": "Lange Wörter", "body": body, "note": "", "marks": marks}


def judge(answer: str | None, body: str) -> dict[str, Any]:
    """What the pages make of the words. `wrong` is empty when all is well."""
    read = json.loads(answer or "{}")
    parts: list[list[str]] = read.get("parts") or []
    wrong: list[str] = []
    text = ""
    page_ends = before_umlaut = 0
    for number, part in enumerate(parts):
        for at, line in enumerate(part):
            page_end = at == len(part) - 1 and number < len(parts) - 1
            following = parts[number + 1][:1] if page_end else part[at + 1 : at + 2]
            after = following[0] if following else ""
            if line.startswith(SOFT_HYPHEN):
                wrong.append(f"a line begins with a soft hyphen: {line!r}")
            if SOFT_HYPHEN in line[:-1]:
                wrong.append(f"a soft hyphen inside a line: {line!r}")
            hyphen = "-" if page_end else SOFT_HYPHEN
            bare = line.removesuffix(hyphen)
            broken = bare[-1:].isalpha() and after[:1].isalpha()
            if (bare != line) != broken:
                where = "page" if page_end else "line"
                wrong.append(f"{where} end without one hyphen: {line[-20:]!r} / {after[:20]!r}")
            if broken and page_end:
                page_ends += 1
                before_umlaut += after[0] in "äöü"
            text += bare + ("|" if broken else "")
    allowed = {word.replace("|", ""): word for word in WORDS}
    for token in re.findall(r"\S*\|\S*", text):
        whole = allowed.get(token.replace("|", ""), "")
        if not places(token) <= places(whole):
            wrong.append(f"{token} breaks where it may not")
    if text.replace("|", "") != body.replace("\n", ""):
        wrong.append("the pages do not hold the chapter letter by letter")
    return {
        "wrong": wrong[:5],
        "breaks": text.count("|"),
        "pageEnds": page_ends,
        "beforeUmlaut": before_umlaut,
        "ownHyphenation": read.get("own"),
        "torn": read.get("torn") or [],
    }


def places(word: str) -> set[int]:
    """How many letters stand before each break of `Nach|bar`."""
    pieces = word.split("|")
    return {len("".join(pieces[:count])) for count in range(1, len(pieces))}
