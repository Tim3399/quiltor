"""Asks a page in a pywebview window for a value, without `eval` in the page.

pywebview's `evaluate_js` hands the script to `eval`, which a content policy without
`'unsafe-eval'` refuses (D-207). `run_js` runs it as it is, but promises neither a result nor an
error: a script that throws, one that cannot be parsed and a page that is on its way out all come
back as `None`. So the script here always answers with a JSON text, and `None` means one thing.
"""

from __future__ import annotations

import json
from typing import Any


class NoAnswerError(RuntimeError):
    """The script did not run to its end: the page is not there, or the script cannot be parsed."""


class PageScriptError(RuntimeError):
    """The expression threw in the page."""


def read_page(window: Any, expression: str) -> Any:
    """The value of a JavaScript expression in the page; `undefined` reads as `None`.

    An expression, not a statement: no semicolon at its end. The value has to survive JSON.
    """
    if not expression.isascii():
        # WebKitGTK gets the length in characters and reads it as bytes, so the end would be lost.
        raise ValueError("The expression must be ASCII; write other characters as JSON escapes.")
    answer = window.run_js(
        "(function () { try { return JSON.stringify({ value: (\n"
        f"{expression}\n"
        ") }); } catch (error) { return JSON.stringify({ error: String(error) }); } })()"
    )
    if not isinstance(answer, str):
        raise NoAnswerError("The page did not answer the script.")
    result = json.loads(answer)
    if "error" in result:
        raise PageScriptError(result["error"])
    return result.get("value")
