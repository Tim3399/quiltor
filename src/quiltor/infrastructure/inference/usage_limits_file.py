"""Reading the limits file of the server engine, and reading it again when it changes (T-584).

`QUILTOR_ASSISTANT_LIMITS_FILE` names the file. `UsageLimitsSource.current()` looks at the
file's modification time and size on every call and reads it again only when they changed,
so an operator's edit applies at the next check without a restart. What the file holds is
parsed by `quiltor.modules.assistant.usage_limits`.

Three states (T-584 p3, F-584-11):

* `unmetered`: the variable is unset. Hosted calls are recorded at cost 0 and no limit
  applies; the period uses the built-in defaults (anchor day 1, the retention of p2). One
  WARNING event at start, `assistant.limits_unset`, names the variable.
* `unavailable`: the variable is set, but the file is missing or invalid at start. A server
  engine is refused for hosted accounts. One ERROR event, `assistant.limits_unavailable`,
  names the path.
* `active`: a valid file. When it later goes missing or becomes invalid, the previous
  limits, blocks and prices stay, and one ERROR event `assistant.limits_invalid` is written
  per change of the file, not per read. A valid change writes `assistant.limits_loaded`.

Interface (fixed by D-584-d):

    UsageLimitsSource(path: Path | None, logger: StructuredLogger)
    UsageLimitsSource.from_environment(environ: Mapping[str, str], logger) -> UsageLimitsSource
    UsageLimitsSource.current() -> LimitsState
    LimitsState.status: "unmetered" | "unavailable" | "active"
    LimitsState.limits: UsageLimits | None                 # set only when active
    LimitsState.host / .anchor_day / .detail_periods / .keep_totals_months
    LimitsState.price_for(model) -> PriceEntry | None      # None unless active
    LimitsState.limits_for(owner_sub) -> AccountLimits | None   # None: no limit (unmetered)
    LimitsState.host_limits() -> HostLimits | None
"""

from __future__ import annotations

import threading
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

from quiltor.application.observability import StructuredLogger
from quiltor.modules.assistant.usage_cost import PriceEntry
from quiltor.modules.assistant.usage_limits import (
    DEFAULT_ANCHOR_DAY,
    DEFAULT_DETAIL_PERIODS,
    DEFAULT_KEEP_TOTALS_MONTHS,
    AccountLimits,
    HostLimits,
    LimitsInvalid,
    UsageLimits,
    parse_usage_limits,
)

LIMITS_FILE_VARIABLE = "QUILTOR_ASSISTANT_LIMITS_FILE"
#: The host label of the ledger when no limits file names one.
DEFAULT_HOST = "default"
#: A limits file is a few kilobytes; a larger file is refused before it is read.
MAX_FILE_BYTES = 1024 * 1024

UNMETERED = "unmetered"
UNAVAILABLE = "unavailable"
ACTIVE = "active"
Status = Literal["unmetered", "unavailable", "active"]


@dataclass(frozen=True)
class LimitsState:
    status: Status
    limits: UsageLimits | None = None

    @property
    def host(self) -> str:
        return self.limits.host if self.limits is not None else DEFAULT_HOST

    @property
    def anchor_day(self) -> int:
        return self.limits.period_anchor_day if self.limits is not None else DEFAULT_ANCHOR_DAY

    @property
    def detail_periods(self) -> int:
        return self.limits.detail_periods if self.limits is not None else DEFAULT_DETAIL_PERIODS

    @property
    def keep_totals_months(self) -> int:
        if self.limits is None:
            return DEFAULT_KEEP_TOTALS_MONTHS
        return self.limits.keep_totals_months

    def price_for(self, model: str) -> PriceEntry | None:
        return self.limits.price_for(model) if self.limits is not None else None

    def limits_for(self, owner_sub: str) -> AccountLimits | None:
        return self.limits.limits_for(owner_sub) if self.limits is not None else None

    def host_limits(self) -> HostLimits | None:
        return self.limits.host_limits() if self.limits is not None else None


# What a look at the file found: (modification time in ns, size), or None when it is missing.
_Stamp = tuple[int, int] | None


@dataclass(frozen=True)
class _Refusal:
    reason: str  # missing | unreadable | too_large | invalid
    field: str | None = None
    errors: int = 1


class UsageLimitsSource:
    """The limits of this host, read from the limits file and kept current."""

    def __init__(self, path: Path | None, logger: StructuredLogger):
        self.path = path
        self._logger = logger
        self._lock = threading.Lock()
        self._stamp: _Stamp = None
        self._state = LimitsState(UNMETERED)
        if path is None:
            logger.event("warning", "assistant.limits_unset", variable=LIMITS_FILE_VARIABLE)
            return
        self._stamp = self._look()
        loaded = self._load()
        if isinstance(loaded, UsageLimits):
            self._state = LimitsState(ACTIVE, loaded)
            logger.event("info", "assistant.limits_loaded", file=str(path))
        else:
            self._state = LimitsState(UNAVAILABLE)
            self._refused("assistant.limits_unavailable", loaded)

    @classmethod
    def from_environment(
        cls, environ: Mapping[str, str], logger: StructuredLogger
    ) -> UsageLimitsSource:
        raw = environ.get(LIMITS_FILE_VARIABLE, "").strip()
        return cls(Path(raw) if raw else None, logger)

    def current(self) -> LimitsState:
        """The state now; the file is read again only when it changed since the last look."""
        if self.path is None:
            return self._state
        with self._lock:
            stamp = self._look()
            if stamp == self._stamp:
                return self._state
            self._stamp = stamp
            loaded = self._load()
            if isinstance(loaded, UsageLimits):
                self._state = LimitsState(ACTIVE, loaded)
                self._logger.event("info", "assistant.limits_loaded", file=str(self.path))
            else:
                # Active keeps its previous limits; unavailable stays unavailable.
                self._refused("assistant.limits_invalid", loaded)
            return self._state

    def _look(self) -> _Stamp:
        assert self.path is not None  # noqa: S101 - type narrowing, not a runtime check
        try:
            info = self.path.stat()
        except OSError:
            return None
        return (info.st_mtime_ns, info.st_size)

    def _load(self) -> UsageLimits | _Refusal:
        assert self.path is not None  # noqa: S101 - type narrowing, not a runtime check
        try:
            with self.path.open("rb") as handle:
                data = handle.read(MAX_FILE_BYTES + 1)
        except FileNotFoundError:
            return _Refusal("missing")
        except OSError:
            return _Refusal("unreadable")
        if len(data) > MAX_FILE_BYTES:
            return _Refusal("too_large")
        try:
            text = data.decode("utf-8")
        except UnicodeDecodeError:
            return _Refusal("unreadable")
        parsed = parse_usage_limits(text)
        if isinstance(parsed, LimitsInvalid):
            return _Refusal("invalid", parsed.errors[0].pointer, len(parsed.errors))
        return parsed

    def _refused(self, name: str, refusal: _Refusal) -> None:
        # The path and a JSON pointer only: never a value of the file.
        self._logger.event(
            "error",
            name,
            file=str(self.path),
            reason=refusal.reason,
            field=refusal.field,
            failed=refusal.errors,
        )


__all__ = [
    "ACTIVE",
    "DEFAULT_HOST",
    "LIMITS_FILE_VARIABLE",
    "MAX_FILE_BYTES",
    "UNAVAILABLE",
    "UNMETERED",
    "LimitsState",
    "UsageLimitsSource",
]
