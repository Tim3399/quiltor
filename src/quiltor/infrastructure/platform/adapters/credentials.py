"""Credential-vault adapters for desktop and headless hosts."""

from __future__ import annotations

import base64
import ctypes
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from collections.abc import Callable
from contextlib import suppress
from ctypes import wintypes
from pathlib import Path
from secrets import token_hex

from quiltor.infrastructure.platform import directories, system
from quiltor.infrastructure.platform.ports import (
    CredentialVault,
    CredentialVaultBroken,
    CredentialVaultError,
)

_lock = threading.RLock()


def _key(service: str, account: str) -> str:
    if not service or not account or "\0" in service or "\0" in account:
        raise ValueError("Credential service and account must be non-empty text.")
    return f"{service}\0{account}"


class InMemoryCredentialVault:
    """Deterministic adapter for tests and ephemeral hosts."""

    def __init__(self) -> None:
        self._secrets: dict[str, str] = {}

    def read(self, service: str, account: str) -> str | None:
        return self._secrets.get(_key(service, account))

    def write(self, service: str, account: str, secret: str) -> None:
        self._secrets[_key(service, account)] = secret

    def delete(self, service: str, account: str) -> None:
        self._secrets.pop(_key(service, account), None)


#: How old the unfinished file of another process has to be before it counts as stopped. A
#: write takes milliseconds; this only has to outlast a very slow disk (T-529).
LEFTOVER_AGE = 600.0
#: How long a read or a write of the vault file waits while another process has it open: about
#: 1.55 s in all, the steps of the other waits for a held file (T-535).
HELD_RETRY_DELAYS = (0.05, 0.1, 0.2, 0.4, 0.8)
#: Windows refuses with these while another process has the file open: access denied (a
#: replace onto a file being read), sharing and lock violation.
_HELD_WINERRORS = (5, 32, 33)


def _while_another_holds[T](action: Callable[[], T]) -> T:
    """`action`, again for a moment while another process has the vault file open (F-529-4).

    Windows lets no file be replaced while another process reads it, and no file be read while
    it is being replaced. Every Quiltor process reads before it writes, so two of them meet
    here. After the last step the refusal is raised as it is: a read that failed is never "no
    login", and a write that failed is never taken for stored.
    """
    for delay in (*HELD_RETRY_DELAYS, None):
        try:
            return action()
        except PermissionError as error:
            if not _held(error) or delay is None:
                raise
            time.sleep(delay)
    raise AssertionError("unreachable")


def _held(error: PermissionError) -> bool:
    """Refused because another process has the file open, not for want of rights.

    A replace reports it with its WinError. A read does not: open() gives errno 13 without
    one, as for a file this user may not read, so the system is asked who refuses (F-529-4).
    While another Quiltor replaces the file, the system finds nobody by the time it is asked
    (F-529-10): anything but "rights" is tried again, as the server does at its start.
    """
    if getattr(error, "winerror", None) in _HELD_WINERRORS:
        return True
    return isinstance(error.filename, str) and system.who_refuses(error.filename) != "rights"


#: Marks the unfinished files of this process, drawn once (T-529).
WRITER = "w" + token_hex(8)
_MARK = re.compile(r"w[0-9a-f]{16}")


