"""Server-side moments as the API hands them out: always with an offset (F-R2-2).

Stored timestamps keep their released format, local and naive. A naive value means the
server's local time, so the browser, which reads a string without an offset as its own
local time, would shift it by the zone difference whenever the two zones differ. Every
moment that leaves the server goes through here and carries the server's offset.
"""

from __future__ import annotations

from datetime import UTC, datetime


def _in_server_zone(moment: datetime) -> datetime:
    """A moment in the server's zone: a naive one is read as server-local time, an aware
    one is converted. The offset is that zone's for the moment's own date."""
    return moment.astimezone()


def wire_time(value: str | datetime) -> str:
    """An ISO moment with an offset. A naive value is server-local time; a value that
    already has an offset is kept as it is."""
    if isinstance(value, str):
        try:
            moment = datetime.fromisoformat(
                value.removesuffix("Z") + ("+00:00" if value.endswith("Z") else "")
            )
        except ValueError:
            return value  # not a moment (empty, or a foreign manifest): passed on untouched
        if moment.tzinfo is not None:
            return value  # already says its offset: handed out exactly as stored
    else:
        moment = value
    if moment.tzinfo is None:
        try:
            moment = _in_server_zone(moment)
        except (OverflowError, OSError, ValueError):
            # A moment at the edge of the calendar has no local time here (OverflowError or
            # ValueError; Windows answers OSError): it is passed on as it came, never a
            # failed answer (F-R2-2-3).
            return value if isinstance(value, str) else value.isoformat(timespec="seconds")
    return moment.isoformat(timespec="seconds")


def wire_timestamp(seconds: float) -> str:
    """A file time (seconds since the epoch) as an ISO moment with the server's offset."""
    return _in_server_zone(datetime.fromtimestamp(seconds, UTC)).isoformat(timespec="seconds")
