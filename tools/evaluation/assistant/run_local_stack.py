#!/usr/bin/env python3
"""Start an isolated Quiltor + llama.cpp stack and run the real-model evaluation."""

from __future__ import annotations

import argparse
import json
import os
import re
import socket
import statistics
import subprocess
import sys
import tempfile
import time
import urllib.request
from datetime import datetime
from pathlib import Path
from typing import IO

ROOT = Path(__file__).resolve().parents[3]
EVALUATION_ROOT = Path(__file__).resolve().parent

# Exit codes: the verdict of the run, distinguishable from a broken tool.
EXIT_PASSED = 0
EXIT_FAILED = 1
EXIT_TOOL_ERROR = 2
EXIT_DISTURBED = 3

# llama.cpp logs one generation line per finished task, for example
# "... |        eval time =  130020.08 ms /   343 tokens (... 2.64 tokens per second)".
# The "prompt eval time" line measures prompt processing and is not counted.
_EVAL_RATE = re.compile(r"(?<!prompt )\beval time\s*=.*?([0-9]+(?:\.[0-9]+)?) tokens per second")
# Tasks measured before --min-tokens-per-second judges the run.
RATE_JUDGE_AFTER_TASKS = 3


class DisturbedMeasurement(Exception):
    """The generation rate is far below the reference; the run is not judged."""


def generation_rates(text: str) -> list[float]:
    return [float(match.group(1)) for match in _EVAL_RATE.finditer(text)]


def rate_summary(rates: list[float]) -> str:
    if not rates:
        return "Token rate: no generation measured (tasks: 0)"
    return (
        f"Token rate: median {statistics.median(rates):.2f} tokens/s, "
        f"minimum {min(rates):.2f} tokens/s (tasks: {len(rates)})"
    )


def read_text(path: Path) -> str:
    try:
        return path.read_text(errors="replace")
    except OSError:
        return ""


def check_rate(runtime_log: Path, minimum: float | None) -> None:
    if minimum is None:
        return
    rates = generation_rates(read_text(runtime_log))
    if len(rates) >= RATE_JUDGE_AFTER_TASKS:
        median = statistics.median(rates[:RATE_JUDGE_AFTER_TASKS])
        if median < minimum:
            raise DisturbedMeasurement(
                f"median {median:.2f} tokens/s over the first {RATE_JUDGE_AFTER_TASKS} "
                f"tasks is below {minimum:.2f}"
            )


def command_for(path: Path) -> list[str]:
    """A Python script runs through this interpreter; anything else directly."""
    return [sys.executable, str(path)] if path.suffix == ".py" else [str(path)]


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def shipped_runtime() -> Path:
    """`llama-server` of the pin the product ships; see pinned_runtime.py."""
    sys.path.insert(0, str(EVALUATION_ROOT))
    from pinned_runtime import pinned_runtime

    return pinned_runtime()


def wait_for(url: str, process: subprocess.Popen[str], timeout: int, label: str) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise RuntimeError(f"{label} exited early with code {process.returncode}")
        try:
            with urllib.request.urlopen(url, timeout=1) as response:
                if response.status == 200:
                    return
        except Exception:  # noqa: BLE001 - any probe failure means "not ready yet"
            time.sleep(0.25)
    raise RuntimeError(f"{label} did not become ready within {timeout} seconds")


def stop(process: subprocess.Popen[str] | None) -> None:
    if process is None or process.poll() is not None:
        return
    process.terminate()
    try:
        process.wait(timeout=8)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait(timeout=3)


def tail(path: Path, lines: int = 40) -> str:
    return "\n".join(read_text(path).splitlines()[-lines:])


def close(stream: IO[str] | None) -> None:
    if stream is not None and not stream.closed:
        stream.close()


