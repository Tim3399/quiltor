"""`quiltor usage report`: the operator report of the usage ledger (T-584, part g).

Also runnable as `python3 -m quiltor.hosts.cli.usage_report`, which is how it runs inside the
container: the image carries the sources but not the `quiltor` command and its `typer`.

    usage report [--data DIR] [--limits FILE] [--top N]

The ledger is `<data>/assistant-usage.sqlite3`; `<data>` is `--data`, else
`QUILTOR_DATA_DIR`, else `QUILTOR_HOME/data`, else `~/.quiltor/data`. The limits file is
`--limits`, else `QUILTOR_ASSISTANT_LIMITS_FILE`.

Exit codes and their one line (on stderr):

* 0: the report.
* 1: `No usage ledger at <path>: ...`. No server-engine call has been recorded there.
* 2: `Limits file <path> ...`: the file is named but missing, unreadable or invalid. The server
  refuses the server engine in that state as well (T-584 p3); fix the file first.

Without a limits file (nothing named) the report is printed, with anchor day 1 and a line
saying that no month limit applies; exit 0.
"""

from __future__ import annotations

import argparse
import os
import sys
from collections.abc import Callable, Mapping, Sequence
from datetime import UTC, datetime
from pathlib import Path
from typing import TextIO

from quiltor.infrastructure.inference.usage_limits_file import LIMITS_FILE_VARIABLE
from quiltor.infrastructure.persistence.assistant_usage import ledger_path
from quiltor.infrastructure.persistence.assistant_usage_report import build_report, format_report
from quiltor.modules.assistant.usage_limits import LimitsInvalid, UsageLimits, parse_usage_limits

NO_LEDGER = 1
BAD_LIMITS = 2


def data_dir(environ: Mapping[str, str], given: str | None) -> Path:
    if given:
        return Path(given).expanduser()
    if environ.get("QUILTOR_DATA_DIR"):
        return Path(environ["QUILTOR_DATA_DIR"]).expanduser()
    home = environ.get("QUILTOR_HOME") or str(Path.home() / ".quiltor")
    return Path(home).expanduser() / "data"


def _limits(path: Path) -> UsageLimits | str:
    """The parsed file, or the line that says why there is none."""
    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return f"Limits file {path} is missing."
    except OSError as exc:
        return f"Limits file {path} cannot be read: {exc.strerror or exc}."
    parsed = parse_usage_limits(text)
    if isinstance(parsed, LimitsInvalid):
        first = parsed.errors[0]
        return f"Limits file {path} is not valid: {first.pointer or '/'}: {first.message}"
    return parsed


def run(
    argv: Sequence[str] | None = None,
    *,
    environ: Mapping[str, str] | None = None,
    now: Callable[[], datetime] = lambda: datetime.now(UTC),
    out: TextIO | None = None,
    err: TextIO | None = None,
) -> int:
    environ = os.environ if environ is None else environ
    stdout = out or sys.stdout
    stderr = err or sys.stderr
    parser = argparse.ArgumentParser(
        prog="quiltor usage report",
        description="Top users, today and the running period of the assistant usage ledger.",
    )
    parser.add_argument("--data", help="Data folder that holds assistant-usage.sqlite3.")
    parser.add_argument("--limits", help=f"Limits file; default: {LIMITS_FILE_VARIABLE}.")
    parser.add_argument("--top", type=int, default=10, help="How many users to list (10).")
    args = parser.parse_args(argv)

    limits: UsageLimits | None = None
    named = args.limits or environ.get(LIMITS_FILE_VARIABLE, "").strip()
    if named:
        loaded = _limits(Path(named).expanduser())
        if isinstance(loaded, str):
            print(loaded, file=stderr)
            return BAD_LIMITS
        limits = loaded

    ledger = ledger_path(data_dir(environ, args.data))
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
