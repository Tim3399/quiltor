#!/usr/bin/env python3
"""
Quiltor — small local writing server

Two workspaces at one address; SQLite is the authoritative store:
  · Worlds                            → data/worlds/<world-id>.sqlite3
  · Characters  Relationship graph and profiles in SQLite
                readable profiles   → data/profiles/<world-id>/NN - Name.md
  · Text        Manuscript in SQLite
  · Backup      Snapshot and upload from the UI
  · History     Human-readable changes
                                     → data/manuscripts/<world-id>/NN - Title.md

Starten:
    python3 apps/web/server.py                 # port 8000, opens the browser
    python3 apps/web/server.py 8080            # custom port
    python3 apps/web/server.py 8080 --no-open  # do not open a browser

Stop: Ctrl+C

The core package installs its small runtime dependencies, including audited
OIDC signature verification. On first run, if no local AI assistant is set up
yet, you'll be asked once whether to download one
(llama.cpp + a GGUF model, or MLX on Apple Silicon) — answer no and Quiltor
runs exactly the same, just without the assistant panel.

Every request has a session, in both shapes Quiltor runs in; what differs is
only who the users are. Setting QUILTOR_OIDC_ISSUER installs the OIDC identity:
Keycloak login, accounts, per-user world isolation — see README for the required
env vars. With it unset (the default), the local identity is installed instead:
one user, the person at this machine, recognised by a loopback connection, a
`?token=` link or a Bearer token, and no login page at all. Each Server owns an
explicitly composed WebApplication; importing this module creates no sessions,
stores, assistant process, or other product state.

With OIDC, the AI assistant is for accounts with the realm role QUILTOR_PREMIUM_ROLE
(default `premium`), read from the ID token's flat `roles` claim at login and at every
refresh; QUILTOR_ASSISTANT_MAX_OPEN_JOBS (default 3, 1-100) bounds the open jobs per
account. A key in QUILTOR_AI_KEY or QUILTOR_AI_KEY_FILE sends inference to the
OpenAI-compatible endpoint at QUILTOR_AI_URL instead of a local runtime, with
QUILTOR_AI_MODEL_NAME as the model and QUILTOR_AI_JSON_MODE=json_object for providers
that ignore json_schema. QUILTOR_AI_PROVIDER=anthropic instead sends it to Claude's own
API, with the key from QUILTOR_AI_KEY_FILE only. See the README for all of them.
"""

import errno
import hmac
import http.cookies
import http.server
import io
import ipaddress
import json
import os
import re
import socket
import socketserver
import sqlite3
import sys
import threading
import time
import traceback
import webbrowser
from collections.abc import Callable, Iterator
from contextlib import AbstractContextManager, ExitStack, contextmanager, suppress
from email.utils import parsedate_to_datetime
from functools import partial
from hashlib import sha256
from pathlib import Path
from typing import Any, Literal, cast
from urllib.parse import parse_qs, quote, unquote, urlparse

from quiltor import start_stop
from quiltor.application import (
    ApplicationError,
    PdfRendererError,
    RequestInvalid,
    WorldDamaged,
)
from quiltor.application.errors import is_drive_gone
from quiltor.bootstrap import LOOPBACK_HOSTS, WebApplication, WebWorldContext, build_web_application
from quiltor.bootstrap.web import DESKTOP
from quiltor.delivery.http import errors as http_errors
from quiltor.delivery.http import routes as api_routes
from quiltor.delivery.http.login_language import LOGIN_UI_LOCALES, login_ui_locale
from quiltor.hosts.web import static_compression, stop_signals
from quiltor.hosts.web.admission import Hold, RequestReader, Shares
from quiltor.infrastructure.identity.runtime import ProviderAnswerInvalid, ProviderUnavailable
from quiltor.infrastructure.observability import schema as log_schema
from quiltor.infrastructure.platform.ports import ProcessLockTimeout
from quiltor.infrastructure.platform.system import force_utf8_streams, who_refuses
from quiltor.modules.identity import service as identity
from quiltor.modules.identity.service import SESSION_COOKIE

MAX_BODY = 16 * 1024 * 1024  # 16 MB limit per save request
# For the first byte of a request, and once more for its whole header block.
REQUEST_HEADER_TIMEOUT_SECONDS = 15.0
# All header lines of a request together; http.server only bounds each line and their number.
MAX_HEADER_BYTES = 256 * 1024
# While a body is read, no single recv may wait longer than this, and the whole body must
# be in within BODY_READ_DEADLINE_SECONDS: the first stops a client that sends the headers
# and then nothing, the second one that trickles a byte now and then (S268-102).
BODY_RECV_TIMEOUT_SECONDS = 30.0
BODY_READ_DEADLINE_SECONDS = 180.0
# Below that deadline a body gets the time its size needs on a slow line, so that a small one
# cannot be made to last three minutes.
BODY_READ_BASE_SECONDS = 30.0
BODY_MIN_BYTES_PER_SECOND = 4 * 1024
# Request bodies in memory at once, counted as their bytes arrive: one account of a hosted
# server, and all requests together. One account fits a whole project import and a save beside
# it. Of JSON bodies, which parsing multiplies, an account has no more than the largest one.
MAX_BODY_BYTES_PER_ACCOUNT = 80 * 1024 * 1024
MAX_BODY_BYTES = 128 * 1024 * 1024
# A smaller body is not counted against these, so that a note or a short save never waits for
# an import. A larger one can be refused as busy, and the client sends it again by itself.
UNCOUNTED_BODY_BYTES = 256 * 1024
# Large answers in memory until their last byte is sent, for a client that reads slowly or not at
# all: the largest comparison takes 24 MiB as JSON, or 32 where every letter is a quote.
MAX_ANSWER_BYTES_PER_ACCOUNT = 40 * 1024 * 1024
MAX_ANSWER_BYTES = 80 * 1024 * 1024
# At most this many handler threads at once; a further connection is answered 503 with
# Retry-After on the accepting thread. Overridable for an operator who sized the host.
MAX_HANDLER_THREADS = int(os.environ.get("QUILTOR_MAX_HANDLER_THREADS", "128") or "128")
# With all of them taken, a connection that has waited this long without a whole request gives
# its thread to the next one: a client that only holds connections open keeps nobody out.
MIN_REQUEST_WAIT_SECONDS = 0.5
# The relay long polls hold a thread for up to 25 s each; they get their own smaller pool
# out of the total, so they cannot use up the threads everything else needs.
_DOCUMENT_PATHS = frozenset({"/api/manuscript", "/api/state", "/api/storyboards"})
RELAY_POLL_PATH = "/api/assistant/relay/next"
MAX_RELAY_POLL_THREADS = 16
# How a hosted server's threads are shared (D-836, D-842): one account holds at most a quarter of
# them but may hold MIN_ACCOUNT_THREADS, API and files together, so that a page load of 21 files
# fits; requests without an account hold at most three quarters less that share. Together they
# leave a quarter. Signing in, the session answer and the health check have a count of their own
# beside the share of requests without an account, for requests that announce no body. With fewer
# than MIN_SHARED_THREADS nothing is shared out.
MIN_SHARED_THREADS = 64
MIN_ACCOUNT_THREADS = 24
RESERVED_THREADS = 8
RESERVED_THREADS_PER_ADDRESS = 2
_RESERVED_PATHS = frozenset({"/login", "/auth/callback", "/api/whoami", "/api/version"})
SERVER_BUSY_RETRY_AFTER_SECONDS = 5

# How much of a refused request's body is read and thrown away before the answer.
#
# Closing a Windows socket with unread request bytes resets the connection, and the
# client loses the 401, 403 or 404 that was already on its way (WinError 10053).
# Reading the body first lets the close be orderly. A refused request deserves only a
# bounded effort, though: 64 KiB covers any form post or JSON call that gets refused
# before its route runs, and costs one buffered read. A larger body, or one without a
# valid Content-Length, is not read -- the connection is closed as before -- and a body
# that does not arrive within the timeout is given up on, so a refused client cannot
# make us wait.
REFUSED_BODY_DISCARD_LIMIT = 64 * 1024
REFUSED_BODY_DISCARD_TIMEOUT_SECONDS = 2.0
# A request over a share is answered first; only what has arrived by then is thrown away, so
# that its thread is free again at once.
REFUSED_SHARE_DISCARD_SECONDS = 0.05
# A body refused only because the server is busy is a save that comes again: its client is
# still sending and has to live to read the 503, so more is thrown away, after the answer.
BUSY_BODY_DISCARD_TIMEOUT_SECONDS = 5.0


def _client_key(address: ipaddress.IPv4Address | ipaddress.IPv6Address) -> str:
    """What one client is counted under: an IPv6 line has a whole /64 to itself."""
    if isinstance(address, ipaddress.IPv6Address):
        if address.ipv4_mapped:
            return str(address.ipv4_mapped)
        return f"{address.exploded[:19]}::/64"
    return str(address)


def body_read_seconds(length: int) -> float:
    """How long a body of `length` bytes may take to arrive."""
    return min(
        BODY_READ_DEADLINE_SECONDS, BODY_READ_BASE_SECONDS + length / BODY_MIN_BYTES_PER_SECOND
    )


class BodyBudgetExceeded(BaseException):
    """The bytes of a body no longer fit beside the others: `unread` of them are still to come.

    Not an Exception: a route that takes an unreadable body for an empty one must not take
    this for one, the dispatcher answers it."""

    def __init__(self, unread: int) -> None:
        super().__init__("body budget")
        self.unread = unread


RequestBodyRejectionReason = Literal[
    "missing_length",
    "invalid_length",
    "too_large",
    "content_type",
    "utf8",
    "json",
    "timeout",
]


class RequestBodyRejected(RequestInvalid):
    """A JSON request the server can refuse without logging its contents."""

    def __init__(self, reason: RequestBodyRejectionReason) -> None:
        message = {
            "missing_length": "invalid size: missing Content-Length",
            "invalid_length": "invalid size",
            "too_large": "invalid size",
            "content_type": "invalid Content-Type",
            "utf8": "invalid UTF-8",
            "json": "invalid JSON",
            "timeout": "request body timed out",
        }[reason]
        super().__init__(message)
        self.reason = reason


