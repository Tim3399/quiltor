"""Write settled calls into a data folder's usage ledger before its server starts (T-584).

    PYTHONPATH=<repository root>/src python seed_usage_ledger.py <data dir> <host> <ISO time> <sub>=<micro> ...

One settled call per account, dated at the given time, at the given cost in micro-dollars: the ledger the server
then reads is a real one, filled the way a metered call fills it.
"""

from __future__ import annotations

import sys
from datetime import datetime
from pathlib import Path

from quiltor.infrastructure.persistence.assistant_usage import (
    AssistantUsageLedger,
    UsageWindows,
    ledger_path,
)
from quiltor.modules.assistant.usage_cost import UsageTokens

if __name__ == "__main__":
    data, host, at, *spends = sys.argv[1:]
    now = datetime.fromisoformat(at)
    ledger = AssistantUsageLedger(ledger_path(Path(data)), clock=lambda: now)
    for number, spend in enumerate(spends, start=1):
        sub, micro = spend.split("=")
        reservation = ledger.reserve(
            owner_sub=sub,
            host=host,
            job_id=f"seed-{number}",
            call_no=1,
            model="e2e-model",
            held_micro=int(micro),
            price_version="e2e-1",
            runner="seed",
            windows=UsageWindows(now, now, now),
            admit=lambda totals: None,
        )
        assert reservation.call_id is not None
        ledger.settle(reservation.call_id, UsageTokens(input_tokens=1000), int(micro), "ok")
