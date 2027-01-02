"""An account's agreement that its texts may go to an outside AI provider (T-713, D-887).

Only a hosted server whose server engine is an outside provider asks for it; a model of the
operator's own needs none. The server is the gate: no job is accepted without it, and a job
already running stops before its next call once it is withdrawn.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Protocol

#: The version of the notice an account agrees to. Raise it together with the client's
#: SERVER_AI_NOTICE_VERSION whenever the notice says something new: every account is then
#: asked again.
NOTICE_VERSION = 1


@dataclass(frozen=True, slots=True)
class ConsentRecord:
    notice_version: int
    agreed_at: str
    withdrawn_at: str | None = None


class ConsentStore(Protocol):
    def read(self, owner_sub: str) -> ConsentRecord | None: ...

    def agree(self, owner_sub: str, notice_version: int, at: str) -> None: ...

    def withdraw(self, owner_sub: str, at: str) -> None: ...


class NoticeOutdated(Exception):
    """The account agreed to a notice that is not the current one."""


class ServerAiConsent:
    def __init__(self, store: ConsentStore, *, notice_version: int = NOTICE_VERSION) -> None:
        self.store = store
        self.notice_version = notice_version

    def agreed_at(self, owner_sub: str) -> str | None:
        """When the account agreed to the current notice; None where it has not, or no longer."""
        record = self.store.read(owner_sub)
        if (
            record is None
            or record.withdrawn_at is not None
            or record.notice_version != self.notice_version
        ):
            return None
        return record.agreed_at

    def allows(self, owner_sub: str) -> bool:
        return self.agreed_at(owner_sub) is not None

    def agree(self, owner_sub: str, notice_version: object) -> None:
        # `type`, not isinstance: True is an int and would pass for version 1.
        if type(notice_version) is not int or notice_version != self.notice_version:
            raise NoticeOutdated
        self.store.agree(owner_sub, self.notice_version, _now())

    def withdraw(self, owner_sub: str) -> None:
        self.store.withdraw(owner_sub, _now())


def _now() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