class RestrictedFileCredentialVault:
    """0600 file fallback for headless systems without a keychain service.

    This is deliberately an adapter, not a hidden fallback inside backup code.
    Deployments that require a hardware/OS keystore can reject this adapter at
    composition time.  It remains necessary for containers and minimal Linux
    machines where no user session owns a Secret Service collection.
    """

    def __init__(self, path: Path, on_set_aside: Callable[[], None] | None = None) -> None:
        self.path = path
        self.on_set_aside = on_set_aside

    def _encode(self, clear: bytes) -> bytes:
        return clear

    def _decode(self, stored: bytes) -> bytes:
        return stored

    def _load(self) -> dict[str, str]:
        # Only a missing file is an empty vault. A read error stays an OSError: the file may be
        # readable in a moment, and taken for "empty", the next write dropped every other entry
        # (T-523).
        try:
            stored = _while_another_holds(self.path.read_bytes)
        except FileNotFoundError:
            # A start that ended while a broken file was being replaced: the old one is aside
            # already, the new one is complete but not in its place yet.
            try:
                self._replacement.replace(self.path)
            except FileNotFoundError:
                return {}
            stored = self.path.read_bytes()
        try:
            document = json.loads(self._decode(stored))
        except ValueError as exc:
            raise CredentialVaultBroken("The credential vault is unreadable.") from exc
        secrets = document.get("secrets") if isinstance(document, dict) else None
        if not isinstance(secrets, dict):
            raise CredentialVaultBroken("The credential vault is unreadable.")
        return {str(key): str(value) for key, value in secrets.items()}

    @property
    def _replacement(self) -> Path:
        """Takes the place of a broken file. It has this name only once it is complete."""
        return self.path.with_name(f"{self.path.name}.new")

    def _unfinished(self) -> list[Path]:
        """What a stopped write left beside the vault. `_load` never reads these.

        Not the file another process is writing right now (T-529): taking it away made that
        process's write fail and lose a renewed login. Its name carries a mark drawn once by
        the process that writes it, not the process id: two containers on one config folder
        both run as process 1. A file of another writer counts as stopped only once it is
        LEFTOVER_AGE old; a name without a mark is from a version before this one.
        """
        own = f".{self.path.name}.{WRITER}."
        others = f".{self.path.name}."
        now = time.time()
        found = []
        for path in self.path.parent.glob(f".{self.path.name}.*.tmp"):
            writer = path.name[len(others) :].split(".", 1)[0]
            if path.name.startswith(own) or not _MARK.fullmatch(writer):
                found.append(path)
                continue
            with suppress(OSError):
                if now - path.stat().st_mtime > LEFTOVER_AGE:
                    found.append(path)
        return found

    def _written(self, secrets: dict[str, str]) -> Path:
        """A complete new file beside the vault, under a name nobody reads."""
        payload = self._encode(
            json.dumps({"version": 1, "secrets": secrets}, ensure_ascii=False).encode()
        )
        self.path.parent.mkdir(parents=True, exist_ok=True)
        # What stopped writes left may hold a login that is signed out now.
        for leftover in (self._replacement, *self._unfinished()):
            with suppress(OSError):
                leftover.unlink(missing_ok=True)
        # mkstemp creates it with 0600, so no byte is ever readable for others.
        handle, name = tempfile.mkstemp(
            prefix=f".{self.path.name}.{WRITER}.", suffix=".tmp", dir=self.path.parent
        )
        written = Path(name)
        try:
            with os.fdopen(handle, "wb") as stream:
                stream.write(payload)
                stream.flush()
                os.fsync(stream.fileno())
        except OSError:
            with suppress(OSError):
                written.unlink()
            raise
        return written

    def _save(self, secrets: dict[str, str]) -> None:
        if not secrets:
            # First: without the vault itself, a replacement would be taken for it.
            for leftover in (self._replacement, *self._unfinished()):
                leftover.unlink(missing_ok=True)
            _while_another_holds(lambda: self.path.unlink(missing_ok=True))
            return
        written = self._written(secrets)
        try:
            try:
                _while_another_holds(lambda: written.replace(self.path))
            except FileNotFoundError:
                # Taken away by another process that took it for a stopped write, after a
                # clock jump or by a version before this one: written once more (T-529).
                written = self._written(secrets)
                _while_another_holds(lambda: written.replace(self.path))
        except OSError:
            with suppress(OSError):
                written.unlink()
            raise

    def read(self, service: str, account: str) -> str | None:
        with _lock:
            return self._load().get(_key(service, account))

    def write(self, service: str, account: str, secret: str) -> None:
        with _lock:
            try:
                secrets = self._load()
            except CredentialVaultBroken:
                self._replace_broken({_key(service, account): secret})
                return
            secrets[_key(service, account)] = secret
            self._save(secrets)

    def delete(self, service: str, account: str) -> None:
        with _lock:
            secrets = self._load()
            secrets.pop(_key(service, account), None)
            self._save(secrets)

    def _replace_broken(self, secrets: dict[str, str]) -> None:
        """Put the file nobody can read aside and store `secrets` in its place (D-639).

        Whenever this ends, the old file is in its place or the new one is complete: it is
        written in full first, and `_load` finishes what stopped between the two renames.
        """
        # Never two of one name: a rename would silently overwrite the first on POSIX, also when
        # another process has just made it. None is deleted, and none stops a login (D-646).
        aside = self.path.with_name(f"{self.path.name}.broken-{uuid.uuid4().hex}")
        written = self._written(secrets)
        try:
            os.replace(written, self._replacement)
            # A rename keeps the access rights, and the content as it is stored.
            self.path.rename(aside)
            try:
                self._replacement.replace(self.path)
            except OSError:
                # If it is there, another process read in between and has finished it.
                if not os.path.lexists(self.path):
                    aside.rename(self.path)
                    raise
        except OSError:
            # Only beside the old file: alone, the complete new one is what the next read takes.
            if os.path.lexists(self.path):
                for leftover in (written, self._replacement):
                    with suppress(OSError):
                        leftover.unlink(missing_ok=True)
            raise
        if self.on_set_aside is not None:
            self.on_set_aside()


