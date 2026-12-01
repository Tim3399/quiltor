"""NEVER MERGE: T-458 evidence probe, throwaway branch only.

Question: does pywebview's window keep localStorage and cookies between two starts of a
window, and does a second, hidden window delete the first window's cookie? Quiltor is not
involved: a tiny static server on 127.0.0.1 and real pywebview windows, one process per
window, so a "start" is a start.

Every case writes one row (pywebview version, backend, result) and the evidence that the
window really loaded (the server's log with the User-Agent). A window that never loads is
a failure to measure, not an "empty" result; only that turns the run red. An unexpected
result is still a successful measurement.

    python webview_storage_probe.py run --out probe-out
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import secrets
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import urllib.request
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

PORT = int(os.environ.get("PROBE_PORT", "8851"))
VALUE = "probe-value-T458"
COOKIE_NAME = "probe_session"
# Hard limits: the parent kills a window process after RUN_DEADLINE, the window gives up
# itself after WINDOW_DEADLINE. Nothing here waits without a bound.
RUN_DEADLINE = float(os.environ.get("PROBE_RUN_DEADLINE", "75"))
WINDOW_DEADLINE = float(os.environ.get("PROBE_WINDOW_DEADLINE", "45"))
LATE_READ_MS = 2500
POLL = 0.2
FAKE = os.environ.get("PROBE_FAKE", "")

PAGE = """<!doctype html><meta charset="utf-8"><title>probe</title><body>probe
<script>
const q = new URLSearchParams(location.search);
const run = q.get('run'), cs = q.get('case');
function read() { try { return localStorage.getItem('probe'); } catch (e) { return 'ERROR:' + e.name; } }
function write() { try { localStorage.setItem('probe', '__VALUE__'); return null; } catch (e) { return 'ERROR:' + e.name; } }
function report(extra) {
  return fetch('/report', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(Object.assign({ case: cs, run: run }, extra)) });
}
window.checkCookie = (tag) => fetch('/check?case=' + cs + '&tag=' + tag).then(() => null);
if (q.get('mode') === 'storage') {
  const before = read();
  const writeError = run === '1' ? write() : null;
  const afterWrite = read();
  setTimeout(() => report({ before: before, writeError: writeError, afterWrite: afterWrite, late: read() }), __LATE__);
} else {
  report({ ready: true });
}
</script>"""


@dataclass(frozen=True)
class Case:
    name: str
    private_mode: bool
    storage_path: bool  # a fresh folder of its own
    mode: str  # "storage" or "cookie"
    systems: tuple[str, ...]


CASES = (
    Case("private_true", True, False, "storage", ("win32", "darwin")),
    Case("private_false_storage_path", False, True, "storage", ("win32",)),
    Case("private_false_default", False, False, "storage", ("win32", "darwin")),
    Case("private_true_storage_path", True, True, "storage", ("win32",)),
    Case("cookie_hidden_private_true", True, False, "cookie", ("win32",)),
    Case("cookie_hidden_private_false", False, True, "cookie", ("win32",)),
)


# ----------------------------------------------------------------------------- events


class Recorder:
    """An append-only JSON-lines file the server writes and the window processes read."""

    def __init__(self, path: Path) -> None:
        self.path = path
        self._lock = threading.Lock()

    def add(self, **fields) -> None:
        fields["t"] = round(time.time(), 3)
        line = json.dumps(fields) + "\n"
        with self._lock, self.path.open("a", encoding="utf-8") as handle:
            handle.write(line)

    def read(self) -> list[dict]:
        if not self.path.exists():
            return []
        events = []
        for line in self.path.read_text(encoding="utf-8").splitlines():
            try:
                events.append(json.loads(line))
            except ValueError:
                continue  # a line caught half written; the next poll sees it whole
        return events


def token_for(secret: str, case: str) -> str:
    return hashlib.sha256(f"{secret}:{case}".encode()).hexdigest()[:32]


def make_handler(recorder: Recorder, secret: str):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args) -> None:
            pass

        def _send(
            self, body: str, ctype: str = "text/html; charset=utf-8", headers=()
        ) -> None:
            data = body.encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            for key, value in headers:
                self.send_header(key, value)
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self) -> None:
            url = urllib.parse.urlsplit(self.path)
            query = urllib.parse.parse_qs(url.query)
            case = query.get("case", [""])[0]
            run = query.get("run", [""])[0]
            agent = self.headers.get("User-Agent", "")
            if url.path == "/page":
                mode = query.get("mode", ["storage"])[0]
                recorder.add(kind="page", case=case, run=run, ua=agent)
                headers = []
                if mode == "cookie":
                    cookie = f"{COOKIE_NAME}={token_for(secret, case)}; Path=/; HttpOnly; SameSite=Lax"
                    headers.append(("Set-Cookie", cookie))
                body = PAGE.replace("__VALUE__", VALUE).replace(
                    "__LATE__", str(LATE_READ_MS)
                )
                self._send(body, headers=headers)
            elif url.path == "/hidden":
                recorder.add(kind="hidden", case=case, ua=agent)
                self._send("<!doctype html><title>hidden</title><body>hidden window")
            elif url.path == "/check":
                wanted = f"{COOKIE_NAME}={token_for(secret, case)}"
                present = wanted in (self.headers.get("Cookie") or "")
                recorder.add(
                    kind="check",
                    case=case,
                    tag=query.get("tag", [""])[0],
                    cookie_present=present,
                    ua=agent,
                )
                self._send("{}", "application/json")
            else:
                self.send_error(404)

        def do_POST(self) -> None:
            if urllib.parse.urlsplit(self.path).path != "/report":
                self.send_error(404)
                return
            length = int(self.headers.get("Content-Length") or 0)
            try:
                data = json.loads(self.rfile.read(length) or b"{}")
            except ValueError:
                data = {"unreadable": True}
            recorder.add(kind="report", ua=self.headers.get("User-Agent", ""), **data)
            self._send("{}", "application/json")

    return Handler


# ------------------------------------------------------------------- the window process


def wait_for(recorder: Recorder, predicate, deadline: float) -> dict | None:
    while time.monotonic() < deadline:
        for event in recorder.read():
            if predicate(event):
                return event
        time.sleep(POLL)
    return None


def cookie_steps(
    window, recorder: Recorder, case: str, deadline: float, create_hidden
) -> str | None:
    """The first window set the cookie; open a hidden one the way hidden_window.py does."""
    if not wait_for(
        recorder,
        lambda e: e.get("kind") == "report" and e.get("case") == case,
        deadline,
    ):
        return "the first window never reported"

    def check(tag: str) -> bool:
        window.evaluate_js(f"checkCookie('{tag}')")
        found = wait_for(
            recorder,
            lambda e: (
                e.get("kind") == "check"
                and e.get("case") == case
                and e.get("tag") == tag
            ),
            deadline,
        )
        return bool(found)

    if not check("control"):
        return "no control check arrived"
    hidden = create_hidden(f"http://127.0.0.1:{PORT}/hidden?case={case}")
    seen = wait_for(
        recorder,
        lambda e: e.get("kind") == "hidden" and e.get("case") == case,
        deadline,
    )
    time.sleep(3)  # the book view is rendered for seconds in the real export
    try:
        hidden.destroy()
    except Exception as error:  # noqa: BLE001 - recorded, never masks the measurement
        recorder.add(kind="note", case=case, note=f"hidden destroy failed: {error!r}")
    if not seen:
        return "the hidden window never loaded"
    time.sleep(1)
    if not check("after-hidden"):
        return "no after-hidden check arrived"
    return None


def window_main(args) -> int:
    recorder = Recorder(Path(args.out) / "events.jsonl")
    status = Path(args.out) / f"status-{args.case}-{args.run}.json"
    info: dict = {"ok": False, "error": None}
    deadline = time.monotonic() + WINDOW_DEADLINE
    url = (
        f"http://127.0.0.1:{PORT}/page?case={args.case}&run={args.run}&mode={args.mode}"
    )
    try:
        import webview  # pyright: ignore[reportMissingImports]

        kwargs: dict = {"private_mode": args.private_mode == "true"}
        if args.storage_path:
            kwargs["storage_path"] = args.storage_path
        window = webview.create_window("probe", url, width=800, height=600)

        def create_hidden(hidden_url: str):
            return webview.create_window(
                "probe hidden", hidden_url, hidden=True, width=800, height=1000
            )

        def watch(window) -> None:
            try:
                if args.mode == "storage":
                    got = wait_for(
                        recorder,
                        lambda e: (
                            e.get("kind") == "report"
                            and e.get("case") == args.case
                            and e.get("run") == args.run
                        ),
                        deadline,
                    )
                    info["error"] = None if got else "no report before the deadline"
                else:
                    info["error"] = cookie_steps(
                        window, recorder, args.case, deadline, create_hidden
                    )
                info["ok"] = info["error"] is None
            except Exception as error:  # noqa: BLE001
                info["error"] = f"watch failed: {error!r}"
            finally:
                try:
                    window.destroy()
                except Exception:  # noqa: BLE001, S110
                    pass

        webview.start(watch, window, **kwargs)
        guilib = getattr(webview, "guilib", None)
        info["backend"] = {
            "module": getattr(guilib, "__name__", None),
            "is_chromium": getattr(guilib, "is_chromium", None),
        }
    except Exception as error:  # noqa: BLE001
        info["error"] = f"window process failed: {error!r}"
    status.write_text(json.dumps(info), encoding="utf-8")
    return 0 if info["ok"] else 3


# --------------------------------------------------- a stand-in window (no display needed)


def fake_window_main(args) -> int:
    """What the page's script and the window would do, as plain HTTP requests.

    Only for testing the harness itself without a display (PROBE_FAKE). It proves nothing about
    pywebview. Scenarios: "persist" keeps storage between runs when private_mode is false,
    "never-loads" hangs, "drop-cookie" loses the cookie after the hidden window.
    """
    out = Path(args.out)
    if FAKE == "never-loads":
        time.sleep(RUN_DEADLINE * 3)
        return 0
    slot = Path(args.storage_path).name if args.storage_path else "default"
    store_file = out / f"fake-store-{slot}.json"
    keeps = args.private_mode == "false"
    store = json.loads(store_file.read_text()) if keeps and store_file.exists() else {}
    agent = "FakeWindow/1.0"
    base = f"http://127.0.0.1:{PORT}"

    def get(path: str, cookie: str = "") -> str:
        request = urllib.request.Request(
            base + path, headers={"User-Agent": agent, "Cookie": cookie}
        )
        with urllib.request.urlopen(request, timeout=10) as response:
            return response.headers.get("Set-Cookie", "") or ""

    def post(payload: dict) -> None:
        request = urllib.request.Request(
            base + "/report",
            data=json.dumps(payload).encode(),
            headers={"User-Agent": agent, "Content-Type": "application/json"},
        )
        urllib.request.urlopen(request, timeout=10).read()

    set_cookie = get(f"/page?case={args.case}&run={args.run}&mode={args.mode}")
    if args.mode == "storage":
        before = store.get("probe")
        if args.run == "1":
            store["probe"] = VALUE
        current = store.get("probe")
        post(
            {
                "case": args.case,
                "run": args.run,
                "before": before,
                "writeError": None,
                "afterWrite": current,
                "late": current,
            }
        )
        if keeps:
            store_file.write_text(json.dumps(store))
    else:
        cookie = set_cookie.split(";")[0]
        post({"case": args.case, "run": args.run, "ready": True})
        get(f"/check?case={args.case}&tag=control", cookie)
        get(f"/hidden?case={args.case}")
        if FAKE == "drop-cookie" and args.private_mode == "true":
            cookie = ""
        get(f"/check?case={args.case}&tag=after-hidden", cookie)
    status = out / f"status-{args.case}-{args.run}.json"
    status.write_text(json.dumps({"ok": True, "error": None, "backend": "fake"}))
    return 0


# ------------------------------------------------------------------------- the harness


def kill_tree(process: subprocess.Popen) -> None:
    if sys.platform == "win32":
        subprocess.run(
            ["taskkill", "/F", "/T", "/PID", str(process.pid)],
            capture_output=True,
            check=False,
        )
    process.kill()


def run_window(out: Path, case: Case, run: int, storage_path: Path | None) -> dict:
    command = [
        sys.executable,
        str(Path(__file__).resolve()),
        "window",
        "--out", str(out),
        "--case", case.name,
        "--run", str(run),
        "--mode", case.mode,
        "--private-mode", "true" if case.private_mode else "false",
    ]  # fmt: skip
    if storage_path is not None:
        command += ["--storage-path", str(storage_path)]
    logs = out / "logs"
    logs.mkdir(exist_ok=True)
    started = time.monotonic()
    with (logs / f"{case.name}-{run}.log").open("w", encoding="utf-8") as log:
        process = subprocess.Popen(command, stdout=log, stderr=subprocess.STDOUT)
        timed_out = False
        try:
            code = process.wait(timeout=RUN_DEADLINE)
        except subprocess.TimeoutExpired:
            timed_out = True
            kill_tree(process)
            code = process.wait(timeout=15)
    status_file = out / f"status-{case.name}-{run}.json"
    status = json.loads(status_file.read_text()) if status_file.exists() else {}
    return {
        "exit": code,
        "timed_out": timed_out,
        "seconds": round(time.monotonic() - started, 1),
        "status": status,
    }


def pywebview_version() -> str:
    if FAKE:
        return "fake"
    try:
        from importlib.metadata import version

        return version("pywebview")
    except Exception:  # noqa: BLE001
        return "not-installed"


def evaluate(case: Case, events: list[dict], runs: list[dict]) -> dict:
    mine = [e for e in events if e.get("case") == case.name]
    loads = [
        {"run": e.get("run"), "ua": e.get("ua")}
        for e in mine
        if e.get("kind") == "page"
    ]
    hidden = [e.get("ua") for e in mine if e.get("kind") == "hidden"]
    row: dict = {
        "case": case.name,
        "private_mode": case.private_mode,
        "storage_path": "own temp folder" if case.storage_path else "none",
        "loads": loads,
        "hidden_loads": hidden,
        "runs": [
            {k: r[k] for k in ("exit", "timed_out", "seconds")}
            | {"error": r["status"].get("error")}
            for r in runs
        ],
        "backend": next(
            (r["status"].get("backend") for r in runs if r["status"].get("backend")),
            None,
        ),
        "not_measured": None,
        "result": None,
    }
    if case.mode == "storage":
        reports = {e.get("run"): e for e in mine if e.get("kind") == "report"}
        for number in ("1", "2"):
            if not any(item["run"] == number for item in loads):
                row["not_measured"] = f"run {number}: the window never loaded the page"
                return row
            if number not in reports:
                row["not_measured"] = (
                    f"run {number}: the page loaded but sent no report"
                )
                return row
        first, second = reports["1"], reports["2"]
        row["run1"] = {
            k: first.get(k) for k in ("before", "writeError", "afterWrite", "late")
        }
        row["run2"] = {k: second.get(k) for k in ("before", "late")}
        if first.get("afterWrite") != VALUE:
            row["result"] = (
                "storage unusable in run 1 (value not readable after writing it)"
            )
        elif second.get("before") == VALUE:
            row["result"] = "PERSISTED across two starts"
        elif second.get("before") is None and second.get("late") is None:
            row["result"] = "LOST (empty at load and after the delay)"
        else:
            row["result"] = (
                f"UNEXPECTED: at load {second.get('before')!r}, later {second.get('late')!r}"
            )
    else:
        checks = {
            e.get("tag"): e.get("cookie_present")
            for e in mine
            if e.get("kind") == "check"
        }
        if not loads:
            row["not_measured"] = "the first window never loaded the page"
        elif checks.get("control") is not True:
            row["not_measured"] = (
                "control failed: the server did not see the cookie before the hidden window"
            )
        elif not hidden:
            row["not_measured"] = "the hidden window never loaded"
        elif "after-hidden" not in checks:
            row["not_measured"] = "no check after the hidden window arrived"
        else:
            row["cookie_before"] = checks["control"]
            row["cookie_after_hidden_window"] = checks["after-hidden"]
            kept = checks["after-hidden"]
            row["result"] = (
                "cookie KEPT after the hidden window"
                if kept
                else "cookie LOST after the hidden window"
            )
    return row


def harness(out: Path) -> int:
    out.mkdir(parents=True, exist_ok=True)
    recorder = Recorder(out / "events.jsonl")
    recorder.path.write_text("", encoding="utf-8")
    secret = secrets.token_hex(16)
    try:
        server = ThreadingHTTPServer(
            ("127.0.0.1", PORT), make_handler(recorder, secret)
        )
    except OSError as error:
        print(f"Cannot bind 127.0.0.1:{PORT}: {error}", file=sys.stderr)
        return 2
    threading.Thread(target=server.serve_forever, daemon=True).start()
    environment = {
        "pywebview": pywebview_version(),
        "platform": platform.platform(),
        "python": sys.version.split()[0],
        "fake": FAKE or None,
        "run_deadline": RUN_DEADLINE,
        "window_deadline": WINDOW_DEADLINE,
    }
    rows = []
    scratch = Path(tempfile.mkdtemp(prefix="probe-T458-"))
    try:
        for case in CASES:
            if sys.platform not in case.systems:
                rows.append(
                    {
                        "case": case.name,
                        "result": "skipped (not meant for this system)",
                        "not_measured": None,
                    }
                )
                continue
            storage_path = None
            if case.storage_path:
                storage_path = scratch / case.name
                storage_path.mkdir()
            runs = []
            folder_after_first = None
            for number in range(1, 3 if case.mode == "storage" else 2):
                runs.append(run_window(out, case, number, storage_path))
                if number == 1 and storage_path is not None:
                    folder_after_first = storage_path.exists()
                time.sleep(2)  # let the web view's own processes go
            row = evaluate(case, recorder.read(), runs)
            if storage_path is not None:
                row["folder_exists_after_run_1"] = folder_after_first
                row["folder_exists_at_end"] = storage_path.exists()
            row.update(environment)
            rows.append(row)
            print(
                f"{case.name}: {row.get('not_measured') or row.get('result')}",
                flush=True,
            )
    finally:
        server.shutdown()
        shutil.rmtree(scratch, ignore_errors=True)
    (out / "results.jsonl").write_text(
        "".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8"
    )
    (out / "environment.json").write_text(
        json.dumps(environment, indent=2), encoding="utf-8"
    )
    write_summary(out, rows, environment)
    return 1 if any(r.get("not_measured") for r in rows) else 0


def write_summary(out: Path, rows: list[dict], environment: dict) -> None:
    lines = [
        f"### T-458 webview storage probe, {environment['platform']}",
        f"pywebview {environment['pywebview']}, Python {environment['python']}",
        "",
        "| case | private_mode | storage_path | backend | result | folder after run 1 | User-Agent of the loads |",
        "|---|---|---|---|---|---|---|",
    ]
    for row in rows:
        agents = {str(item.get("ua")) for item in row.get("loads", [])} | {
            str(a) for a in row.get("hidden_loads", [])
        }
        backend = row.get("backend")
        backend = backend.get("module") if isinstance(backend, dict) else backend
        outcome = (
            ("NOT MEASURED: " + row["not_measured"])
            if row.get("not_measured")
            else row.get("result")
        )
        lines.append(
            f"| {row['case']} | {row.get('private_mode', '')} | {row.get('storage_path', '')} | {backend} | "
            f"{outcome} | {row.get('folder_exists_after_run_1', '')} | {'; '.join(sorted(agents))[:160]} |"
        )
    (out / "results.md").write_text("\n".join(lines) + "\n", encoding="utf-8")


def main(argv=None) -> int:
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="command", required=True)
    run = sub.add_parser("run")
    run.add_argument("--out", required=True)
    window = sub.add_parser("window")
    for name in ("--out", "--case", "--run", "--mode", "--private-mode"):
        window.add_argument(name, required=True)
    window.add_argument("--storage-path", default="")
    args = parser.parse_args(argv)
    if args.command == "run":
        return harness(Path(args.out).resolve())
    return fake_window_main(args) if FAKE else window_main(args)


if __name__ == "__main__":
    sys.exit(main())
