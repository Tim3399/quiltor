"""The clock the usage tests set by hand."""

from __future__ import annotations

from datetime import datetime


class Clock:
    def __init__(self, moment: datetime):
        self.moment = moment

    def __call__(self) -> datetime:
        return self.moment