class WindowsDpapiCredentialVault(RestrictedFileCredentialVault):
    """Per-user DPAPI encrypted file; ciphertext is useless to another user."""

    class _Blob(ctypes.Structure):
        _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_byte))]

    @classmethod
    def _protect(cls, payload: bytes) -> bytes:
        if sys.platform != "win32":
            raise CredentialVaultError("DPAPI is available on Windows only.")
        source_buffer = ctypes.create_string_buffer(payload)
        source = cls._Blob(len(payload), ctypes.cast(source_buffer, ctypes.POINTER(ctypes.c_byte)))
        result = cls._Blob()
        protect = ctypes.windll.crypt32.CryptProtectData
        protect.argtypes = [
            ctypes.POINTER(cls._Blob),
            wintypes.LPCWSTR,
            ctypes.POINTER(cls._Blob),
            ctypes.c_void_p,
            ctypes.c_void_p,
            wintypes.DWORD,
            ctypes.POINTER(cls._Blob),
        ]
        protect.restype = wintypes.BOOL
        if not protect(
            ctypes.byref(source),
            "Quiltor credentials",
            None,
            None,
            None,
            0x1,  # CRYPTPROTECT_UI_FORBIDDEN: a background app must never prompt
            ctypes.byref(result),
        ):
            raise CredentialVaultError("Windows could not encrypt Quiltor credentials.")
        try:
            return ctypes.string_at(result.pbData, result.cbData)
        finally:
            ctypes.windll.kernel32.LocalFree(result.pbData)

    @classmethod
    def _unprotect(cls, payload: bytes) -> bytes:
        if sys.platform != "win32":
            raise CredentialVaultError("DPAPI is available on Windows only.")
        source_buffer = ctypes.create_string_buffer(payload)
        source = cls._Blob(len(payload), ctypes.cast(source_buffer, ctypes.POINTER(ctypes.c_byte)))
        result = cls._Blob()
        unprotect = ctypes.windll.crypt32.CryptUnprotectData
        unprotect.argtypes = [
            ctypes.POINTER(cls._Blob),
            ctypes.POINTER(wintypes.LPWSTR),
            ctypes.POINTER(cls._Blob),
            ctypes.c_void_p,
            ctypes.c_void_p,
            wintypes.DWORD,
            ctypes.POINTER(cls._Blob),
        ]
        unprotect.restype = wintypes.BOOL
        if not unprotect(ctypes.byref(source), None, None, None, None, 0x1, ctypes.byref(result)):
            raise CredentialVaultBroken("Windows could not decrypt Quiltor credentials.")
        try:
            return ctypes.string_at(result.pbData, result.cbData)
        finally:
            ctypes.windll.kernel32.LocalFree(result.pbData)

    def _encode(self, clear: bytes) -> bytes:
        return base64.b64encode(self._protect(clear))

    def _decode(self, stored: bytes) -> bytes:
        return self._unprotect(base64.b64decode(stored, validate=True))


