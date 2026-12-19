"""Stand-in for llama-server, the Quiltor server, the seed and run_scenarios.py.

The role comes from the file name a test copies this script to, so that one script
serves every slot of run_local_stack.py. STAND_IN_MODE picks the scenario verdict:
"pass", "fail" or "crash". STAND_IN_RATE is the generation rate the runtime logs.
"""

from __future__ import annotations

import json
import os
import sys
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from socketserver import TCPServer


class _Ok(BaseHTTPRequestHandler):
    def do_GET(self) -> None:
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"{}")

    def log_message(self, format: str, *args: object) -> None:
        pass


class _Server(HTTPServer):
    def server_bind(self) -> None:
        # HTTPServer.server_bind asks socket.getfqdn for a reverse lookup of the address;
        # on the macOS runners that lookup outlasted run_local_stack's 30-second wait.
        TCPServer.server_bind(self)
        self.server_name, self.server_port = "127.0.0.1", self.server_address[1]


def serve(port: int) -> None:
    _Server(("127.0.0.1", port), _Ok).serve_forever()


def runtime() -> None:
    port = int(sys.argv[sys.argv.index("--port") + 1])
    rate = float(os.environ.get("STAND_IN_RATE", "9.5"))
    for task in range(4):
        print(
            f"slot print_timing: id  3 | task {task} | prompt eval time =   1000.00 ms /"
            "   40 tokens (   25.00 ms per token,    40.00 tokens per second)"
        )
        print(
            f"slot print_timing: id  3 | task {task} |        eval time =   1000.00 ms /"
            f"   10 tokens (  100.00 ms per token,     {rate:.2f} tokens per second)"
        )
    sys.stdout.flush()
    serve(port)


def scenarios() -> None:
    mode = os.environ.get("STAND_IN_MODE", "pass")
    if mode == "crash":
        raise SystemExit(5)
    passed = mode == "pass"
    output = Path(sys.argv[sys.argv.index("--output") + 1])
    output.parent.mkdir(parents=True, exist_ok=True)
    result = {
        "passed": 2 if passed else 1,
        "total": 2,
        "worldStateUnchanged": True,
        "validProposalWithoutRepairRate": 1.0,
        "reports": [{"seconds": 1.0}, {"seconds": 1.0}],
    }
    output.write_text(json.dumps(result))
    time.sleep(1.5)  # give the rate check a turn while the scenarios run
    raise SystemExit(0 if passed else 1)


def main() -> None:
    role = Path(sys.argv[0]).stem
    if role == "runtime":
        runtime()
    elif role == "app":
        serve(int(sys.argv[1]))
    elif role == "seed":
        print("stand-in-world")
    elif role == "scenarios":
        scenarios()
    else:
        raise SystemExit(f"unknown stand-in role {role!r}")


if __name__ == "__main__":
    main()
