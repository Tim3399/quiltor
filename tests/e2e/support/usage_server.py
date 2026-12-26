"""Quiltor's web server with the usage meter's clock standing still (T-584, F-584-15).

The day and period of the ledger are then the same for the whole spec, whatever the time the
suite runs at: the seeded calls are of "today" and the reset times are known in advance.

    python usage_server.py <ISO time with offset> <apps/web/server.py arguments ...>
"""

from __future__ import annotations

import runpy
import sys
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]

if __name__ == "__main__":
    sys.path.insert(0, str(ROOT / "src"))
    from quiltor.bootstrap import web

    now = datetime.fromisoformat(sys.argv.pop(1))
    build = web.build_usage_meter

    def build_at_fixed_time(*arguments):
        meter = build(*arguments)
        for part in (meter, meter.policy, meter.ledger):
            part._clock = lambda: now
        return meter

    web.build_usage_meter = build_at_fixed_time
    runpy.run_path(str(ROOT / "apps" / "web" / "server.py"), run_name="__main__")
