"""Narrow an optional result in a test, failing the way assertIsNotNone would.

Store lookups return `T | None`; a test that expects the record to exist reads it
straight away. `present(...)` states that expectation once and gives the checker `T`.
"""

from __future__ import annotations

from quiltor.application.backup_manifest import ManifestFileDescriptor, SnapshotManifest


def present[T](value: T | None) -> T:
    if value is None:
        raise AssertionError("expected a value, got None")
    return value


def described_files(manifest: SnapshotManifest) -> dict[str, ManifestFileDescriptor]:
    """The file records of a V2 manifest, the only format the store writes."""
    described: dict[str, ManifestFileDescriptor] = {}
    for path, record in manifest["files"].items():
        if isinstance(record, str):
            raise AssertionError(f"{path}: a V1 record in a V2 manifest")
        described[path] = record
    return described
