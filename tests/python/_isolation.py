"""Keeps the Python suite away from the folders of the person at this machine (D-T-527-2).

Every test module imports this before anything of Quiltor's. It is a module of its own, not
code in ``__init__.py``: ``unittest discover -s tests/python -t tests/python`` never imports
that package file. ``test_isolation.py`` fails when a module leaves the import out.

The process, and every process a test starts from it, gets a home folder of its own. In it
QUILTOR_HOME is set and QUILTOR_DATA_DIR and QUILTOR_MODELS_DIR are not, so data, models,
settings and sign-ins all lie below that one folder, in the layout most users have. So does the
temp folder: a test that ends a restore hard leaves the staging folder behind, and in the system
temp it would stay there (T-571).
"""

from __future__ import annotations

import atexit
import contextlib
import os
import shutil
import site
import sys
import tempfile
from pathlib import Path

ROOT_VARIABLE = "QUILTOR_TEST_ROOT"
# Names of real files and folders that would win over the home folder above.
MACHINE_PATHS = (
    "QUILTOR_DATA_DIR",
    "QUILTOR_MODELS_DIR",
    "QUILTOR_LOG_FILE",
    "QUILTOR_AI_BINARY",
    "QUILTOR_AI_MODEL",
    "QUILTOR_AI_KEY_FILE",
    "QUILTOR_ASSISTANT_LIMITS_FILE",
)
# Read once, at import: too late to redirect afterwards.
_READS_AT_IMPORT = "quiltor.infrastructure.persistence.sqlite.config"


def _keep_tools_working(environment: dict[str, str], home: Path) -> None:
    """Programs the tests run look into the real home folder for these; they only read them."""
    environment.setdefault("PYTHONUSERBASE", site.getuserbase())
    if (home / ".gitconfig").is_file():
        environment.setdefault("GIT_CONFIG_GLOBAL", str(home / ".gitconfig"))
    caches = (
        Path(environment.get("LOCALAPPDATA", home / "AppData" / "Local")),
        home / "Library" / "Caches",
        Path(environment.get("XDG_CACHE_HOME", home / ".cache")),
    )
    for cache in caches:
        if (cache / "ms-playwright").is_dir():
            environment.setdefault("PLAYWRIGHT_BROWSERS_PATH", str(cache / "ms-playwright"))


def isolated(environment: dict[str, str], root: Path) -> dict[str, str]:
    """`environment` with every folder Quiltor may write to below `root`."""
    result = {name: value for name, value in environment.items() if name not in MACHINE_PATHS}
    _keep_tools_working(result, Path.home())
    home = root / "home"
    # Short: a socket path below it may not be longer than about a hundred characters.
    temp = str(root / "t")
    result.update(
        {
            ROOT_VARIABLE: str(root),
            "QUILTOR_HOME": str(root / "quiltor"),
            "QUILTOR_CREDENTIAL_BACKEND": "file",
            "HOME": str(home),
            "USERPROFILE": str(home),
            "APPDATA": str(home / "AppData" / "Roaming"),
            "LOCALAPPDATA": str(home / "AppData" / "Local"),
            "XDG_CONFIG_HOME": str(home / ".config"),
            "XDG_CACHE_HOME": str(home / ".cache"),
            "XDG_DATA_HOME": str(home / ".local" / "share"),
            "XDG_STATE_HOME": str(home / ".local" / "state"),
            "TMPDIR": temp,
            "TEMP": temp,
            "TMP": temp,
        }
    )
    return result


def _remove(root: Path, owner: int) -> None:
    if os.getpid() == owner:  # not in a forked child
        _close_process_locks()
        shutil.rmtree(root, ignore_errors=True)


def _close_process_locks() -> None:
    """The lock adapter keeps its lock files open until the process ends (F-536-1). On
    Windows an open file keeps its folder, so the run's folder stayed in %TEMP%."""
    system = sys.modules.get("quiltor.infrastructure.platform.system")
    if system is not None:
        with contextlib.suppress(Exception):
            system.process_locks().close_for_tests()


def _isolate() -> None:
    if os.environ.get(ROOT_VARIABLE):
        return  # started by a test, inside the folder of that run
    if _READS_AT_IMPORT in sys.modules:
        raise RuntimeError("Import _isolation before anything of quiltor's.")
    root = Path(tempfile.mkdtemp(prefix="quiltor-tests-")).resolve()
    environment = isolated(dict(os.environ), root)
    for name in ("QUILTOR_HOME", "HOME", "APPDATA", "LOCALAPPDATA", "TMPDIR"):
        Path(environment[name]).mkdir(parents=True, exist_ok=True)
    os.environ.clear()
    os.environ.update(environment)
    tempfile.tempdir = None  # mkdtemp above cached the system temp
    atexit.register(_remove, root, os.getpid())


_isolate()
