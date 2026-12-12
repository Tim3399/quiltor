"""Credential-vault adapters for desktop and headless hosts."""

from __future__ import annotations

import base64
import ctypes
import json
import os
import shutil
import subprocess
import sys
import threading
from collections.abc import Callable
from contextlib import suppress
from ctypes import wintypes
from pathlib import Path

from quiltor.infrastructure.platform import directories, system
from quiltor.infrastructure.platform.ports import (
    CredentialVault,
    CredentialVaultBroken,
    CredentialVaultError,
)

#: Unreadable files kept beside the vault. None is ever deleted, so one more is refused.
MAX_SET_ASIDE = 3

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


class RestrictedFileCredentialVault:
    """0600 file fallback for headless systems without a keychain service.

    This is deliberately an adapter, not a hidden fallback inside backup code.
    Deployments that require a hardware/OS keystore can reject this adapter at
    composition time.  It remains necessary for containers and minimal Linux
    machines where no user session owns a Secret Service collection.
    """

    def __init__(self, path: Path) -> None:
        self.path = path

    def _load(self) -> dict[str, str]:
        # Only a missing file is an empty vault. Any other read error leaves as it is: taken
        # for "empty", the next write dropped every other entry (T-523).
        try:
            document = json.loads(self.path.read_text(encoding="utf-8"))
        except (FileNotFoundError, ValueError):
            return {}
        secrets = document.get("secrets") if isinstance(document, dict) else None
        if not isinstance(secrets, dict):
            return {}
        return {str(key): str(value) for key, value in secrets.items()}

    def _save(self, secrets: dict[str, str]) -> None:
        if not secrets:
            self.path.unlink(missing_ok=True)
            return
        self.path.parent.mkdir(parents=True, exist_ok=True)
        payload = json.dumps({"version": 1, "secrets": secrets}, ensure_ascii=False).encode()
        handle = os.open(str(self.path), os.O_CREAT | os.O_WRONLY | os.O_TRUNC, 0o600)
        try:
            # POSIX only; typeshed does not declare it for Windows.
            fchmod = getattr(os, "fchmod", None)
            if fchmod is not None:
                fchmod(handle, 0o600)
            os.write(handle, payload)
        finally:
            os.close(handle)

    def read(self, service: str, account: str) -> str | None:
        with _lock:
            return self._load().get(_key(service, account))

    def write(self, service: str, account: str, secret: str) -> None:
        with _lock:
            secrets = self._load()
            secrets[_key(service, account)] = secret
            self._save(secrets)

    def delete(self, service: str, account: str) -> None:
        with _lock:
            secrets = self._load()
            secrets.pop(_key(service, account), None)
            self._save(secrets)


class WindowsDpapiCredentialVault(RestrictedFileCredentialVault):
    """Per-user DPAPI encrypted file; ciphertext is useless to another user."""

    def __init__(self, path: Path, on_set_aside: Callable[[], None] | None = None) -> None:
        super().__init__(path)
        self.on_set_aside = on_set_aside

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

    def _load(self) -> dict[str, str]:
        # A read error stays an OSError: the file may be readable in a moment, which is no
        # statement about the vault (T-523).
        try:
            stored = self.path.read_bytes()
        except FileNotFoundError:
            # A start that ended while a broken file was being replaced: the old one is aside
            # already, the new one is complete but not in its place yet.
            try:
                self._staged.replace(self.path)
            except FileNotFoundError:
                return {}
            stored = self.path.read_bytes()
        try:
            document = json.loads(self._unprotect(base64.b64decode(stored, validate=True)))
        except ValueError as exc:
            raise CredentialVaultBroken("The Windows credential vault is unreadable.") from exc
        secrets = document.get("secrets") if isinstance(document, dict) else None
        if not isinstance(secrets, dict):
            raise CredentialVaultBroken("The Windows credential vault is unreadable.")
        return {str(key): str(value) for key, value in secrets.items()}

    @property
    def _staged(self) -> Path:
        return self.path.with_name(f"{self.path.name}.new")

    def _encrypted(self, secrets: dict[str, str]) -> bytes:
        clear = json.dumps({"version": 1, "secrets": secrets}, ensure_ascii=False).encode()
        return base64.b64encode(self._protect(clear))

    def _save(self, secrets: dict[str, str]) -> None:
        if not secrets:
            # First: without the file itself, a leftover would be taken for the vault.
            self._staged.unlink(missing_ok=True)
            self.path.unlink(missing_ok=True)
            return
        self.path.parent.mkdir(parents=True, exist_ok=True)
        payload = self._encrypted(secrets)
        handle = os.open(str(self.path), os.O_CREAT | os.O_WRONLY | os.O_TRUNC, 0o600)
        try:
            os.write(handle, payload)
        finally:
            os.close(handle)

    def write(self, service: str, account: str, secret: str) -> None:
        with _lock:
            try:
                super().write(service, account, secret)
            except CredentialVaultBroken:
                self._replace_broken({_key(service, account): secret})

    def _replace_broken(self, secrets: dict[str, str]) -> None:
        """Put the file nobody can read aside and store `secrets` in its place (D-639).

        Whenever this ends, the old file is in its place or the new one is complete: it is
        written in full first, and `_load` finishes what stopped between the two renames.
        """
        aside = self._free_name()
        payload = self._encrypted(secrets)
        with self._staged.open("wb") as handle:
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
        try:
            # A rename keeps the access rights, and the content stays encrypted.
            self.path.rename(aside)
            try:
                self._staged.replace(self.path)
            except OSError:
                # If it is there, another process read in between and has finished it.
                if not os.path.lexists(self.path):
                    aside.rename(self.path)
                    raise
        except OSError:
            # Only beside the old file: alone, the complete new one is what the next read takes.
            if os.path.lexists(self.path):
                with suppress(OSError):
                    self._staged.unlink(missing_ok=True)
            raise
        if self.on_set_aside is not None:
            self.on_set_aside()

    def _free_name(self) -> Path:
        for number in range(1, MAX_SET_ASIDE + 1):
            candidate = self.path.with_name(f"{self.path.name}.broken-{number}")
            if not os.path.lexists(candidate):
                return candidate
        raise CredentialVaultError("Too many unreadable credential files are kept already.")


class MacOsKeychainCredentialVault:
    """macOS login-keychain adapter using the system ``security`` client."""

    def read(self, service: str, account: str) -> str | None:
        result = subprocess.run(
            ["security", "find-generic-password", "-s", service, "-a", account, "-w"],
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
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        if result.returncode:
            raise CredentialVaultError(result.stderr.strip() or "macOS Keychain update failed.")

    def delete(self, service: str, account: str) -> None:
        result = subprocess.run(
            ["security", "delete-generic-password", "-s", service, "-a", account],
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
        return RestrictedFileCredentialVault(file_path)
    if selected not in ("", "auto"):
        raise ValueError(f"Unknown credential backend: {selected}")
    if system.os_name() == "windows":
        return WindowsDpapiCredentialVault(paths.config / "credentials.dpapi", on_set_aside)
    if system.os_name() == "macos" and shutil.which("security"):
        return MacOsKeychainCredentialVault()
    if system.os_name() == "linux" and shutil.which("secret-tool"):
        return LinuxSecretServiceCredentialVault()
    return RestrictedFileCredentialVault(file_path)


__all__ = [
    "InMemoryCredentialVault",
    "LinuxSecretServiceCredentialVault",
    "MacOsKeychainCredentialVault",
    "RestrictedFileCredentialVault",
    "WindowsDpapiCredentialVault",
    "default_credential_vault",
]
