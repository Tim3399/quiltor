"""The first run of the mirror ledger: adopt what Quiltor wrote before, from the database."""

from __future__ import annotations

from pathlib import Path

from quiltor.domain.manuscript import chapters_in_tree_order
from quiltor.infrastructure.persistence import mirror
from quiltor.infrastructure.persistence.sqlite import manuscript as manuscript_store
from quiltor.infrastructure.persistence.sqlite import story_world


def adopt_mirrors(database: Path, manuscript_dir: Path, profile_dir: Path) -> None:
    """Remember every mirror file that is exactly what the database's current state gives.

    Runs before the state changes (a save, a restore): only then are the files on disk the
    ones Quiltor wrote from it. Nothing is loaded when both folders already have a ledger.
    """

    if not database.exists():
        return
    incomplete: mirror.MirrorIncomplete | None = None
    if not mirror.mirrors_adopted(manuscript_dir):
        chapters = chapters_in_tree_order(manuscript_store.load(database))
        try:
            # Also what an earlier release wrote under its own names, so that it is renamed.
            mirror.adopt(
                manuscript_dir,
                {
                    **mirror.manuscript_files(chapters, mirror.earlier_name),
                    **mirror.manuscript_files(chapters),
                },
            )
        except mirror.MirrorIncomplete as error:
            incomplete = error  # the profiles are still adopted
    if not mirror.mirrors_adopted(profile_dir):
        figures = story_world.load(database)
        mirror.adopt(
            profile_dir,
            {
                **mirror.profile_files(figures, mirror.earlier_name),
                **mirror.profile_files(figures),
            },
        )
    if incomplete is not None:
        raise incomplete


__all__ = ["adopt_mirrors"]
