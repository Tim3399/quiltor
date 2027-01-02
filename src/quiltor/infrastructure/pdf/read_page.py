"""Asks a page in a pywebview window for a value, without `eval` in the page.

pywebview's `evaluate_js` hands the script to `eval`, which a content policy without
`'unsafe-eval'` refuses (D-207). `run_js` runs it as it is, but promises neither a result nor an
error: a script that throws, one that cannot be parsed and a page that is on its way out all come
back as `None`. So the script here always answers with a JSON text, and `None` means one thing.

It also waits without a limit once the page has loaded, for good if a script of the page never ends.
So it runs on a daemon thread of its own, which is left behind then. Closing the window frees it on
WebKitGTK; on WebView2 it can wait until the app ends.
"""

from __future__ import annotations

import json
import queue
import threading
from typing import Any

#: How long a page may take to answer. It is a short question to a page that is there.
ANSWER_SECONDS = 10.0


class NotLoadedError(RuntimeError):
    """There is no page yet to ask."""


class NoAnswerError(RuntimeError):
    """The script did not run to its end: the page is not there, or the script cannot be parsed."""


class PageScriptError(RuntimeError):
    """The expression threw in the page."""


def read_page(window: Any, expression: str, seconds: float = ANSWER_SECONDS) -> Any:
    """The value of a JavaScript expression in the page; `undefined` reads as `None`.

    An expression, not a statement: no semicolon at its end. The value has to survive JSON.
    """
    if not expression.isascii():
        # WebKitGTK gets the length in characters and reads it as bytes, so the end would be lost.
        raise ValueError("The expression must be ASCII; write other characters as JSON escapes.")
    answer = _run_within(
        window,
        "(function () { try { return JSON.stringify({ value: (\n"
        f"{expression}\n"
        ") }); } catch (error) { return JSON.stringify({ error: String(error) }); } })()",
        seconds,
    )
    if not isinstance(answer, str):
        raise NoAnswerError("The page did not answer the script.")
    result = json.loads(answer)
    if "error" in result:
        raise PageScriptError(result["error"])
    return result.get("value")


def _run_within(window: Any, script: str, seconds: float) -> Any:
    answers: queue.SimpleQueue[tuple[Any, Exception | None]] = queue.SimpleQueue()

    def run() -> None:
        try:
            answers.put((window.run_js(script), None))
        except Exception as error:  # noqa: BLE001 - handed to the caller, which raises it
            answers.put((None, error))

    threading.Thread(target=run, name="read-page", daemon=True).start()
    try:
        answer, error = answers.get(timeout=seconds)
    except queue.Empty:
        # pywebview waits 20 s for the page itself before it says so.
        if not window.events.before_load.is_set():
            raise NotLoadedError("The page did not load.") from None
        raise NoAnswerError("The page did not answer the script.") from None
    if error is not None:
        # The one thing run_js raises for: the page did not come, or its window is gone.
        raise NotLoadedError(f"The page did not load: {error}") from error
    return answer