# ------------------------------------------------- Local-mode request guard
#
# This is CSRF defence, not authentication -- the two are separate jobs and this
# one is not made redundant by the other. Every request now resolves to a
# session, and locally that session is handed out to
# anything that reaches the loopback port, which is exactly the problem: a
# browser sends our cookie along with a cross-origin request, so the attacker's
# page borrows the local user's identity rather than needing one. Loopback is
# not a security boundary in a browser. A plain
#
#   <form method="POST" enctype="text/plain"
#         action="http://127.0.0.1:8843/api/manuscript">
#
# is a CORS-"simple" request -- no preflight, so nothing ever asks our
# permission -- and would overwrite the manuscript. The same-origin policy
# stops the attacker reading the response, but the write already happened.
#
# Three cheap header checks close that, and none of them apply to the
# reverse-proxied Docker deployment, which binds 0.0.0.0, answers to a real
# hostname and has OIDC in front of it:
#
#   1. Host must be loopback. Without this, DNS rebinding works: an
#      attacker-controlled name is made to resolve to 127.0.0.1, and their
#      page becomes same-origin with us -- which also makes reads possible.
#   2. A cross-origin Origin is refused. Browsers send Origin on every
#      cross-origin POST, so this is what actually catches the form above. A
#      *missing* Origin means a non-browser client (curl, the test suite),
#      which is not the threat being modelled here.
#   3. JSON bodies must really be Content-Type: application/json -- an HTML
#      form can only ever send text/plain, urlencoded or multipart, so this
#      alone already breaks the attack. Enforced in _read_json_body().
#
# Checks 1 and 2 compare the *hostname* and ignore the port, deliberately. Vite's
# dev proxy forwards `/api` without rewriting Host (changeOrigin defaults to
# false), so `npm run dev` arrives here as localhost:5173 and would otherwise be
# refused. The cost is that another server on a different loopback port could
# still post to us -- a far narrower threat than "any website the user visits",
# and one that already implies something hostile is running locally.
def authority_host(authority: str) -> str:
    """Hostname out of a `name:port` authority, IPv6 brackets stripped."""
    if authority.startswith("["):
        closing = authority.find("]")
        return authority[1:closing] if closing > 0 else authority
    return authority.rsplit(":", 1)[0] if ":" in authority else authority


_DEFAULT_PORTS = {"http": 80, "https": 443}


def _origin_of(url: str, *, allow_path: bool) -> str | None:
    """`scheme://host[:port]` of a URL in one canonical form, or None when it is not one.

    Scheme and host are lower-cased and the scheme's default port is dropped, so
    `https://Example.com:443` and `https://example.com` are the same origin. An
    Origin header carries nothing after the authority (`allow_path=False`); the
    configured public URL may have a path when the app is served under one.
    """
    try:
        parts = urlparse(url)
        port = parts.port
    except ValueError:
        return None
    scheme = parts.scheme.lower()
    host = (parts.hostname or "").lower()
    if scheme not in _DEFAULT_PORTS or not host or parts.username is not None:
        return None
    if parts.password is not None or parts.query or parts.fragment:
        return None
    if not allow_path and parts.path:
        return None
    shown = f"[{host}]" if ":" in host else host
    return f"{scheme}://{shown}" + (
        f":{port}" if port not in (None, _DEFAULT_PORTS[scheme]) else ""
    )


LOGIN_STATE_COOKIE = "quiltor_login_state"

# Shown with a 503 when the identity provider cannot be reached for a login (T-253).
# German first: the product is built for a German-speaking author.
LOGIN_UNAVAILABLE_PAGES = {
    "de": (
        "Anmeldung kurz nicht erreichbar",
        "Die Anmeldung ist gerade kurz nicht erreichbar, gleich noch einmal versuchen.",
        "Noch einmal versuchen",
    ),
    "en": (
        "Sign-in briefly unavailable",
        "Sign-in is briefly unavailable right now, please try again in a moment.",
        "Try again",
    ),
}

REQUEST_ID_HEADER = "X-Request-Id"


def _note_session(session) -> None:
    """Put the resolved session's `sub` into the request's log context. Never email
    or name: `sub` is the one identifier an operator needs to find the user."""
    request = log_schema.current_request.get()
    if request is not None and session is not None:
        request.sub = getattr(session, "sub", None) or None


_LOGGED_ATTR = "_quiltor_logged_unhandled"


def _client_gone(exc: BaseException) -> bool:
    """The browser closed the connection (a cancelled upload, a closed tab): no defect.

    On Windows, WSAECONNABORTED and WSAECONNRESET (10053, 10054) arrive as the
    ConnectionAbortedError and ConnectionResetError named here.
    """
    return isinstance(exc, (BrokenPipeError, ConnectionAbortedError, ConnectionResetError))


def _exception_text(exc: BaseException) -> str:
    """What an exception may say about itself in a log line.

    A foreign exception's text can carry what the author wrote -- a KeyError names
    the key, a JSONDecodeError quotes the document -- so only types whose text is
    the code's own are spoken: an application error's code, sqlite's error name, and
    an OSError that names no file. sqlite's message itself can carry a path or a
    quoted value, so it never is.
    """
    if isinstance(exc, PdfRendererError):
        # The category is one of a fixed set the renderer chose, not stderr's text.
        return f"{exc.code} ({exc.category})"
    if isinstance(exc, ApplicationError):
        return str(exc.code)
    if isinstance(exc, sqlite3.Error):
        name = getattr(exc, "sqlite_errorname", None)
        return name if isinstance(name, str) else ""
    if isinstance(exc, OSError) and exc.filename is None and exc.filename2 is None:
        return str(exc)
    return ""


def _safe_traceback(exc: BaseException) -> str:
    """Frames and type names of `exc` and its chain, with _exception_text as the only
    message. The frames are source locations, not data."""
    blocks: list[str] = []
    seen: set[int] = set()
    current: BaseException | None = exc
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        text = _exception_text(current)
        name = type(current).__qualname__
        frames = "".join(traceback.format_tb(current.__traceback__))
        last = f"{name}: {text}" if text else name
        blocks.append(f"Traceback (most recent call last):\n{frames}{last}")
        current = current.__cause__ or (
            None if current.__suppress_context__ else current.__context__
        )
    return "\n\nwhile handling:\n\n".join(reversed(blocks))


# Populates api_routes.GET / api_routes.SAVE. At import time rather than on the
# first request, so a broken route module fails at startup instead of as a 404.
api_routes.load()


# Vite names its bundles `<name>-<8 chars of hash>.<ext>` under /assets/. A name like that
# changes whenever the content does, so the browser may keep it for good.
HASHED_ASSET = re.compile(r"^/assets/[^/]+-[A-Za-z0-9_-]{8}\.[A-Za-z0-9]+$")
CACHE_REVALIDATE = "no-cache"
CACHE_IMMUTABLE = "public, max-age=31536000, immutable"
# The worker that loads the model. A worker from a network address takes its policy from its own
# answer, not from the page, so without one `connect-src` would not bind the download (T-287).
# Not named webllm.worker: v3.26.3 sent that address to be kept for a year, without a policy.
MODEL_WORKER = re.compile(r"(?:^|/)browserAi\.worker-[^/]*\.js$")


def static_cache_control(path: str) -> str:
    """The Cache-Control of a file served out of dist/ (T-354).

    Without it a browser may cache index.html heuristically and keep running the previous
    client after a deploy. index.html and every file whose name carries no content hash
    (favicon, theme-boot.js, icons) are revalidated on each use -- they answer 304, so it
    costs a round trip, not a download: from their tag, or from Last-Modified where they
    have none. index.html answers it from its tag alone. Only a hashed bundle is immutable,
    but for the model's worker: its policy follows the settings of this start.
    """
    hashed = HASHED_ASSET.match(path) and not MODEL_WORKER.search(path)
    return CACHE_IMMUTABLE if hashed else CACHE_REVALIDATE


# One per process: dist/ does not change under a running server, and a rebuilt file is
# noticed by its time and size.
COMPRESSED = static_compression.CompressedFiles()


def is_file_name(path: str) -> bool:
    """Whether the file system can be asked for `path` at all. For a NUL or a lone surrogate
    open() raises ValueError, which would be a 500; a name that is only too long is an OSError."""
    try:
        return b"\0" not in os.fsencode(path)
    except UnicodeEncodeError:
        return False


def is_html(content_type: str) -> bool:
    return content_type.strip().lower().startswith("text/html")


