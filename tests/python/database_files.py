"""Which files count when a test names what lies in a folder of databases."""

from __future__ import annotations

from pathlib import Path


def names_without_leftovers(folder: Path) -> list[str]:
    """The names in a folder, without what a cleanly closed database may leave beside itself.

    SQLite 3.54.0 (Apple's build) keeps an empty -wal and the -shm after the last close, other
    builds remove both (T-604). A -wal with content counts, and so does either without its database.
    """

    names = {path.name for path in folder.iterdir()}

    def left_over(name: str) -> bool:
        if name.removesuffix("-shm").removesuffix("-wal") not in names - {name}:
            return False
        return name.endswith("-shm") or (folder / name).stat().st_size == 0

    return sorted(name for name in names if not left_over(name))
