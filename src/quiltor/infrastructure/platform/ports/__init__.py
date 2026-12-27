"""Host capabilities consumed by Quiltor's application modules."""

from quiltor.infrastructure.platform.ports.credentials import (
    CredentialVault,
    CredentialVaultBroken,
    CredentialVaultError,
)
from quiltor.infrastructure.platform.ports.directories import AppDirectories
from quiltor.infrastructure.platform.ports.pdf import PdfRenderer
from quiltor.infrastructure.platform.ports.process_locks import (
    LockState,
    ProcessLocks,
    ProcessLockTimeout,
)
from quiltor.infrastructure.platform.ports.processes import ProcessSupervisor
from quiltor.infrastructure.platform.ports.system import HeldDirectory, Refusal, SystemAdapter

__all__ = [
    "AppDirectories",
    "CredentialVault",
    "CredentialVaultBroken",
    "CredentialVaultError",
    "HeldDirectory",
    "LockState",
    "PdfRenderer",
    "ProcessLockTimeout",
    "ProcessLocks",
    "ProcessSupervisor",
    "Refusal",
    "SystemAdapter",
]
