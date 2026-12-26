"""Staging folders as old as a test needs them."""

from __future__ import annotations

import os
import time
from pathlib import Path

from quiltor.infrastructure.platform.restore_staging import MIN_AGE_SECONDS


def age(folder: Path, seconds: float = MIN_AGE_SECONDS + 60) -> None:
    then = time.time() - seconds
    os.utime(folder, (then, then))
