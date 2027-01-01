"""Writing-assistance HTTP transport."""

from __future__ import annotations

import re
import threading
import time
from collections import defaultdict, deque
from collections.abc import Callable
from typing import Any

from quiltor.application.errors import ApplicationError, RequestInvalid
from quiltor.delivery.http import errors as http_errors
from quiltor.delivery.http.request_bodies import json_object
from quiltor.delivery.http.routes import Request, get, save
from quiltor.delivery.http.world_quota import positive_env_int

# The grammar check runs on one LanguageTool that every account of a hosted server shares,
# and a single request may cost it minutes of CPU (S268-103). Each account therefore gets
# a few checks at a time and a rate; past either the route answers 429 with Retry-After.
# Defaults are an assumption about normal typing (a debounced check every few seconds).
GRAMMAR_MAX_CONCURRENT_ENV = "QUILTOR_GRAMMAR_MAX_CONCURRENT"
GRAMMAR_MAX_PER_MINUTE_ENV = "QUILTOR_GRAMMAR_MAX_PER_MINUTE"
DEFAULT_GRAMMAR_MAX_CONCURRENT = 2
DEFAULT_GRAMMAR_MAX_PER_MINUTE = 30
GRAMMAR_RATE_WINDOW_SECONDS = 60.0
# Each browser tab names itself with a random id, so two tabs of one session do not take each
# other's place (F-268-28). The id is only a key, never a credential: anything that is not a
# short token falls back to the session's one anonymous key, without an error.
GRAMMAR_TAB_HEADER = "X-Quiltor-Tab"
# What a check asks of the writing assistance: (app, language, text, payload, stopped) -> answer.
_Run = Callable[[Any, str, str, dict, Callable[[], bool]], dict]
_TAB_ID = re.compile(r"[A-Za-z0-9_-]{1,64}")


def grammar_key(session_key: str, tab: str | None, kind: str = "") -> str:
    """The key under which only the newest check counts: the session, the tab and the kind."""
    tab = (tab or "").strip()
    return f"{session_key}\n{tab if _TAB_ID.fullmatch(tab) else ''}\n{kind}"


class GrammarSlot:
    """One running check. `superseded` is set when a newer check of the same session and tab took
    its place; the route then drops the result it computed (F-268-20)."""

    __slots__ = ("key", "sub", "superseded")

    def __init__(self, sub: str, key: str) -> None:
        self.sub = sub
        self.key = key
        self.superseded = False


class GrammarLimiter:
    """Concurrent and per-minute limits per account; `acquire` returns a slot or a retry delay.

    The concurrent limit counts calls running inside LanguageTool, whichever session sent
    them. A style run is one call here and sends two requests at once (STYLE_REQUESTS_AT_ONCE),
    so a limit of two can put four on a shared LanguageTool; that is meant (F-199s2-3).
    Per account, session and tab only the newest check's result counts: a newer check marks
    the older one `superseded`, but the older one keeps its place until its call has returned,
    because the server cannot interrupt a thread inside LanguageTool (F-268-24). When the
    limit is full, a newer check of the same session is refused at once like any other.
    """

    def __init__(self, clock=time.monotonic) -> None:
        self._clock = clock
        self._lock = threading.Lock()
        self._running: dict[str, int] = defaultdict(int)
        self._starts: dict[str, deque[float]] = defaultdict(deque)
        self._latest: dict[tuple[str, str], GrammarSlot] = {}

    def acquire(self, sub: str, key: str = "", *, limited: bool = True) -> GrammarSlot | int:
        """A slot when the check may start (pass it to `release`), else seconds to wait. Without
        `limited` it always starts, and only the older check of its key hears of it."""
        now = self._clock()
        with self._lock:
            starts = self._starts[sub]
            while starts and now - starts[0] >= GRAMMAR_RATE_WINDOW_SECONDS:
                starts.popleft()
            if limited and self._running[sub] >= positive_env_int(
                GRAMMAR_MAX_CONCURRENT_ENV, DEFAULT_GRAMMAR_MAX_CONCURRENT
            ):
                return 5
            if limited and len(starts) >= positive_env_int(
                GRAMMAR_MAX_PER_MINUTE_ENV, DEFAULT_GRAMMAR_MAX_PER_MINUTE
            ):
                return max(1, int(GRAMMAR_RATE_WINDOW_SECONDS - (now - starts[0])) + 1)
            older = self._latest.get((sub, key))
            if older is not None:
                older.superseded = True  # still counted until its own release
            starts.append(now)
            self._running[sub] += 1
            slot = GrammarSlot(sub, key)
            self._latest[(sub, key)] = slot
            return slot

    def release(self, slot: GrammarSlot) -> None:
        with self._lock:
            if self._latest.get((slot.sub, slot.key)) is slot:
                del self._latest[(slot.sub, slot.key)]
            self._running[slot.sub] -= 1
            if self._running[slot.sub] <= 0:
                del self._running[slot.sub]


grammar_limiter = GrammarLimiter()


@get("/api/writing-assistance/status")
def status(handler, request: Request, app) -> None:
    # `installable` is False on a hosted server: the operator installs the data and
    # LanguageTool there, and the client shows no install button for either.
    status = app.writing_assistance.status()
    grammar = status.get("grammar")
    if isinstance(grammar, dict):
        status = {**status, "grammar": {**grammar, "installable": app.grammar_installable}}
    handler.send_json({"ok": True, **status, "installable": app.installable})