class Handler(http.server.SimpleHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    @property
    def application(self) -> WebApplication:
        return cast(Server, self.server).application

    def __init__(self, request, client_address, server):
        # Only the built Vite client is public; databases and mirrors stay private.
        # Never fall back to BASE: that would serve data/worlds/*.sqlite3, backups,
        # and source alongside the app. If dist/ is missing, static GETs just 404.
        super().__init__(
            request,
            client_address,
            server,
            directory=str(server.application.public_assets),
        )

    def setup(self) -> None:
        super().setup()
        self._reader = RequestReader(cast(io.BufferedReader, self.rfile).detach(), self.connection)
        self.rfile = io.BufferedReader(self._reader)

    def handle_one_request(self) -> None:
        """Bound idle keep-alive sockets and clear state before every parse."""
        self._pending_cookies = []
        setattr(self, identity.REDIRECT_ATTR, None)
        self._response_status = 0
        self._client_gone_type = ""
        self._sent_connection_header = False
        self._content_type = ""
        self._under_policy = False
        self._error_code = None
        self._bytes_out = 0
        self.connection.settimeout(REQUEST_HEADER_TIMEOUT_SECONDS)
        self._reader.expect_request(REQUEST_HEADER_TIMEOUT_SECONDS, MAX_HEADER_BYTES)
        cast(Server, self.server).waits_for_request(self.connection)
        super().handle_one_request()

    def parse_request(self) -> bool:
        parsed = super().parse_request()
        if not parsed:
            return False
        self._reader.request_arrived()
        if not cast(Server, self.server).request_arrived(self.connection):
            # The server has just given this connection up; nobody would read an answer.
            self.close_connection = True
            return False

        # Never unbounded: a client that sends headers promising a body and then nothing
        # would hold this thread forever (S268-102). read_request_body adds a deadline for
        # the body as a whole on top of this per-recv limit.
        self.connection.settimeout(BODY_RECV_TIMEOUT_SECONDS)

        connection_tokens = {
            token.strip().lower()
            for value in self.headers.get_all("Connection", ())
            for token in value.split(",")
            if token.strip()
        }
        has_request_body_or_upgrade = any(
            self.headers.get(name) is not None
            for name in ("Content-Length", "Transfer-Encoding", "Expect", "Upgrade")
        )
        may_persist = (
            self.command == "GET"
            and self.request_version == "HTTP/1.1"
            and not has_request_body_or_upgrade
            and "close" not in connection_tokens
            and "upgrade" not in connection_tokens
        )
        if not may_persist:
            self.close_connection = True
        return True

    def send_response(self, code: int, message: str | None = None) -> None:
        self._response_status = int(code)
        super().send_response(code, message)

    def send_header(self, keyword: str, value: str) -> None:
        if keyword.lower() == "connection":
            self._sent_connection_header = True
        elif keyword.lower() == "content-type":
            self._content_type = value
        elif keyword.lower() == "content-length":
            # Every body this server writes declares its length -- JSON, PDF, images,
            # redirects and the static files SimpleHTTPRequestHandler serves -- so the
            # header is the one place that counts bytes_out for all of them.
            try:
                self._bytes_out = int(value)
            except ValueError:
                self._bytes_out = 0
        super().send_header(keyword, value)

    def send_json(self, obj, code: int = 200, headers: dict | None = None) -> None:
        obj, code = http_errors.normalize_response(obj, code)
        # After normalize_response, never before: it rebuilds `error` from a fixed set
        # of keys and would drop the id again. Reading the code here, where every JSON
        # answer passes, also catches errors written without send_api_error -- the 403s
        # of reject_foreign_request and the 500 normalize_response itself produces.
        if isinstance(obj, dict) and obj.get("ok") is False and isinstance(obj.get("error"), dict):
            self._error_code = obj["error"].get("code")
            request = log_schema.current_request.get()
            if request is not None:
                obj = {**obj, "error": {**obj["error"], "requestId": request.request_id}}
        self.send_json_bytes(self.json_bytes(obj), code, headers)

    @staticmethod
    def json_bytes(obj) -> bytes:
        return json.dumps(obj, ensure_ascii=False).encode("utf-8")

    def answers_being_sent(self, account: str) -> AbstractContextManager[Hold]:
        """What large answers of this account take of the server's memory until they are sent."""
        return cast(Server, self.server).answers.growing(account)

    def send_json_bytes(self, body: bytes, code: int = 200, headers: dict | None = None) -> None:
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        for key, value in (headers or {}).items():
            self.send_header(key, str(value))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def send_api_error(
        self,
        code: int,
        *,
        error_code: str = "",
        retryable: bool | None = None,
    ) -> None:
        error = http_errors.for_status(code, code=error_code, retryable=retryable)
        self.send_json(error.payload(), error.status)

    def _damaged_operation(self) -> dict[str, str]:
        """What a damaged world kept the author from; the client words the answer by it."""
        path = self.path.split("?", 1)[0]
        if path in _DOCUMENT_PATHS:
            return {"operation": "open" if self.command == "GET" else "save"}
        operation = {"/api/worlds/open": "open", "/api/backup": "version"}.get(path)
        return {"operation": operation} if operation and self.command == "POST" else {}

    def _is_held(self, error: Exception) -> bool:
        """Whether a refusal that looks like "read-only" is another program holding the file.

        open() reports both with the same errno and no WinError, and SQLite falls back to
        reading a held world, so its first write finds the database read-only (T-518).
        """
        if isinstance(error, PermissionError):
            unclear = error.errno is not None and getattr(error, "winerror", None) is None
            # Free again by now: it was held a moment ago.
            return (
                unclear
                and isinstance(error.filename, str)
                and who_refuses(error.filename) != "rights"
            )
        code = getattr(error, "sqlite_errorcode", None)
        if code not in {sqlite3.SQLITE_READONLY, sqlite3.SQLITE_CANTOPEN} or not self._world_id:
            return False
        paths = self.application.application.worlds.paths_for(self._world_id)
        refusal = who_refuses(str(paths.documents.database))
        # What cannot be opened may be another file, such as a new backup: only a holder counts.
        return refusal == "holder" or (refusal == "nobody" and code == sqlite3.SQLITE_READONLY)

    def names_world(self, world_id: str) -> None:
        """The world whose file a refusal by SQLite is about, which its errors never name."""
        assistant = self.path.startswith("/api/assistant")  # with a database of its own
        if not assistant and self.application.application.worlds.is_valid_id(world_id):
            self._world_id = world_id

    def send_exception(self, error: Exception) -> None:
        if _client_gone(error):
            # Nobody is left to answer: no 500, no storage.failed, no http.unhandled for a
            # closed tab, whichever way the error came (D-F-R2-4, F-R2-4-1). The route
            # returns normally afterwards; the dispatcher still counts a failure (F-R2-4-3).
            self._client_gone_type = type(error).__name__
            self.close_connection = True
            return
        if isinstance(error, WorldDamaged):
            error = WorldDamaged(params=self._damaged_operation())
        response = http_errors.from_exception(error, held=self._is_held(error))
        if response.log_fields:
            self.application.observability.logger.event(
                "error", "storage.failed", **response.log_fields
            )
        if (
            response.status == 500
            and not isinstance(error, ApplicationError)
            and not getattr(error, _LOGGED_ATTR, False)
        ):
            # A defect a route caught and passed on is logged like one that reached the
            # dispatcher; without the line it would be a silent 500 (T-538, F-538-1).
            self._log_unhandled(error)
        self.send_json(response.payload(), response.status)

    def _log_unhandled(self, error: Exception) -> None:
        request = log_schema.current_request.get()
        self.application.observability.logger.event(
            "error",
            "http.unhandled",
            method=request.method if request is not None else None,
            route=request.route if request is not None else None,
            status=self._response_status or None,
            error_type=type(error).__name__,
            message=_exception_text(error) or None,
            traceback=_safe_traceback(error),
        )
        setattr(error, _LOGGED_ATTR, True)

    def send_pdf(self, body: bytes) -> None:
        self.send_response(200)
        self.send_header("Content-Type", "application/pdf")
        self.send_header("Content-Disposition", 'attachment; filename="Quiltor-Buchfassung.pdf"')
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def send_image(self, media_type: str, body: bytes, digest: str) -> None:
        """Serve a stored map image, the one user-supplied binary this app returns.

        `media_type` comes from the leading bytes at upload time, never from
        what the uploader claimed, and the headers below stop a browser from
        looking for a second opinion: without `nosniff` a file that begins as
        one thing and continues as markup can still be treated as a document on
        this origin, and the app sends no Content-Security-Policy of its own.
        The sandbox directive makes a direct navigation to the image an opaque
        origin, so even then it would have nothing to reach for.

        `private` keeps the copy in the one browser that was allowed to ask, and
        `no-cache` makes that browser ask again before it shows the copy: after a
        logout the same browser may belong to somebody else (S268-7). The id is the
        content digest, so asking again costs a 304, not the image.
        """

        unchanged = static_compression.matches(self.headers.get("If-None-Match", ""), f'"{digest}"')
        self.send_response(304 if unchanged else 200)
        if not unchanged:
            self.send_header("Content-Type", media_type)
            self.send_header("Content-Length", str(len(body)))
        self.send_header("Content-Disposition", "inline")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy", "default-src 'none'; sandbox")
        self.send_header("Cache-Control", "private, no-cache")
        self.send_header("ETag", f'"{digest}"')
        self.end_headers()
        if not unchanged:
            self.wfile.write(body)

    def _read_json_body(self) -> Any:
        """Read and parse the request's JSON body, capped at MAX_BODY so a
        client-controlled Content-Length can't force an unbounded read. Raises a
        RequestBodyRejected with a safe reason bucket for invalid framing or
        content; callers that want a default instead of propagating wrap it."""
        # An HTML form can only ever send text/plain, urlencoded or multipart,
        # so insisting on application/json is what makes cross-site form posts
        # impossible regardless of the Origin check -- see the guard comment at
        # the top of this file. Every in-tree client already sets it.
        declared_length = self.headers.get("Content-Length")
        if declared_length is None or not declared_length.strip():
            raise RequestBodyRejected("missing_length")
        try:
            length = int(declared_length)
        except ValueError as error:
            raise RequestBodyRejected("invalid_length") from error
        if length <= 0:
            raise RequestBodyRejected("invalid_length")
        if length > MAX_BODY:
            raise RequestBodyRejected("too_large")
        media_type = (self.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
        if media_type != "application/json":
            # Before the body is in memory. A small one is still taken off the socket, so
            # that the answer gets through: see REFUSED_BODY_DISCARD_LIMIT.
            self._discard_unread_body()
            self._request_body_read = True
            raise RequestBodyRejected("content_type")
        self._json_body = True
        body = self.read_request_body(length)
        try:
            decoded = body.decode("utf-8")
        except UnicodeDecodeError as error:
            raise RequestBodyRejected("utf8") from error
        del body  # not beside the text and the document made of it
        try:
            return json.loads(decoded)
        except (ValueError, RecursionError) as error:
            # Not only JSONDecodeError: an integer of more than 4300 digits is a plain
            # ValueError from json.loads, and since T-538 a plain one answers 500. Nesting
            # deeper than the parser goes is a RecursionError (S268-101).
            raise RequestBodyRejected("json") from error

    def reject_foreign_request(self) -> bool:
        """True -- with a 403 already written -- when this request's Host or
        Origin says it did not come from the app itself.

        Bound to loopback, Host and Origin must both be loopback. Behind a proxy
        the proxy owns Host and OIDC owns access, so only one check remains: with
        QUILTOR_PUBLIC_URL set, a write (anything but GET and HEAD) that carries an
        Origin must carry exactly the public URL's scheme, host and port, with the
        default port normalised; `null` is refused. A write without an Origin passes
        where one person owns the server (curl and the CLI send none) and is refused
        where accounts do (T-713); every read passes. Without QUILTOR_PUBLIC_URL there is nothing to
        compare with and the proxied case stays a no-op."""
        if not self.application.bound_to_loopback:
            return self._reject_foreign_public_origin()

        host = authority_host(self.headers.get("Host", ""))
        if host and host not in LOOPBACK_HOSTS:
            self._refuse_unread(403, "request.untrusted_host")
            return True

        origin = (self.headers.get("Origin") or "").strip()
        # "null" is what a sandboxed iframe or a file:// page sends; it is never
        # us, so it gets refused alongside any other foreign origin.
        if origin and (
            origin == "null" or authority_host(urlparse(origin).netloc) not in LOOPBACK_HOSTS
        ):
            return self._refuse_untrusted_origin()
        return False

    def _reject_foreign_public_origin(self) -> bool:
        """The proxied deployment's half of reject_foreign_request."""
        public_origin = _origin_of(self.application.public_url, allow_path=True)
        if public_origin is None or self.command in {"GET", "HEAD"}:
            return False
        origin = (self.headers.get("Origin") or "").strip()
        if not origin:
            # Every browser names its origin on a write. A hosted server has no other
            # writer, so one without it is refused there (T-713, D-711).
            return self.application.identity.multi_user and self._refuse_untrusted_origin()
        if origin == "null" or _origin_of(origin, allow_path=False) != public_origin:
            if self._is_own_render_request(origin):
                return False
            return self._refuse_untrusted_origin()
        return False

    def _is_own_render_request(self, origin: str) -> bool:
        """The PDF render's own page, writing from the loopback origin book_pdf sent it to.

        Not an exception for loopback: the origin must be exactly the render URL's
        `http://127.0.0.1:<this port>` *and* the request must carry a session that a
        one-shot render token redeemed into (T-370). A browser elsewhere has neither."""
        port = cast(tuple[str, int], self.server.server_address)[1]
        render_origin = f"http://127.0.0.1:{port}"
        if _origin_of(origin, allow_path=False) != _origin_of(render_origin, allow_path=False):
            return False
        return self.application.identity.is_render_session(self.get_cookie(SESSION_COOKIE))

    def _refuse_untrusted_origin(self) -> bool:
        """Answer 403 `request.untrusted_origin` without waiting for the body (D-38, D-836)."""
        self._refuse_unread(403, "request.untrusted_origin")
        return True

    def read_request_body(self, length: int) -> bytes:
        """Read the request body. Every route that reads it goes through here, so
        the dispatcher knows afterwards whether a refusal left it unread."""
        self._request_body_read = True
        deadline = time.monotonic() + body_read_seconds(length)
        holds = [self._body_hold if length > UNCOUNTED_BODY_BYTES else None]
        holds.append(self._json_hold if self._json_body else None)
        # Not a list of chunks to join, which would hold the body twice.
        body = io.BytesIO()
        remaining = length
        try:
            while remaining > 0:
                # The socket's own timeout (set in parse_request) bounds each recv; this
                # check between reads bounds the sum.
                if time.monotonic() > deadline:
                    raise TimeoutError("body deadline")
                chunk = self.rfile.read1(min(remaining, 1024 * 1024))
                if not chunk:
                    break
                remaining -= len(chunk)
                if not all(hold.add(len(chunk)) for hold in holds if hold is not None):
                    # The traceback holds this frame while the rest is thrown away.
                    body.close()
                    del chunk
                    raise BodyBudgetExceeded(remaining)
                body.write(chunk)
        except TimeoutError as error:
            self.close_connection = True
            raise RequestBodyRejected("timeout") from error
        return body.getvalue()

    def _content_length(self) -> int:
        """The declared length of the body; 0 where there is none or it is not a number."""
        try:
            return max(0, int((self.headers.get("Content-Length") or "").strip()))
        except ValueError:
            return 0

    def _discard_unread_body(
        self,
        limit: int = REFUSED_BODY_DISCARD_LIMIT,
        seconds: float | None = None,
        unread: int | None = None,
    ) -> None:
        """Read and drop a small body that no route has read, so the close does not
        reset the connection; see REFUSED_BODY_DISCARD_LIMIT. Anything unbounded,
        invalid or slow is left unread. Called for refusals before a route runs, and
        after a route that answered or raised without reading the body -- only when
        `_request_body_read` is still false, since a read body is gone from the socket
        and waiting for it again would stall until the deadline."""
        if self.headers.get("Transfer-Encoding"):
            return
        length = self._content_length() if unread is None else unread
        if length <= 0 or length > limit:
            return
        # One deadline for the whole body: a timeout per recv would let a client that
        # trickles a byte now and then hold this thread for as long as it likes.
        deadline = time.monotonic() + (
            REFUSED_BODY_DISCARD_TIMEOUT_SECONDS if seconds is None else seconds
        )
        remaining = length
        try:
            while remaining > 0:
                rest = deadline - time.monotonic()
                if rest <= 0:
                    return
                self.connection.settimeout(rest)
                chunk = self.rfile.read1(min(remaining, 64 * 1024))
                if not chunk:
                    return
                remaining -= len(chunk)
        except OSError:
            pass

    def end_headers(self) -> None:
        try:
            # Every HTML answer carries the policy, whichever path wrote it: the client,
            # the backup callback page, an error page. So does the script of the model's
            # worker (T-287). No other static asset and no JSON (T-61).
            policy = getattr(self.application, "content_security_policy", None)
            html = is_html(getattr(self, "_content_type", ""))
            if policy is not None and (html or self._under_policy):
                self.send_header(*policy)
            # Never in a frame of another site, whatever the CSP mode (S269-2, D-198): a
            # report-only frame-ancestors blocks nothing, and a page on any site could
            # otherwise frame the local server and steer the author's clicks.
            if html:
                self.send_header("X-Frame-Options", "DENY")
            # Only on a file that is actually being sent: an error page or a redirect
            # must not be remembered as if it were the asset.
            cache_control = getattr(self, "_static_cache_control", None)
            cookies = getattr(self, "_pending_cookies", None) or []
            if cache_control is not None and self._response_status in (200, 304):
                if cookies:
                    # The file is the same for everyone, its session cookie is not: a shared
                    # cache must not keep this answer for the next reader (T-384).
                    cache_control = f"private, {cache_control.removeprefix('public, ')}"
                self.send_header("Cache-Control", cache_control)
            # Any Set-Cookie headers queued by the auth routes ride along on whatever
            # response actually gets sent (send_json/send_pdf/redirect/static fallback).
            for key, value in cookies:
                self.send_header(key, value)
            # On every answer, whichever path wrote it, so the id a user reports can
            # always be found in the log -- even for a redirect or a static file.
            request = log_schema.current_request.get()
            if request is not None and self._response_status >= 200:
                self.send_header(REQUEST_ID_HEADER, request.request_id)
            # A 100 Continue is its own header block and send_response_only() does not
            # set _response_status. Do not advertise a close until the final response.
            if (
                self.close_connection
                and self._response_status >= 200
                and not getattr(self, "_sent_connection_header", False)
            ):
                self.send_header("Connection", "close")
            super().end_headers()
        finally:
            self._sent_connection_header = False

    def log_message(self, format, *args):
        pass  # Suppress default noise; meaningful operations are logged explicitly.

    # ---------- Auth helpers ----------

    def get_cookie(self, name: str) -> str | None:
        prefixed = self._host_cookie_name(name)
        if prefixed is None:
            return self._cookie_value(name)
        value = self._cookie_value(prefixed)
        if value is not None or name != SESSION_COOKIE:
            return value
        # The PDF render's own session keeps the plain name: its page is on the loopback
        # address, not on the public one. No other session counts under it (T-713).
        plain = self._cookie_value(name)
        return plain if self.application.identity.is_render_session(plain) else None

    def _host_cookie_name(self, name: str) -> str | None:
        """`__Host-` and the name, for the session and the login-state cookie of a hosted
        server on HTTPS: the browser then takes one only with Secure, from this very host and
        for the whole of it, so no neighbouring subdomain can set one (T-713, D-711).
        None: the name stays."""
        hosted = self.application.identity.multi_user and self.cookie_secure()
        prefixable = name in (SESSION_COOKIE, LOGIN_STATE_COOKIE)
        return f"__Host-{name}" if prefixable and hosted else None

    def _cookie_value(self, name: str) -> str | None:
        # A browser ends a cookie at ";" only. A reader that also ends one at a space, as
        # SimpleCookie does, takes a second cookie out of a neighbour's value (T-713).
        found = None
        for part in (self.headers.get("Cookie") or "").split(";"):
            key, separator, value = part.partition("=")
            # Not strip(): it also removes \x85 and \xa0, which a browser keeps in a name.
            if separator and key.strip(" \t") == name:
                # The last one: ours has Path=/, and a browser lists longer paths before it.
                found = value.strip(" \t")
        return found

    def server_bound_to_loopback(self) -> bool:
        """Whether this process listens on loopback only.

        A handler method purely so the identity module can ask without importing
        this host. The handler is the one object
        both sides already share, so it carries the answer across.
        """
        return self.application.bound_to_loopback

    def cookie_secure(self) -> bool:
        if (
            self.application.public_url
            and urlparse(self.application.public_url).scheme.lower() == "https"
        ):
            return True
        override = os.environ.get("QUILTOR_COOKIE_SECURE", "auto")
        if override == "1":
            return True
        if override == "0":
            return False
        return False

    def cookie_header(self, name: str, value: str, max_age: int | None) -> tuple[str, str]:
        prefixed = self._host_cookie_name(name)
        if prefixed is not None and not self.application.identity.is_render_session(value):
            name = prefixed
        morsel = http.cookies.SimpleCookie()
        morsel[name] = value
        morsel[name]["path"] = "/"
        morsel[name]["httponly"] = True
        morsel[name]["samesite"] = "Lax"
        if self.cookie_secure():
            morsel[name]["secure"] = True
        if max_age is not None:
            morsel[name]["max-age"] = max_age
        return ("Set-Cookie", morsel.output(header="").strip())

    def public_base_url(self) -> str:
        if self.application.public_url:
            return self.application.public_url
        scheme = "https" if self.cookie_secure() else "http"
        host = self.headers.get("Host", "localhost")
        return f"{scheme}://{host}"

    def send_redirect(self, location: str) -> None:
        self.send_response(302)
        self.send_header("Location", location)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def accepted_login_language(self) -> str:
        """The first of the login languages that Accept-Language names; German otherwise."""
        for part in (self.headers.get("Accept-Language") or "").split(","):
            primary = part.split(";", 1)[0].strip().lower().split("-", 1)[0]
            if primary in LOGIN_UI_LOCALES:
                return primary
        return "de"

    def send_login_unavailable(self, language: str, *, status: int = 503) -> None:
        """A readable page: the browser is on /login with nothing else to show."""
        title, message, retry = LOGIN_UNAVAILABLE_PAGES[language]
        body = (
            f'<!doctype html><html lang="{language}"><head><meta charset="utf-8">'
            '<meta name="viewport" content="width=device-width, initial-scale=1">'
            f"<title>{title}</title></head>"
            '<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:20vh auto;'
            'padding:0 1rem;line-height:1.5">'
            f'<h1 style="font-size:1.25rem">{title}</h1><p>{message}</p>'
            f'<p><a href="/login?ui_locales={language}">{retry}</a></p></body></html>'
        ).encode()
        self.send_response(status)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        if status == 503:
            self.send_header("Retry-After", "5")
        self.end_headers()
        self.wfile.write(body)

    def login_client_address(self) -> str:
        """The address a login start, or a request, is counted under; "" when it cannot be
        told (S268-2, T-691).

        Behind a trusted proxy that is the last X-Forwarded-For entry (the one the proxy
        appended). Without QUILTOR_TRUSTED_PROXIES the server cannot know whether a proxy
        stands in front, so nothing is trusted and no per-client limit applies. This is the
        only place X-Forwarded-For is read."""
        trusted = self.application.trusted_proxies
        if not trusted:
            return ""
        try:
            direct = ipaddress.ip_address(str(self.client_address[0]).split("%", 1)[0])
        except ValueError:
            return ""
        if str(direct) not in trusted:
            return _client_key(direct)
        forwarded = ",".join(self.headers.get_all("X-Forwarded-For") or [])
        try:
            return _client_key(ipaddress.ip_address(forwarded.rsplit(",", 1)[-1].strip()))
        except ValueError:
            return ""

    def handle_login(self) -> None:
        redirect_uri = f"{self.public_base_url()}/auth/callback"
        # The client names its interface language so the provider's pages -- and
        # the mails of an account registered there -- use it. Only the languages
        # the realm offers pass; anything else is dropped, never forwarded.
        query = parse_qs(urlparse(self.path).query)
        requested = (query.get("ui_locales") or [""])[0]
        ui_locale = login_ui_locale(requested)
        try:
            authorize_url, state = self.application.identity.auth.start_login(
                redirect_uri,
                ui_locales=ui_locale,
                client=self.login_client_address(),
                restarted="restart" in query,
            )
        except (ProviderUnavailable, ProviderAnswerInvalid) as exc:
            self.application.observability.logger.event(
                "warning", "identity.login_unavailable", error_type=type(exc).__name__
            )
            return self.send_login_unavailable(
                ui_locale or self.accepted_login_language(),
                # A provider that answers nonsense is its fault, and waiting does not help (T-538).
                status=502 if isinstance(exc, ProviderAnswerInvalid) else 503,
            )
        self._pending_cookies.append(self.cookie_header(LOGIN_STATE_COOKIE, state, max_age=600))
        return self.send_redirect(authorize_url)

    def handle_auth_callback(self) -> None:
        # Every failure below sends the browser back to "/" with a reason code
        # instead of a bare JSON error: the frontend has nothing to render a
        # JSON blob into at this point (no world is open, often no session),
        # but it can always show its own sign-in screen again, this time with
        # an explanation. See packages/client/src/modules/identity/SignInGate.tsx, which reads
        # ?authError= off the URL.
        q = parse_qs(urlparse(self.path).query)
        if (q.get("error") or [""])[0]:
            return self.send_redirect("/?authError=provider")
        code = (q.get("code") or [""])[0]
        state = (q.get("state") or [""])[0]
        cookie_state = self.get_cookie(LOGIN_STATE_COOKIE)
        # A login under way while the server was updated has no cookie under the prefixed
        # name: start it again. Once only, or a browser that keeps no cookie would loop.
        if (
            code
            and state
            and state.isascii()
            and not cookie_state
            and self._host_cookie_name(LOGIN_STATE_COOKIE) is not None
            and not self.application.identity.auth.login_was_restarted(state)
        ):
            return self.send_redirect("/login?restart=1")
        if (
            not code
            or not state
            or not cookie_state
            # Ours are ASCII; compare_digest raises TypeError for any other text.
            or not state.isascii()
            or not cookie_state.isascii()
            or not hmac.compare_digest(state, cookie_state)
        ):
            return self.send_redirect("/?authError=state")
        pending = self.application.identity.auth.consume_pending_login(state)
        if pending is None:
            return self.send_redirect("/?authError=expired")
        try:
            tokens = self.application.identity.auth.exchange_code(
                code, pending["verifier"], pending["redirect_uri"]
            )
            claims = self.application.identity.auth.verify_id_token(
                tokens["id_token"], pending["nonce"]
            )
        except Exception as exc:  # noqa: BLE001 - any token exchange failure is logged and redirects with an error
            self.application.observability.logger.event(
                "warning",
                "identity.token_exchange_failed",
                error_type=type(exc).__name__,
            )
            return self.send_redirect("/?authError=exchange")
        # Refused before a session exists: creating one may end the account's oldest (T-638).
        try:
            self.application.identity.auth.check_token_answer(tokens)
        except (ValueError, OverflowError) as exc:
            self.application.observability.logger.event(
                "warning",
                "identity.token_exchange_failed",
                error_type=type(exc).__name__,
            )
            return self.send_redirect("/?authError=exchange")
        try:
            session_id = self.application.identity.auth.create_session(
                str(claims.get("sub", "")),
                str(claims.get("email", "")),
                str(claims.get("name") or claims.get("preferred_username") or ""),
            )
        except RuntimeError:
            # The session store is full of other accounts' sessions: ask the author to
            # try again shortly rather than answer 500 (S268-3).
            self.application.observability.logger.event(
                "warning", "identity.login_unavailable", error_type="RuntimeError"
            )
            return self.send_login_unavailable(self.accepted_login_language())
        # Keep two of the provider's tokens on the session: the refresh token renews
        # it, the ID token ends it at the provider. The access token is not kept.
        # Set here rather than passed into the session's creation.
        # The injected identity gateway owns the session store; whether provider
        # tokens are worth keeping is this host's judgement, not the store's.
        # Nobody else can reach the session yet; its cookie goes out below.
        session = self.application.identity.auth.get_session(session_id)
        if session is not None:
            try:
                session = self.application.identity.auth.store_session_tokens(
                    session.session_id,
                    tokens,
                    verified_id_token=str(tokens["id_token"]),
                    verified_claims=claims,
                )
            except Exception:
                # A defect stays one (500, http.unhandled), but the browser gets no cookie,
                # so the session must not outlive this request.
                self.application.identity.auth.destroy_session(session_id)
                raise
        if session is not None and not session.roles:
            # Roles come only from the flat `roles` claim of the ID token. Without
            # it every account looks unentitled, so say so once per login. The fix
            # is to assign the client scope `quiltor-roles` to the client;
            # roles_claim_present tells that case apart from an account that
            # simply has no roles.
            self.application.observability.logger.event(
                "warning",
                "identity.login_without_roles",
                sub=session.sub,
                roles_claim_present="roles" in claims,
            )
        self._pending_cookies.append(
            self.cookie_header(
                SESSION_COOKIE,
                session_id,
                max_age=self.application.identity.auth.session_ttl,
            )
        )
        self._pending_cookies.append(self.cookie_header(LOGIN_STATE_COOKIE, "", max_age=0))
        return self.send_redirect("/")

    def handle_logout(self) -> None:
        session_id = self.get_cookie(SESSION_COOKIE)
        # The session ends first, whatever the provider's discovery takes. A repeated request
        # with the same cookie -- its first answer was lost -- gets the same hint (F-425-3).
        id_token_hint = self.application.identity.auth.sign_out(session_id)
        logout_url = (
            self.application.identity.auth.end_session_url(
                id_token_hint=id_token_hint,
                post_logout_redirect_uri=(
                    f"{self.application.public_url}/" if self.application.public_url else None
                ),
            )
            if self.application.identity.multi_user
            else None
        )
        self._pending_cookies.append(self.cookie_header(SESSION_COOKIE, "", max_age=0))
        self._pending_cookies.append(self.cookie_header(LOGIN_STATE_COOKIE, "", max_age=0))
        return self.send_json({"ok": True, "logoutUrl": logout_url or ""})

    def log_rejection(self, event: str, **fields: Any) -> None:
        """A route's refusal, as a WARNING line in the current request's context."""
        self.application.observability.logger.event("warning", event, **fields)

    @property
    def render_world(self) -> str | None:
        return self._render_world

    def refuse_foreign_render_world(self, world_id: str) -> bool:
        """Answer 403 where a render session names another world than the one it renders."""
        if self._render_world is None or world_id == self._render_world:
            return False
        self.send_api_error(403, error_code="auth.render_session", retryable=False)
        return True

    def _resolve_world_or_respond(self, session, world_id: str) -> WebWorldContext | None:
        reason: str
        self.names_world(world_id)
        if self.refuse_foreign_render_world(world_id):
            return None
        try:
            # Under the lock every removal of this world's files takes: opening migrates and so
            # creates a database that is missing, and a preview discarded in between came back
            # as a real, listed world (T-501). Never under app.lock (WebApplication.lock): the lock order.
            # Shared across processes: a lookup in one never waits for one in another (T-536).
            with self.application.world_lifecycle.looking_up(world_id):
                world = self.application.resolve_world(session, world_id)
        except RequestInvalid as exc:
            # An id of the wrong form. Any other ValueError while opening is a defect and
            # goes to the dispatcher, which logs it (T-538).
            reason = "invalid"
            self.send_exception(exc)
        except PermissionError as exc:
            reason = "forbidden" if http_errors.is_own_refusal(exc) else "storage"
            self.send_exception(exc)
        except FileNotFoundError as exc:
            # A share that is gone reads as a missing file, but names itself by its Win32
            # code: the disk's state, not a world that is gone (F-547-6).
            reason = "storage" if is_drive_gone(exc) else "not_found"
            self.send_exception(exc)
        except OSError as exc:
            if exc.errno != errno.EBUSY and not is_drive_gone(exc):
                raise
            # There, but another program holds its file (T-522), or its drive is gone (T-547).
            reason = "storage"
            self.send_exception(exc)
        else:
            self._acts_on_world = True
            # Only now is this the world the request acts on; a world the query or the
            # body merely names never reaches the context.
            request = log_schema.current_request.get()
            if request is not None:
                request.world_id = world_id
            return world
        valid = log_schema.FIELD_RULES["world_id"](world_id) is not None
        self.log_rejection(
            "world.resolve_failed",
            reason=reason,
            world_id=world_id if valid else None,
            world_id_invalid=None if valid else True,
        )
        return None

    def world_from_body(self, session, payload) -> "WebWorldContext | None":
        """The world named by the body's `worldId`. None means the answer has
        already been written. Separate from registration.world because the id
        only exists here once the body has been read -- five save routes carry
        it there instead of in the query string, and they all resolve it the
        same way. A payload that is not an object resolves like an empty id: a
        400, which is what a request naming no world deserves.
        """
        world_id = str(payload.get("worldId", "")) if isinstance(payload, dict) else ""
        return self._resolve_world_or_respond(session, world_id)

    # ---------- Dispatch ----------
    #
    # The routes themselves live in src/quiltor/delivery/http/routes/, grouped by subject.
    # What stays here is the order they depend on and must not lose: the
    # cross-origin guard first, then the identity resolving the session
    # (including a render token or a `?token=` redeeming into one), then the
    # gate for requests that resolved to nobody, then -- only for routes that
    # asked for it -- resolving the caller's world.

    def send_head(self):
        """A text file of the built client, gzipped where the client takes it (T-332).

        GET and HEAD both come through here; everything else is left to the base class.
        """
        translated = self.translate_path(self.path)
        if not is_file_name(translated):
            self.send_error(404, "File not found")
            return None
        target = Path(translated)
        slash = self.path.split("?", 1)[0].endswith("/")
        # "/" is index.html by now. Another spelling of a directory would be served by the base
        # class, whose 304 names no type and so would send no policy.
        if slash and os.path.isdir(translated):
            self.send_error(404, "File not found")
            return None
        if (
            target.suffix.lower() not in static_compression.COMPRESSIBLE
            or slash
            # False, not an error, for a name the file system refuses; the base answers 404.
            or not os.path.isfile(translated)
        ):
            return super().send_head()
        # A range counts bytes of the file as it is. The desktop's own window reads over
        # loopback, where gzip saves nothing and costs time at every start.
        plain = "Range" in self.headers or self.application.operation_profile == DESKTOP
        accept = "" if plain else self.headers.get("Accept-Encoding", "")
        # A page and the model's worker carry the policy, so their tag changes with it and a 304
        # sends it too: a browser holding one must not keep the policy of an earlier start (T-287).
        page = is_html(self.guess_type(translated))
        bound = page or MODEL_WORKER.search(target.as_posix()) is not None
        policy = getattr(self.application, "content_security_policy", None) if bound else None
        salt = "" if policy is None else "-" + sha256(":".join(policy).encode()).hexdigest()[:8]
        file = None
        try:
            answer = COMPRESSED.representation(
                target, accept, partial(self._holds, dated=not bound), salt
            )
            if answer.unchanged:
                length = 0
            elif answer.body is not None:
                file, length = io.BytesIO(answer.body), len(answer.body)
            else:
                file = target.open("rb")  # streamed in pieces, as the base class does
                length = os.fstat(file.fileno()).st_size
        except OSError:
            if file is not None:
                file.close()
            return super().send_head()
        self.send_response(304 if answer.unchanged else 200)
        self._under_policy = bound
        if answer.unchanged and page:
            self._content_type = "text/html"  # not sent; end_headers adds the page's headers
        if not answer.unchanged:
            self.send_header("Content-Type", self.guess_type(translated))
            self.send_header("Content-Length", str(length))
            if answer.encoding:
                self.send_header("Content-Encoding", answer.encoding)
        self.send_header("Vary", "Accept-Encoding")
        self.send_header("ETag", answer.etag)
        self.send_header("Last-Modified", self.date_time_string(int(answer.modified)))
        self.end_headers()
        return file

    def list_directory(self, path):
        """No index of a directory: the client names every file it needs (S268-107)."""
        self.send_error(404)

    def _holds(self, etag: str, modified: float, *, dated: bool) -> bool:
        """Whether the client has this answer; `dated` False where the file's time cannot say."""
        tags = self.headers.get("If-None-Match")
        if tags is not None:
            return static_compression.matches(tags, etag)
        if not dated:
            return False
        try:
            since = parsedate_to_datetime(self.headers.get("If-Modified-Since", ""))
        except (TypeError, IndexError, OverflowError, ValueError):
            return False
        return since.tzinfo is not None and int(modified) <= since.timestamp()

    def serve_client(self) -> None:
        """Hand the request to SimpleHTTPRequestHandler, which serves the built
        Vite client out of dist/. The fallback for anything not an API route."""
        if self.path.split("?")[0] == "/":
            self.path = "/index.html"
        self._static_cache_control = static_cache_control(unquote(self.path.split("?", 1)[0]))
        try:
            if self.command == "HEAD":
                super().do_HEAD()
            else:
                super().do_GET()
        finally:
            self._static_cache_control = None

    def _dispatch(self, table: dict, *, on_miss) -> None:
        started = time.monotonic()
        self._response_status = 0
        self._error_code = None
        self._bytes_out = 0
        self._request_body_read = False
        self._body_hold: Hold | None = None
        self._json_hold: Hold | None = None
        self._json_body = False
        self._acts_on_world = False
        self._world_id = ""
        self._render_world = None
        self._client_gone_type = ""
        requested_path = self.path.split("?", 1)[0]
        # From the registry or a fixed bucket, never from the path itself: a path is
        # whatever the client sent.
        route = (
            requested_path
            if requested_path in table
            else ("unmatched_api" if requested_path.startswith("/api/") else "client_asset")
        )
        request_id, request_id_rejected = log_schema.accept_request_id(
            self.headers.get(REQUEST_ID_HEADER)
        )
        context = log_schema.RequestContext(
            request_id=request_id,
            method=log_schema.method_bucket(self.command),
            route=route,
        )
        logger = self.application.observability.logger
        with log_schema.request_scope(context):
            try:
                self._dispatch_request(table, on_miss=on_miss)
            except Exception as exc:
                if not self._request_body_read:
                    # A handler that raises before reading (an invalid upload type, a
                    # conflict, a crash) leaves the body in the socket like a plain
                    # refusal does; drained before the 4xx or 500 below goes out.
                    self._discard_unread_body()
                self.application.observability.metrics.increment(
                    "http_requests_total",
                    method=self.command,
                    route=route,
                    outcome="failure",
                    error_type=type(exc).__name__,
                )
                if _client_gone(exc):
                    # The browser walked away mid-request (D-F-R2-4): nobody is left to
                    # answer and nothing failed here, so no http.unhandled line.
                    setattr(exc, _LOGGED_ATTR, True)
                    if self._response_status:
                        raise
                    self.close_connection = True
                    return
                fields: dict[str, Any] = {
                    "method": context.method,
                    "route": route,
                    "status": self._response_status or None,
                    "error_type": type(exc).__name__,
                    "message": _exception_text(exc) or None,
                    "traceback": _safe_traceback(exc),
                }
                if isinstance(exc, RequestBodyRejected):
                    fields["reason"] = exc.reason
                    fields["transfer_encoding_present"] = (
                        self.headers.get("Transfer-Encoding") is not None
                    )
                if (
                    isinstance(exc, ApplicationError)
                    # A body the parser refused keeps its line with the reason (T-538).
                    and not isinstance(exc, RequestBodyRejected)
                    and not self._response_status
                    and http_errors.from_exception(exc).status < 500
                ):
                    # An expected refusal (a conflict, a missing or foreign resource):
                    # http.error carries its code, and it is no server failure. A 5xx
                    # application error wraps a failure and keeps its traceback.
                    self.send_exception(exc)
                    return
                if http_errors.is_own_refusal(exc) and not self._response_status:
                    # Quiltor's own "you may not" (a world of another account, T-545): an
                    # expected refusal like the one above, answered 403 and logged as
                    # http.error. A refusal of the operating system carries an errno and
                    # stays a failure.
                    self.send_exception(exc)
                    return
                if isinstance(exc, ProcessLockTimeout) and not self._response_status:
                    # Another Quiltor process is at work on this world (T-536): a state to
                    # wait out, answered 503 like a file another program holds, no failure.
                    self.log_rejection(
                        "world.command_held",
                        operation="across_processes",
                        world_id=self._world_id or None,
                    )
                    self.send_exception(exc)
                    return
                if not self._response_status and http_errors.is_storage_state(
                    exc, http_errors.from_exception(exc)
                ):
                    # A full, read-only, held or unreachable disk: a state of the machine,
                    # answered 503 and logged as storage.failed, no defect (T-547, D-674).
                    self.send_exception(exc)
                    return
                logger.event("error", "http.unhandled", **fields)
                if self._response_status:
                    # Logged here, with the request's id; Server.handle_error must not
                    # write the same failure a second time without it.
                    setattr(exc, _LOGGED_ATTR, True)
                    raise
                setattr(exc, _LOGGED_ATTR, True)
                self.send_exception(exc)
            else:
                if self._client_gone_type:
                    # A route caught the walked-away browser and handed it to
                    # send_exception: counted like the same error raised (F-R2-4-3).
                    self.application.observability.metrics.increment(
                        "http_requests_total",
                        method=self.command,
                        route=route,
                        outcome="failure",
                        error_type=self._client_gone_type,
                    )
                else:
                    self.application.observability.metrics.increment(
                        "http_requests_total",
                        method=self.command,
                        route=route,
                        outcome=("failure" if self._response_status >= 400 else "success"),
                        status=str(self._response_status),
                    )
            finally:
                elapsed = time.monotonic() - started
                self.application.observability.metrics.observe(
                    "http_request_duration_seconds",
                    elapsed,
                    method=self.command,
                    route=route,
                )
                self._log_request(context, requested_path, elapsed, request_id_rejected)

    def _log_request(
        self,
        context: log_schema.RequestContext,
        requested_path: str,
        elapsed: float,
        request_id_rejected: bool,
    ) -> None:
        logger = self.application.observability.logger
        status = self._response_status
        who = {"sub": context.sub, "world_id": context.world_id}
        if status >= 400 and (requested_path.startswith("/api/") or self._error_code):
            logger.event(
                "error" if status >= 500 else "warning",
                "http.error",
                method=context.method,
                route=context.route,
                status=status,
                code=self._error_code,
                **who,
            )
        quiet = context.route == "client_asset" or context.route in log_schema.QUIET_ROUTES
        logger.event(
            "debug" if quiet else "info",
            "http.access",
            method=context.method,
            route=context.route,
            status=status,
            duration_ms=round(elapsed * 1000),
            bytes_in=self._content_length(),
            bytes_out=self._bytes_out,
            request_id_rejected=True if request_id_rejected else None,
            **who,
        )

    def _discard_after_refusal(self) -> None:
        """For an answer already sent that closes the connection: drop what has arrived of
        the body, but wait for nothing, so the thread is free again at once."""
        self._discard_unread_body(seconds=REFUSED_SHARE_DISCARD_SECONDS)
        self._request_body_read = True

    def _announces_body(self) -> bool:
        if self.headers.get("Transfer-Encoding") is not None:
            return True
        return (self.headers.get("Content-Length") or "0").strip() != "0"

    def _refuse_unread(self, status: int, code: str) -> None:
        """A refusal that waits for nothing: answered, what has arrived dropped, and closed."""
        self.send_json(
            http_errors.for_status(status, code=code, retryable=False).payload(),
            status,
            headers={"Connection": "close"},
        )
        self._discard_after_refusal()

    def _refuse_busy(self) -> None:
        """503 `server.busy` and the end of the connection, which would keep its thread while
        it waits for a next request: the same request is welcome in a moment."""
        self.send_json(
            http_errors.for_status(503, code="server.busy", retryable=True).payload(),
            503,
            headers={"Retry-After": SERVER_BUSY_RETRY_AFTER_SECONDS, "Connection": "close"},
        )

    def _dispatch_request(self, table: dict, *, on_miss) -> None:
        # Before anything else, and before the identity is consulted: a request
        # from a foreign Host or Origin is refused outright, so a cross-site
        # page never gets as far as borrowing the local user's session.
        self._pending_cookies = []
        # Both are per-request state on an object that http.server may reuse for
        # a second request on the same connection; cleared together so a bounce
        # can never leak into the request after it.
        setattr(self, identity.REDIRECT_ATTR, None)
        if self.reject_foreign_request():
            return
        path = self.path.split("?")[0]
        try:
            query = parse_qs(urlparse(self.path).query)
        except ValueError:
            # A target nobody can read, such as a broken IPv6 host in absolute form.
            return self._refuse_unread(400, "request.invalid")
        if path in _RESERVED_PATHS and self._announces_body():
            # None of these takes a body, and none of them waits for one.
            return self._refuse_unread(400, "request.invalid")
        registration = table.get(path)
        if (
            registration is not None
            and registration.auth_only
            and not self.application.identity.multi_user
        ):
            registration = None  # nothing to choose between when there is one user

        # _pending_cookies must already exist here: resolving queues the session
        # cookie onto this very response.
        identities = self.application.identity
        shared = identities.multi_user
        renews = self.command != "HEAD" and not (registration and registration.passive)
        if self.command == "HEAD":
            resolve = identities.resolve_unspent
        elif shared or not renews:
            # A hosted session is renewed below, once the request is counted.
            resolve = identities.resolve_passive
        else:
            resolve = identities.resolve
        session = resolve(self)
        _note_session(session)
        httpd = cast(Server, self.server)
        route = (table, registration, path, query, on_miss)
        if shared and session is None:
            if path in _RESERVED_PATHS:
                with httpd.reserve.held(self.login_client_address()) as reserved:
                    if reserved:
                        return self._dispatch_session(None, "", *route)
            share = httpd.anonymous_requests.held("anonymous")
        else:
            share = httpd.account_requests.held(session.sub if shared and session else "")
        with share as admitted:
            if not admitted:
                self._refuse_busy()
                return self._discard_after_refusal()
            account = session.sub if shared and session is not None else ""
            try:
                if shared and renews and session is not None:
                    # The provider may take long: inside the account's share (F-691s4-4).
                    session = identities.renewed(session)
                self._dispatch_session(session, account, *route)
            except Exception:
                # A failure before the body was read waits for it here, still counted: a share
                # is given back when the thread is free (D-842).
                if not self._request_body_read:
                    self._discard_unread_body()
                    self._request_body_read = True
                raise

    def _dispatch_session(
        self, session, account: str, table: dict, registration, path: str, query: dict, on_miss
    ) -> None:
        # Not from the request's cookie: the request that redeems the token has none yet.
        self._render_world = session.render_world if session else None
        redirect = getattr(self, identity.REDIRECT_ATTR, None)
        if redirect is not None:
            # A secret came in through the query string. The cookie above is
            # already queued and rides along on the 302 (end_headers sends
            # _pending_cookies), so the bounced request arrives logged in.
            self._discard_unread_body()
            return self.send_redirect(redirect)
        if session is None and not (registration and registration.anonymous):
            # Every answer below is given without a route reading the body.
            self._discard_unread_body()
            if path.startswith("/api/"):
                return self.send_api_error(401)
            if registration is None and self.application.identity.multi_user:
                # No API route, no session: this is the app shell itself
                # (index.html, its JS/CSS) rather than data -- let it load
                # unauthenticated so the app can render its own sign-in screen
                # (packages/client/src/modules/identity/SignInGate.tsx) instead of never getting
                # far enough to show anything at all. Data stays behind
                # /api/*, guarded above, unaffected by this.
                return on_miss()
            if self.application.identity.login_url:
                return self.send_redirect(self.application.identity.login_url)
            # No login page to send anyone to: the request simply is not this
            # machine's owner, and there is nothing they could do about it here.
            return self.send_api_error(403, error_code="auth.forbidden")

        if registration is None:
            self._discard_unread_body()
            return on_miss()

        if self.command == "HEAD":
            # Checked like the GET it stands for, but no route runs for its headers alone:
            # that would do the whole work, and for some routes change something.
            return self.send_api_error(404, error_code="route_not_found")

        if registration.operator_only and not self.application.installable:
            # Several people share a hosted server; what it runs is installed by its
            # operator (D-59). Refused before the world and before any body is read.
            self._discard_unread_body()
            # `path` is a key of the route table here, never the raw request URL.
            self.log_rejection("install.forbidden_hosted", route=path)
            return self.send_api_error(403, error_code="install.forbidden_hosted", retryable=False)

        if registration.device_sync and not self.application.syncable:
            # A hosted server is the shared storage for everyone on it, so syncing
            # with another device has no place there (D-61). Same form as above.
            self._discard_unread_body()
            self.log_rejection("sync.forbidden_hosted", route=path)
            return self.send_api_error(403, error_code="sync.forbidden_hosted", retryable=False)

        if self._render_world is not None and not api_routes.render_may(table, path):
            self._discard_unread_body()
            return self.send_api_error(403, error_code="auth.render_session", retryable=False)

        httpd = cast(Server, self.server)
        saving = table is api_routes.SAVE
        try:
            with (
                httpd.bodies.growing(account) as body,
                httpd.documents.growing(account) as parsed,
            ):
                if saving:
                    self._body_hold, self._json_hold = body, parsed
                self._ask_route(table, registration, session, path, query)
        except BodyBudgetExceeded as refused:
            # What this request held is free again while the rest of it is thrown away.
            self._refuse_busy()
            self._discard_unread_body(
                MAX_BODY_BYTES_PER_ACCOUNT,
                BUSY_BODY_DISCARD_TIMEOUT_SECONDS,
                unread=refused.unread,
            )

    def _ask_route(self, table: dict, registration, session, path: str, query: dict) -> None:
        request = api_routes.Request(path=path, query=query, session=session)
        if registration.world and table is api_routes.SAVE:
            # Announced before the world is looked up, so leaving a preview cannot remove
            # it under a save whose body is still arriving (T-430).
            world_id = (query.get("world") or [""])[0]
            with self.application.active_writes.writing(world_id):
                return self._run_route(registration, request, path, query)
        return self._run_route(registration, request, path, query)

    def _run_route(self, registration, request, path: str, query: dict[str, list[str]]) -> None:
        session = request.session
        if registration.world:
            # Resolved before the route runs, so a refusal here leaves the body unread.
            # The discard comes after the answer: it is the close that resets, and the
            # world has to be looked up before anyone knows there will be a refusal.
            request.world = self._resolve_world_or_respond(session, (query.get("world") or [""])[0])
            if request.world is None:
                self._discard_unread_body()
                return
        if path == RELAY_POLL_PATH:
            # Checked after the guards, so only a signed-in caller can occupy a slot.
            slots = cast(Server, self.server).relay_poll_slots
            if not slots.acquire(blocking=False):
                self._discard_unread_body()
                return self._refuse_busy()
            try:
                registration.handler(self, request, self.application.route_services(path))
            finally:
                slots.release()
        else:
            try:
                registration.handler(self, request, self.application.route_services(path))
            except sqlite3.Error as exc:
                # Only where the route acts on one world: other databases (the lexicon, the
                # assistant's jobs) can be broken too, and that is not the world's damage.
                if (
                    self._acts_on_world
                    and not path.startswith("/api/assistant")
                    and self.application.is_world_damage(exc)
                ):
                    world_id = getattr(log_schema.current_request.get(), "world_id", None)
                    if self.application.first_world_damage(world_id, "route"):
                        self.application.observability.logger.event(
                            "warning",
                            "world.damaged",
                            reason="route",
                            world_id=world_id,
                            error_type=type(exc).__name__,
                            sqlite_code=getattr(exc, "sqlite_errorcode", None),
                        )
                    raise WorldDamaged from exc
                raise
        if not self._request_body_read:
            # A route may refuse without reading the body (POST /api/backup/login in
            # multi-user mode answers 409 straight away). The connection closes after
            # every request with a body, so the same reset as above applies.
            self._discard_unread_body()

    def do_GET(self):
        def on_miss() -> None:
            if self.path.split("?", 1)[0].startswith("/api/"):
                return self.send_api_error(404, error_code="route_not_found")
            return self.serve_client()

        self._dispatch(api_routes.GET, on_miss=on_miss)

    # Through the same guards and into the same log as a GET (S268-8).
    do_HEAD = do_GET

    def _save(self):
        def on_miss() -> None:
            if self.path.split("?", 1)[0].startswith("/api/"):
                return self.send_api_error(404, error_code="route_not_found")
            return self.send_error(404)

        self._dispatch(api_routes.SAVE, on_miss=on_miss)

    do_PUT = _save
    do_POST = _save


class Server(socketserver.ThreadingTCPServer):
    # On Windows SO_REUSEADDR lets a second server bind a port that is already served.
    allow_reuse_address = os.name != "nt"
    daemon_threads = True

    # How many connections may wait before the operating system refuses the next one.
    #
    # socketserver defaults to five. A single page opens more than that: the sheet, its
    # fonts, a map's images and the API calls beside them all go out at once, and the
    # accepting thread falls behind for a moment. Linux then drops the SYN and the browser
    # retries; Windows refuses actively, and the caller sees "connection refused" from a
    # server that is running and still logging. That is exactly what happened in CI --
    # four tests, a dead port, and a server with nothing wrong with it.
    request_queue_size = 128

    # Set by request_stop, read by the serving loop.
    stop_requested = False

    def __init__(self, server_address, handler_class, application: WebApplication):
        self.application = application
        self._thread_slots = threading.BoundedSemaphore(MAX_HANDLER_THREADS)
        # The accepted requests that still hold one of those slots.
        self._slot_holders: set[object] = set()
        self.relay_poll_slots = threading.BoundedSemaphore(MAX_RELAY_POLL_THREADS)
        account = max(MIN_ACCOUNT_THREADS, MAX_HANDLER_THREADS // 4)
        anonymous = MAX_HANDLER_THREADS * 3 // 4 - account
        if MAX_HANDLER_THREADS < MIN_SHARED_THREADS:
            account = anonymous = MAX_HANDLER_THREADS
        self.anonymous_requests = Shares(anonymous)
        self.account_requests = Shares(account)
        self.reserve = Shares(RESERVED_THREADS_PER_ADDRESS, RESERVED_THREADS)
        self.documents = Shares(MAX_BODY)
        self.bodies = Shares(MAX_BODY_BYTES_PER_ACCOUNT, MAX_BODY_BYTES)
        self.answers = Shares(MAX_ANSWER_BYTES_PER_ACCOUNT, MAX_ANSWER_BYTES)
        # Connections with a thread and no whole request yet, and since when.
        self._waiting: dict[object, float] = {}
        self._waiting_lock = threading.Lock()
        super().__init__(server_address, handler_class)

    def server_bind(self) -> None:
        exclusive = getattr(socket, "SO_EXCLUSIVEADDRUSE", None)  # Windows only
        if exclusive is not None:
            # Nobody else binds this port either, an older Quiltor with SO_REUSEADDR included.
            self.socket.setsockopt(socket.SOL_SOCKET, exclusive, 1)
        super().server_bind()

    def request_stop(self, *_signal: object) -> None:
        """Ask the serving loop to end. Safe as a signal handler: it only sets a flag."""
        self.stop_requested = True

    def service_actions(self) -> None:
        # serve_forever calls this every round, between two requests and outside the
        # handling that logs an exception and serves on (T-451).
        if self.stop_requested:
            raise KeyboardInterrupt

    def waits_for_request(self, connection) -> None:
        with self._waiting_lock:
            self._waiting[connection] = time.monotonic()

    def request_arrived(self, connection) -> bool:
        """Whether the connection still has its thread, now that its request is complete."""
        with self._waiting_lock:
            return self._waiting.pop(connection, None) is not None

    def _slot_of_a_waiting_connection(self) -> bool:
        """Close the connection that has waited longest for its request and take its slot."""
        with self._waiting_lock:
            if not self._waiting:
                return False
            connection, since = min(self._waiting.items(), key=lambda item: item[1])
            if time.monotonic() - since < MIN_REQUEST_WAIT_SECONDS:
                return False
            del self._waiting[connection]
        # Its thread wakes up as from a client that went away, and gives the slot back.
        with suppress(OSError):
            cast(socket.socket, connection).shutdown(socket.SHUT_RDWR)
        return self._thread_slots.acquire(timeout=0.25)

    def process_request(self, request, client_address) -> None:
        # A full house gets its 503 on the accepting thread instead of one more handler.
        if not self._thread_slots.acquire(blocking=False) and (
            not self._slot_of_a_waiting_connection()
        ):
            # A TCP server's request is a socket; the base type also allows a UDP tuple.
            try:
                if not isinstance(request, socket.socket):
                    raise OSError
                request.settimeout(1)
                request.sendall(
                    b"HTTP/1.0 503 Service Unavailable\r\nContent-Length: 0\r\n"
                    b"Retry-After: " + str(SERVER_BUSY_RETRY_AFTER_SECONDS).encode() + b"\r\n"
                    b"Connection: close\r\n\r\n"
                )
            except OSError:
                pass
            self.shutdown_request(request)
            return
        self._slot_holders.add(request)
        try:
            super().process_request(request, client_address)
        except BaseException as exc:
            # The handler thread may already run, or even have finished (T-602).
            self._release_slot(request)
            # Ctrl+C inside Thread.start() can come out as the RuntimeError of a lock that
            # was not taken back; socketserver would log that and serve on.
            if isinstance(exc.__context__, KeyboardInterrupt):
                raise KeyboardInterrupt from exc
            raise

    def process_request_thread(self, request, client_address) -> None:
        try:
            super().process_request_thread(request, client_address)
        finally:
            self._release_slot(request)

    def _release_slot(self, request) -> None:
        """Give back the slot of an accepted request once, whichever thread asks first."""
        with self._waiting_lock:
            self._waiting.pop(request, None)
        try:
            self._slot_holders.remove(request)
        except KeyError:
            return
        self._thread_slots.release()

    def handle_error(self, request, client_address) -> None:
        """Do not report a browser that walked away as a server error.

        Closing a tab while an image loads aborts the connection. socketserver writes a
        full traceback for that into the log -- the same log somebody later searches for a
        real failure. Everything else stays visible.
        """

        exc = sys.exc_info()[1]
        if exc is not None and _client_gone(exc):
            return
        if exc is None or getattr(exc, _LOGGED_ATTR, False):
            return
        # A structured line instead of socketserver's plain traceback, which would
        # print the exception's own text -- see _exception_text.
        self.application.observability.logger.event(
            "error",
            "http.unhandled",
            error_type=type(exc).__name__,
            message=_exception_text(exc) or None,
            traceback=_safe_traceback(exc),
        )


class PortUnavailable(SystemExit):
    """The port could not be bound; the desktop tries another one."""


@contextmanager
def _stop_on_signals(server: Server) -> Iterator[None]:
    """Ctrl+C and SIGTERM (`docker stop`) ask the serving loop to end (T-451).

    The handler raises nothing: an exception would land wherever the main thread is, in the
    start of a handler thread, in a weak reference callback that drops it or in the cleanup.
    A further signal therefore does not cut the cleanup short either. A signal that came
    after the last step boundary of the start is passed on (T-615).
    """
    stop_signals.end_watch()
    previous = stop_signals.catch(server.request_stop)
    try:
        if start_stop.asked():
            server.request_stop()
        yield
    finally:
        stop_signals.restore(previous)


@stop_signals.held()
def run(
    port: int = 8000,
    no_open: bool = False,
    print_token: bool = False,
    *,
    application: WebApplication | None = None,
    on_listening: Callable[[], None] = lambda: None,
) -> None:
    force_utf8_streams()
    app = application
    browser: threading.Timer | None = None
    # The server's handler stays until the cleanup is through, so it is left last (T-451).
    with ExitStack() as server_signals:
        try:
            app = app or build_web_application()
            with app.starting():
                app.prepare()
                start_stop.checkpoint()
                app.assistant_jobs.prepare_store()
            start_stop.checkpoint()
            url = f"http://localhost:{port}/"

            print()
            print(f"  Quiltor · Writing workspace · v{app.version}")
            print("  " + "─" * 52)
            print(f"  Address    {url}")
            # The worlds directory, not a single database file: there is no process-wide
            # open world any more, so "the" database is not a thing this process has.
            print(f"  Worlds      {app.application.worlds.worlds_directory}")
            print(f"  Backups     {app.backups_directory}")
            # Always printed: there is always an identity, and which one is in force is
            # the single most useful thing to know about a running instance. Never the
            # token -- a secret on a terminal is a secret in a scrollback buffer.
            if app.identity.multi_user:
                print(f"  Identity    Keycloak ({app.identity.auth.issuer})")
            else:
                print("  Identity    local (one user)")
                if no_open and not getattr(app.identity, "trust_loopback", True):
                    # Nothing was opened, and the port alone no longer signs anyone in (S269-4).
                    print("  Sign-in     open the address with ?token=<token> (see --print-token)")
            if print_token:
                # Only ever on request (--print-token), and only for this process: the
                # token dies with it, so a copied line is not a lasting credential.
                token = getattr(app.identity, "token", "")
                print(
                    f"  Token       {token}"
                    if token
                    else "  Token       — this instance has no local identity"
                )
            print("  Stop        Ctrl+C")
            print("  " + "─" * 52)
            print()

            if not no_open:
                # Opened with a one-time open code, never the process token (S269-4, F-269-11):
                # the launched browser's command line is visible to every account on the
                # machine, and the code is spent on the first request and short-lived anyway.
                # --print-token is there for whoever needs the token itself.
                opened = url
                if not getattr(app.identity, "trust_loopback", True):
                    issue = getattr(app.identity, "issue_open_code", None)
                    code = str(issue()) if callable(issue) else ""
                    opened = f"{url}?code={quote(code, safe='')}"
                browser = threading.Timer(0.6, lambda: webbrowser.open(opened))
                browser.start()

            try:
                # Defaults to loopback-only, matching the local single-user tool's security
                # posture. The Docker image sets QUILTOR_HOST=0.0.0.0 because a container's
                # loopback interface isn't reachable through Docker's port forwarding at all
                # — the reverse proxy in front of it is what actually restricts exposure.
                httpd = Server((os.environ.get("QUILTOR_HOST", "127.0.0.1"), port), Handler, app)
            except OSError as exc:
                print(f"  ! Port {port} is unavailable ({exc}).")
                print(f"  ! Try:  python3 apps/web/server.py {port + 1}")
                raise PortUnavailable(1) from None
            with httpd as listening:
                start_stop.checkpoint()
                # Only a process that has its port touches jobs an earlier one left (T-437).
                try:
                    app.assistant_jobs.start()
                except (OSError, sqlite3.Error) as exc:
                    print(f"  ! The assistant queue could not be opened ({type(exc).__name__}).")
                    sys.exit(1)
                start_stop.checkpoint()
                app.sweep_staging()
                on_listening()
                server_signals.enter_context(_stop_on_signals(httpd))
                listening.serve_forever()
        except start_stop.StartStopped:
            stop_signals.let_the_stop_run()
            if browser is not None:
                browser.cancel()
            stop_signals.report_stopped()
        except KeyboardInterrupt:
            if browser is not None:
                browser.cancel()
            stop_signals.report_stopped()
        finally:
            if app is not None:
                app.close()


def main(*, application: WebApplication | None = None) -> None:
    argv = sys.argv[1:]
    no_open = "--no-open" in argv
    # The only way the local token is ever shown, and it prints *this* process's
    # secret at startup rather than in a separate run: the token is generated
    # per process, so one printed by any other invocation would be worthless.
    # Without the flag it appears nowhere -- not in the banner, not in a log.
    print_token = "--print-token" in argv
    positional = [a for a in argv if not a.startswith("--")]
    port = int(positional[0]) if positional else 8000
    run(
        port=port,
        no_open=no_open,
        print_token=print_token,
        application=application,
    )


if __name__ == "__main__":
    main()