def run_scenarios(
    command: list[str], env: dict[str, str], runtime_log: Path, minimum: float | None
) -> int:
    process = subprocess.Popen(command, cwd=ROOT, env=env, text=True)
    try:
        while process.poll() is None:
            check_rate(runtime_log, minimum)
            time.sleep(1)
        check_rate(runtime_log, minimum)
        return process.returncode
    finally:
        stop(process)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runs", type=int, default=1, choices=range(1, 4), metavar="1..3")
    parser.add_argument(
        "--case", action="append", dest="cases", help="Run only this evaluation case; repeatable."
    )
    parser.add_argument("--model", type=Path, default=ROOT / "models" / "Qwen3-4B-Q4_K_M.gguf")
    parser.add_argument(
        "--runtime",
        type=Path,
        help="Another llama-server; the default is the shipped pin, downloaded on first use.",
    )
    parser.add_argument(
        "--report-dir",
        type=Path,
        default=ROOT / "reports" / "assistant-eval",
        help="Directory for persistent JSON run/comparison reports.",
    )
    parser.add_argument(
        "--min-tokens-per-second",
        type=float,
        help=(
            "Abort as a disturbed measurement (exit 3) when the median generation rate "
            f"of the first {RATE_JUDGE_AFTER_TASKS} tasks is below this value."
        ),
    )
    parser.add_argument(
        "--job-timeout",
        type=float,
        # None keeps run_scenarios.py's DEFAULT_JOB_TIMEOUT, so the value lives in one place.
        default=None,
        help="Seconds on the clock one assistant job may take; passed to run_scenarios.py.",
    )
    # Test hooks: stand-ins for the application, the seed and the scenario runner.
    parser.add_argument(
        "--app", type=Path, default=ROOT / "apps" / "web" / "server.py", help=argparse.SUPPRESS
    )
    parser.add_argument(
        "--seed",
        type=Path,
        default=EVALUATION_ROOT / "seed_synthetic_world.py",
        help=argparse.SUPPRESS,
    )
    parser.add_argument(
        "--scenarios",
        type=Path,
        default=EVALUATION_ROOT / "run_scenarios.py",
        help=argparse.SUPPRESS,
    )
    args = parser.parse_args()
    if args.runtime is None and args.model.is_file():
        try:
            args.runtime = shipped_runtime()
        except Exception as error:  # noqa: BLE001 - any failed fetch ends the run the same way
            print(f"Pinned llama.cpp runtime not fetched: {error}", file=sys.stderr)
            return EXIT_TOOL_ERROR
    if args.runtime is None or not args.runtime.is_file() or not args.model.is_file():
        print(
            "Bundled llama.cpp runtime/model missing. Run: python3 -m quiltor.infrastructure.inference.installer --runtime llamacpp",
            file=sys.stderr,
        )
        return EXIT_TOOL_ERROR

    runtime_process: subprocess.Popen[str] | None = None
    app_process: subprocess.Popen[str] | None = None
    runtime_stream: IO[str] | None = None
    app_stream: IO[str] | None = None
    with tempfile.TemporaryDirectory(prefix="quiltor-assistant-eval-") as temporary:
        data = Path(temporary)
        runtime_log, app_log = data / "runtime.log", data / "server.log"
        runtime_port, app_port = free_port(), free_port()
        env = {
            **os.environ,
            "QUILTOR_DATA_DIR": str(data),
            "QUILTOR_AI_URL": f"http://127.0.0.1:{runtime_port}",
        }
        try:
            world_id = subprocess.check_output(
                command_for(args.seed),
                cwd=ROOT,
                env=env,
                text=True,
            ).strip()
            runtime_stream = runtime_log.open("w")
            runtime_process = subprocess.Popen(
                [
                    *command_for(args.runtime),
                    "-m",
                    str(args.model),
                    "--host",
                    "127.0.0.1",
                    "--port",
                    str(runtime_port),
                    "-c",
                    "8192",
                    "--jinja",
                ],
                cwd=ROOT,
                stdout=runtime_stream,
                stderr=subprocess.STDOUT,
                text=True,
            )
            wait_for(
                f"http://127.0.0.1:{runtime_port}/health", runtime_process, 120, "llama.cpp runtime"
            )
            app_stream = app_log.open("w")
            app_process = subprocess.Popen(
                [
                    *command_for(args.app),
                    str(app_port),
                    "--no-open",
                ],
                cwd=ROOT,
                env=env,
                stdout=app_stream,
                stderr=subprocess.STDOUT,
                text=True,
            )
            wait_for(
                f"http://127.0.0.1:{app_port}/api/version", app_process, 30, "Quiltor test server"
            )
            command = [
                *command_for(args.scenarios),
                "--base",
                f"http://127.0.0.1:{app_port}",
                "--world",
                world_id,
            ]
            if args.job_timeout is not None:
                command.extend(["--job-timeout", str(args.job_timeout)])
            for case in args.cases or []:
                command.extend(["--case", case])
            stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
            run_results = []
            for run in range(1, args.runs + 1):
                print(f"\n=== Local assistant evaluation {run}/{args.runs} ===", flush=True)
                output = args.report_dir / f"{stamp}-run-{run}.json"
                code = run_scenarios(
                    [*command, "--output", str(output)],
                    env,
                    runtime_log,
                    args.min_tokens_per_second,
                )
                # run_scenarios.py exits 1 on a red case and still writes its report;
                # a missing report or any other code means the tool itself broke.
                if code not in (0, 1) or not output.is_file():
                    raise RuntimeError(f"run_scenarios.py exited with code {code} without a report")
                run_results.append(json.loads(output.read_text()))
            comparison = {
                "createdAt": datetime.now().isoformat(),
                "runs": args.runs,
                "allPassed": all(
                    item["passed"] == item["total"] and item["worldStateUnchanged"]
                    for item in run_results
                ),
                "passed": [item["passed"] for item in run_results],
                "totals": [item["total"] for item in run_results],
                "validProposalWithoutRepairRates": [
                    item["validProposalWithoutRepairRate"] for item in run_results
                ],
                "averageScenarioSeconds": [
                    round(
                        sum(report["seconds"] for report in item["reports"])
                        / max(1, len(item["reports"])),
                        2,
                    )
                    for item in run_results
                ],
                "runReports": [f"{stamp}-run-{run}.json" for run in range(1, args.runs + 1)],
            }
            args.report_dir.mkdir(parents=True, exist_ok=True)
            comparison_path = args.report_dir / f"{stamp}-comparison.json"
            comparison_path.write_text(json.dumps(comparison, ensure_ascii=False, indent=2) + "\n")
            print(f"\nComparison report: {comparison_path}", flush=True)
            result = EXIT_PASSED if comparison["allPassed"] else EXIT_FAILED
        except DisturbedMeasurement as exc:
            print(
                f"\nMeasurement disturbed, not judged (Messung gestört, nicht gewertet): {exc}",
                file=sys.stderr,
            )
            result = EXIT_DISTURBED
        except KeyboardInterrupt:
            print("\nEvaluation interrupted.", file=sys.stderr)
            result = EXIT_TOOL_ERROR
        except Exception as exc:  # noqa: BLE001 - any failure is a tool error with logs
            print(f"\nEvaluation failed: {exc}", file=sys.stderr)
            print(f"\n--- runtime.log ---\n{tail(runtime_log)}", file=sys.stderr)
            print(f"\n--- server.log ---\n{tail(app_log)}", file=sys.stderr)
            result = EXIT_TOOL_ERROR
        finally:
            # Stop and wait for both processes and close their log handles before
            # TemporaryDirectory removes the folder: Windows refuses to delete open files.
            stop(app_process)
            stop(runtime_process)
            close(app_stream)
            close(runtime_stream)
            print(rate_summary(generation_rates(read_text(runtime_log))), flush=True)
    return result


if __name__ == "__main__":
    sys.exit(main())