class MacOsKeychainCredentialVault:
    """macOS keychain adapter using the system ``security`` client.

    Without `keychain` it is the person's default one, the login keychain.
    """

    def __init__(self, keychain: Path | None = None) -> None:
        self._keychain = [] if keychain is None else [str(keychain)]

    def read(self, service: str, account: str) -> str | None:
        result = subprocess.run(
            [
                "security",
                "find-generic-password",
                "-s",
                service,
                "-a",
                account,
                "-w",
                *self._keychain,
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        if result.returncode == 44:
            return None
        if result.returncode:
            raise CredentialVaultError(result.stderr.strip() or "macOS Keychain lookup failed.")
        return result.stdout.rstrip("\n")

    def write(self, service: str, account: str, secret: str) -> None:
        result = subprocess.run(
            [
                "security",
                "add-generic-password",
                "-U",
                "-s",
                service,
                "-a",
                account,
                "-w",
                secret,
                *self._keychain,
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        if result.returncode:
            raise CredentialVaultError(result.stderr.strip() or "macOS Keychain update failed.")

    def delete(self, service: str, account: str) -> None:
        result = subprocess.run(
            ["security", "delete-generic-password", "-s", service, "-a", account, *self._keychain],
            capture_output=True,
            text=True,
            check=False,
        )
        if result.returncode not in (0, 44):
            raise CredentialVaultError(result.stderr.strip() or "macOS Keychain delete failed.")


class LinuxSecretServiceCredentialVault:
    """Freedesktop Secret Service adapter through ``secret-tool``.

    It exits 1 both when nothing is stored and when it failed, and only a failure says why on
    stderr. That text is never passed on. A failure without any text reads as "nothing stored".
    """

    def read(self, service: str, account: str) -> str | None:
        result = subprocess.run(
            ["secret-tool", "lookup", "service", service, "account", account],
            capture_output=True,
            text=True,
            check=False,
        )
        if result.returncode:
            if result.stderr.strip():
                raise CredentialVaultError("Secret Service lookup failed.")
            return None
        return result.stdout.rstrip("\n")

    def write(self, service: str, account: str, secret: str) -> None:
        result = subprocess.run(
            [
                "secret-tool",
                "store",
                "--label",
                "Quiltor credential",
                "service",
                service,
                "account",
                account,
            ],
            input=secret,
            capture_output=True,
            text=True,
            check=False,
        )
        if result.returncode:
            raise CredentialVaultError(result.stderr.strip() or "Secret Service update failed.")

    def delete(self, service: str, account: str) -> None:
        result = subprocess.run(
            ["secret-tool", "clear", "service", service, "account", account],
            capture_output=True,
            text=True,
            check=False,
        )
        if result.returncode and result.stderr.strip():
            raise CredentialVaultError("Secret Service delete failed.")


def default_credential_vault(on_set_aside: Callable[[], None] | None = None) -> CredentialVault:
    """Select one credential adapter at composition time.

    `on_set_aside` hears that an unreadable file was put aside for a new one.

    ``QUILTOR_CREDENTIAL_BACKEND=file`` is an explicit escape hatch for
    containers, tests and keychain-less sessions. It never silently downgrades
    Windows/macOS desktop builds from their OS-protected store.
    """
    selected = os.environ.get("QUILTOR_CREDENTIAL_BACKEND", "auto").strip().casefold()
    paths = directories.current()
    file_path = paths.config / "credentials.json"
    if selected == "memory":
        return InMemoryCredentialVault()
    if selected == "file":
        return RestrictedFileCredentialVault(file_path, on_set_aside)
    if selected not in ("", "auto"):
        raise ValueError(f"Unknown credential backend: {selected}")
    if system.os_name() == "windows":
        return WindowsDpapiCredentialVault(paths.config / "credentials.dpapi", on_set_aside)
    if system.os_name() == "macos" and shutil.which("security"):
        return MacOsKeychainCredentialVault()
    if system.os_name() == "linux" and shutil.which("secret-tool"):
        return LinuxSecretServiceCredentialVault()
    return RestrictedFileCredentialVault(file_path, on_set_aside)


__all__ = [
    "HELD_RETRY_DELAYS",
    "LEFTOVER_AGE",
    "WRITER",
    "InMemoryCredentialVault",
    "LinuxSecretServiceCredentialVault",
    "MacOsKeychainCredentialVault",
    "RestrictedFileCredentialVault",
    "WindowsDpapiCredentialVault",
    "default_credential_vault",
]
