"""Host capabilities consumed by Quiltor's application modules."""

from quiltor.infrastructure.platform.ports.authentication import AuthSession
from quiltor.infrastructure.platform.ports.credentials import (
    CredentialVault,
    CredentialVaultBroken,
    CredentialVaultError,
)
from quiltor.infrastructure.platform.ports.directories import AppDirectories
from quiltor.infrastructure.platform.ports.documents import DocumentAccess
from quiltor.infrastructure.platform.ports.pdf import PdfRenderer
from quiltor.infrastructure.platform.ports.process_locks import (
    LockState,
    ProcessLocks,
    ProcessLockTimeout,
)
from quiltor.infrastructure.platform.ports.processes import ProcessSupervisor
from quiltor.infrastructure.platform.ports.system import Refusal, SystemAdapter
from quiltor.infrastructure.platform.ports.updates import UpdateProvider, UpdateStatus

__all__ = [
    "AppDirectories",
    "AuthSession",
    "CredentialVault",
    "CredentialVaultBroken",
    "CredentialVaultError",
    "DocumentAccess",
    "LockState",
    "PdfRenderer",
    "ProcessLockTimeout",
    "ProcessLocks",
    "ProcessSupervisor",
    "Refusal",
    "SystemAdapter",
    "UpdateProvider",
    "UpdateStatus",
]
