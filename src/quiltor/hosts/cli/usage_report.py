"""`quiltor usage report`: the operator report of the usage ledger (T-584, part g).

Also runnable as `python3 -m quiltor.hosts.cli.usage_report`, which is how it runs inside the
container: the image carries the sources but not the `quiltor` command and its `typer`.

    usage report [--data DIR] [--limits FILE] [--top N]

The ledger is `<data>/assistant-usage.sqlite3`; `<data>` is `--data`, else the folder the
server would use in the same environment (`SQLitePaths.from_environment`). The limits file is
`--limits`, else `QUILTOR_ASSISTANT_LIMITS_FILE`, and is read by the server's own loader.

Exit codes and their one line (on stderr):

* 0: the report.
* 1: `No usage ledger at <path>: ...`. No server-engine call has been recorded there.
* 2: `Limits file <path> ...`: the file is named but missing, unreadable, too large or invalid.
  A server starting with it refuses the server engine (T-584 p3); fix the file first.

Without a limits file (nothing named) the report is printed, with anchor day 1 and a line
saying that no month limit applies; exit 0.
"""

from __future__ import annotations

import argparse
import os
import sys
from collections.abc import Callable, Sequence
from datetime import UTC, datetime
from pathlib import Path
from typing import TextIO

from quiltor.infrastructure.inference.usage_limits_file import (
    LIMITS_FILE_VARIABLE,
    LimitsRefusal,
    load_usage_limits,
)
from quiltor.infrastructure.persistence.assistant_usage import ledger_path
from quiltor.infrastructure.persistence.assistant_usage_report import build_report, format_report
from quiltor.infrastructure.persistence.sqlite.config import SQLitePaths
from quiltor.modules.assistant.usage_limits import UsageLimits

NO_LEDGER = 1
BAD_LIMITS = 2


def _data_dir(given: str | None) -> Path:
    return Path(given).expanduser() if given else SQLitePaths.from_environment().data


def _limits_path(given: str | None) -> Path | None:
    if given:
        return Path(given).expanduser()
    # As the server takes it: the variable names the file literally.
    named = os.environ.get(LIMITS_FILE_VARIABLE, "").strip()
    return Path(named) if named else None


def run(
    argv: Sequence[str] | None = None,
    *,
    now: Callable[[], datetime] = lambda: datetime.now(UTC),
    out: TextIO | None = None,
    err: TextIO | None = None,
) -> int:
    stdout = out or sys.stdout
    stderr = err or sys.stderr
    parser = argparse.ArgumentParser(
        prog="quiltor usage report",
        description="Top users, today and the running period of the assistant usage ledger.",
    )
    parser.add_argument(
        "--data", help="Data folder that holds assistant-usage.sqlite3; default: the server's."
    )
    parser.add_argument("--limits", help=f"Limits file; default: {LIMITS_FILE_VARIABLE}.")
    parser.add_argument("--top", type=int, default=10, help="How many users to list (10).")
    args = parser.parse_args(argv)

    limits: UsageLimits | None = None
    limits_path = _limits_path(args.limits)
    if limits_path is not None:
        loaded = load_usage_limits(limits_path)
        if isinstance(loaded, LimitsRefusal):
            print(f"Limits file {limits_path} {loaded.detail}.", file=stderr)
            return BAD_LIMITS
        limits = loaded

    ledger = ledger_path(_data_dir(args.data))
    if not ledger.is_file():
        print(
            f"No usage ledger at {ledger}: no server-engine call has been recorded there.",
            file=stderr,
        )
        return NO_LEDGER

    stdout.write(format_report(build_report(ledger, limits, now(), args.top)))
    return 0


def main() -> None:
    raise SystemExit(run())


if __name__ == "__main__":
    main()
