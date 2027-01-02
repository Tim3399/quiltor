"""How much of the web server one client may take at once (T-691)."""

from __future__ import annotations

import io
import socket
import threading
import time
from collections.abc import Iterator
from contextlib import contextmanager


class Shares:
    """Something the server has only so much of: request threads, bytes of request bodies.

    `each` bounds one key, an account or an address, and `total` all of them together. An
    empty key is a client nobody can tell from the next one: only the total bounds it.
    """

    def __init__(self, each: int, total: int | None = None) -> None:
        self._each = each
        self._total = total
        self._lock = threading.Lock()
        self._held: dict[str, int] = {}

    @contextmanager
    def held(self, key: str, amount: int = 1) -> Iterator[bool]:
        """Hold `amount` for the block; False, holding nothing, where it does not fit."""
        if not amount:
            # Nothing to count: a key's entry must not go while another such block runs.
            yield True
            return
        admitted = self._take(key, amount)
        try:
            yield admitted
        finally:
            if admitted:
                self._give_back(key, amount)

    @contextmanager
    def growing(self, key: str) -> Iterator[Hold]:
        """A hold that is taken piece by piece, given back together at the end of the block."""
        hold = Hold(self, key)
        try:
            yield hold
        finally:
            if hold.amount:
                self._give_back(key, hold.amount)

    def _take(self, key: str, amount: int) -> bool:
        with self._lock:
            mine = self._held.get(key, 0) + amount
            if key and mine > self._each:
                return False
            if self._total is not None and sum(self._held.values()) + amount > self._total:
                return False
            self._held[key] = mine
            return True

    def _give_back(self, key: str, amount: int) -> None:
        with self._lock:
            self._held[key] -= amount
            if not self._held[key]:
                del self._held[key]


class Hold:
    """What one request holds of `shares`, as much as has come so far."""

    def __init__(self, shares: Shares, key: str) -> None:
        self._shares = shares
        self._key = key
        self.amount = 0

    def add(self, amount: int) -> bool:
        """False, holding no more than before, where `amount` does not fit."""
        if not self._shares._take(self._key, amount):
            return False
        self.amount += amount
        return True


class RequestReader(io.RawIOBase):
    """A connection's bytes, with one deadline and one size for a whole header block.

    A timeout per read is not enough: a header line now and then would keep the thread for
    as long as the client likes. Outside a header block the socket's own timeout counts.
    """

    def __init__(self, raw: io.RawIOBase, connection: socket.socket) -> None:
        self._raw = raw
        self._connection = connection
        self._seconds = 0.0
        self._deadline: float | None = None
        self._bytes_left = 0
        self._begun = False

    def expect_request(self, seconds: float, limit: int) -> None:
        """Wait `seconds` for a request's first byte, and as long again for its last header."""
        self._seconds = seconds
        self._deadline = time.monotonic() + seconds
        self._bytes_left = limit
        self._begun = False

    def request_arrived(self) -> None:
        self._deadline = None

    def readable(self) -> bool:
        return True

    def readinto(self, buffer) -> int | None:
        if self._deadline is None:
            return self._raw.readinto(buffer)
        rest = self._deadline - time.monotonic()
        if rest <= 0:
            raise TimeoutError("header deadline")
        self._connection.settimeout(rest)
        count = self._raw.readinto(buffer)
        if count:
            self._bytes_left -= count
            if self._bytes_left < 0:
                raise ConnectionAbortedError("header block too large")
            if not self._begun:
                self._begun = True
                self._deadline = time.monotonic() + self._seconds
        return count

    def close(self) -> None:
        self._raw.close()
        super().close()