@save("/api/writing-assistance/install", operator_only=True)
def install(handler, request: Request, app) -> None:
    try:
        handler.send_json(app.writing_assistance.install())
    except Exception as exc:
        handler.send_exception(exc)


@save("/api/writing-assistance/grammar/install", operator_only=True)
def install_grammar(handler, request: Request, app) -> None:
    try:
        handler.send_json(app.writing_assistance.install_grammar())
    except Exception as exc:
        handler.send_exception(exc)


@save("/api/writing-assistance/lookup")
def lookup(handler, request: Request, app) -> None:
    try:
        payload = json_object(handler._read_json_body())
        handler.send_json(
            app.writing_assistance.lookup(
                str(payload.get("language", "")),
                str(payload.get("mode", "")),
                str(payload.get("query", "")),
            )
        )
    except FileNotFoundError:
        handler.send_api_error(
            409,
            error_code="writing_assistance.not_installed",
            retryable=False,
        )
    except Exception as exc:
        handler.send_exception(exc)


@save("/api/writing-assistance/check")
def check(handler, request: Request, app) -> None:
    _run_check(handler, request, app, _grammar)


@save("/api/writing-assistance/style")
def check_style(handler, request: Request, app) -> None:
    # The same LanguageTool, so the same places and the same rate as the grammar check. The key is
    # its own: a style run and a grammar check of one tab do not replace each other.
    _run_check(handler, request, app, _style, kind="style")


def _run_check(handler, request: Request, app, run: _Run, kind: str = "") -> None:
    # Only a shared (hosted) server has someone to protect; locally the one user is not
    # throttled. Taken before the body is read, so a refused call costs no parsing. A style run
    # takes a slot everywhere: one that was replaced has requests left that it need not send.
    limited = not getattr(app, "installable", True)
    slot = None
    if limited or run is _style:
        session = request.session
        tab = handler.headers.get(GRAMMAR_TAB_HEADER)
        key = grammar_key(session.session_id or session.sub, tab, kind)
        granted = grammar_limiter.acquire(session.sub, key, limited=limited)
        if isinstance(granted, int):
            handler._discard_unread_body()
            return _rate_limited(handler, granted)
        slot = granted
    try:
        _check(handler, app, run, slot)
    finally:
        if slot is not None:
            grammar_limiter.release(slot)


def _rate_limited(handler, retry_after: int) -> None:
    error = http_errors.for_status(429, code="writing_assistance.rate_limited", retryable=True)
    handler.send_json(error.payload(), error.status, headers={"Retry-After": retry_after})


def _superseded(handler) -> None:
    # Not a request to pause: the tab already has the newer check under way and must not
    # check again (F-268-28), so there is no Retry-After either.
    error = http_errors.for_status(429, code="writing_assistance.superseded", retryable=False)
    handler.send_json(error.payload(), error.status)


def _grammar(app, language: str, text: str, payload: dict, _stopped: Callable[[], bool]) -> dict:
    words = payload.get("customWords", [])
    groups_off = payload.get("groupsOff", [])
    if not isinstance(words, list):
        raise RequestInvalid("invalid project dictionary")
    if not isinstance(groups_off, list):
        raise RequestInvalid("invalid grammar check")
    return app.writing_assistance.check(language, text, words[:5000], groups_off)


def _style(app, language: str, text: str, payload: dict, stopped: Callable[[], bool]) -> dict:
    groups_off = payload.get("groupsOff", [])
    thresholds = payload.get("thresholds", {})
    if not isinstance(groups_off, list) or not isinstance(thresholds, dict):
        raise RequestInvalid("invalid style check")
    return app.writing_assistance.check_style(language, text, groups_off, thresholds, stopped)


def _check(handler, app, run: _Run, slot: GrammarSlot | None) -> None:
    try:
        payload = json_object(handler._read_json_body())
        result = run(
            app,
            str(payload.get("language", "")),
            str(payload.get("text", "")),
            payload,
            lambda: slot is not None and slot.superseded,
        )
        if slot is not None and slot.superseded:
            # A newer check of this tab took the place; this answer is stale. Say so with a
            # code of its own rather than hand back text the editor has moved past.
            return _superseded(handler)
        handler.send_json(result)
    except PermissionError as exc:
        if not http_errors.is_own_refusal(exc):
            # The system refused the port or the Java process of the local grammar server.
            return handler.send_api_error(503, error_code="writing_assistance.grammar_unavailable")
        handler.send_api_error(
            403,
            error_code="writing_assistance.external_opt_in_required",
            retryable=False,
        )
    except FileNotFoundError:
        handler.send_api_error(
            409,
            error_code="writing_assistance.not_installed",
            retryable=False,
        )
    except ApplicationError as exc:
        # ApplicationError carries its own code (Java missing, server would not
        # start, an invalid request); the catch-all below would flatten it to
        # grammar_unavailable. So does a grammar server that answers nonsense (T-538).
        handler.send_exception(exc)
    except Exception:
        # 503 rather than 500: the usual cause is the grammar server not being
        # up, which is a temporary condition the frontend retries.
        handler.send_api_error(503, error_code="writing_assistance.grammar_unavailable")
