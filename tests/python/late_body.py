"""Send a request whose body arrives only after the server has read its headers.

That is the order in which a refused request's body ends up unread in the socket. On
Windows, closing a socket with unread bytes resets the connection, and the client loses
the answer that was already on its way (WinError 10053). Over http.client the body
usually rides in the same read as the headers and the reset happens now and then; sent
like this, it happens every time the server forgets to discard the body.
"""

from __future__ import annotations

import errno
import json
import select
import socket
import time
from dataclasses import dataclass

from tests.python.request_timeout import REQUEST_TIMEOUT

# Only for `trickle`, whose sending it ends. `send` waits like every other test client: under
# load an answer takes longer, and a test about time states its own bound on `elapsed` (T-450).
DEADLINE_SECONDS = 5.0


@dataclass(frozen=True)
class Answer:
    status: int
    headers: dict[str, str]
    body: bytes
    elapsed: float

    def json(self):
        return json.loads(self.body)


def send(
    port: int,
    method: str,
    path: str,
    *,
    headers: dict[str, str] | None = None,
    body: bytes = b"",
    length: str | None = "auto",
    pause: float = 0.05,
) -> Answer:
    """`length="auto"` declares len(body); None leaves Content-Length out."""
    headers = {"Host": "127.0.0.1", **(headers or {})}
    lines = [f"{method} {path} HTTP/1.1"]
    lines += [f"{key}: {value}" for key, value in headers.items()]
    if length == "auto":
        length = str(len(body))
    if length is not None:
        lines.append(f"Content-Length: {length}")
    head = ("\r\n".join(lines) + "\r\n\r\n").encode()
    with socket.create_connection(("127.0.0.1", port), timeout=REQUEST_TIMEOUT) as client:
        started = time.monotonic()
        client.sendall(head)
        time.sleep(pause)
        if body:
            client.sendall(body)
        try:
            client.shutdown(socket.SHUT_WR)
        except OSError as error:
            # macOS says so when the server has answered and closed already. The answer is read
            # below all the same, and one that is cut off is seen there.
            if error.errno != errno.ENOTCONN:
                raise
        raw = b""
        while chunk := client.recv(65536):
            raw += chunk
        elapsed = time.monotonic() - started
    return _parse(raw, elapsed)


def trickle(
    port: int,
    path: str,
    *,
    headers: dict[str, str],
    length: int,
    interval: float,
    deadline: float = DEADLINE_SECONDS,
) -> Answer:
    """POST that promises `length` bytes and sends one every `interval` seconds.

    It stops sending as soon as the answer starts to arrive, so the server is never
    handed bytes after it has answered -- a reset would cost the answer on Windows.
    """
    headers = {"Host": "127.0.0.1", **headers}
    lines = [f"POST {path} HTTP/1.1"]
    lines += [f"{key}: {value}" for key, value in headers.items()]
    lines.append(f"Content-Length: {length}")
    head = ("\r\n".join(lines) + "\r\n\r\n").encode()
    with socket.create_connection(("127.0.0.1", port), timeout=deadline) as client:
        started = time.monotonic()
        client.sendall(head)
        sent = 0
        while sent < length:
            readable, _, _ = select.select([client], [], [], interval)
            if readable or time.monotonic() - started > deadline:
                break
            client.sendall(b" ")
            sent += 1
        raw = b""
        while chunk := client.recv(65536):
            raw += chunk
        elapsed = time.monotonic() - started
    return _parse(raw, elapsed)


def _parse(raw: bytes, elapsed: float) -> Answer:
    head_bytes, _, payload = raw.partition(b"\r\n\r\n")
    status_line, *header_lines = head_bytes.decode("iso-8859-1").split("\r\n")
    parsed = {}
    for line in header_lines:
        key, _, value = line.partition(":")
        parsed[key.strip().lower()] = value.strip()
    return Answer(int(status_line.split()[1]), parsed, payload, elapsed)
