"""Quiltor behind a compressing reverse proxy, for the browser tests in tests/e2e-proxy (T-339).

Starts the real server with QUILTOR_PUBLIC_URL set to the proxy's address, so the origin check is
on as on a hosted instance, and the proxy of --proxy in a container before it. Both proxies take
the same way: the configuration is the version stage's (tests/proxy), only its two addresses are
filled in, and the image is pinned by digest.

On Linux the container uses the host's network, so Quiltor stays on the loopback address. Docker
on macOS and Windows has no such network; there the port is published and the container reaches
the host by Docker's name for it.

Runs until it is stopped; Playwright's webServer starts and stops it.
"""

from __future__ import annotations

import argparse
import os
import signal
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "src"))

from quiltor.infrastructure.platform import system  # noqa: E402

CONFIGURATIONS = ROOT / "tests" / "proxy"


class Proxy:
    def __init__(self, image: str, configuration: str, target: str, listen: str, listens: str):
        self.image, self.configuration, self.target = image, configuration, target
        # The line that names the port in tests/proxy, and the same line for another port.
        self.listen, self.listens = listen, listens


PROXIES = {
    "caddy": Proxy(
        "caddy@sha256:ba5419d52b77fc3e52d78418342ed27f009d9d36dbae790d12a5dfbbde1b4ab7",
        "Caddyfile",
        "/etc/caddy/Caddyfile",
        ":80 {",
        ":{port} {{",
    ),
    "nginx": Proxy(
        "nginx@sha256:30f1c0d78e0ad60901648be663a710bdadf19e4c10ac6782c235200619158284",
        "nginx.conf",
        "/etc/nginx/conf.d/default.conf",
        "listen 80;",
        "listen {port};",
    ),
}
UPSTREAM = "app:8000"


def configuration(proxy: Proxy, *, listen: int, upstream: str) -> str:
    """The stage's configuration with its port and its upstream filled in, and nothing else."""
    text = (CONFIGURATIONS / proxy.configuration).read_text(encoding="utf-8")
    for old, new in ((proxy.listen, proxy.listens.format(port=listen)), (UPSTREAM, upstream)):
        if text.count(old) != 1:
            sys.exit(f"proxy_stack: tests/proxy/{proxy.configuration} does not name {old!r} once.")
        text = text.replace(old, new)
    return text


def container_command(
    proxy: Proxy, name: str, file: Path, port: int, app_port: int, *, host_network: bool
) -> list[str]:
    file.write_text(
        configuration(proxy, listen=port, upstream=f"127.0.0.1:{app_port}")
        if host_network
        else configuration(proxy, listen=80, upstream=f"host.docker.internal:{app_port}"),
        encoding="utf-8",
    )
    network = ["--network", "host"] if host_network else ["-p", f"127.0.0.1:{port}:80"]
    return [
        *("docker", "run", "--rm", "--name", name, *network),
        *("-v", f"{file}:{proxy.target}:ro", proxy.image),
    ]


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--proxy", choices=sorted(PROXIES), required=True)
    parser.add_argument("--port", type=int, required=True, help="the proxy's port")
    parser.add_argument("--app-port", type=int, required=True, help="Quiltor's own port")
    args = parser.parse_args()

    data = Path(tempfile.mkdtemp(prefix="quiltor-proxy-e2e-"))
    environment = {
        **os.environ,
        "PYTHONPATH": str(ROOT / "src"),
        "QUILTOR_HOME": str(data),
        "QUILTOR_DATA_DIR": str(data),
        "QUILTOR_PUBLIC_URL": f"http://127.0.0.1:{args.port}",
    }
    for name in ("QUILTOR_AI_URL", "QUILTOR_AI_KEY", "QUILTOR_MODELS_DIR"):
        environment.pop(name, None)
    container = f"quiltor-e2e-{args.proxy}-{args.port}"
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    processes = [
        subprocess.Popen(
            [
                *(sys.executable, str(ROOT / "apps/web/server.py")),
                *(str(args.app_port), "--no-open"),
            ],
            env=environment,
            cwd=ROOT,
        )
    ]
    try:
        command = container_command(
            PROXIES[args.proxy],
            container,
            data / PROXIES[args.proxy].configuration,
            args.port,
            args.app_port,
            host_network=system.os_name() == "linux",
        )
        processes.append(subprocess.Popen(command, cwd=ROOT))
        while all(process.poll() is None for process in processes):
            time.sleep(0.5)
        sys.exit(f"proxy_stack: stopped, exit codes {[p.returncode for p in processes]}")
    except KeyboardInterrupt:
        pass
    finally:
        # By name: ending `docker run` alone may leave the container behind.
        subprocess.run(["docker", "rm", "-f", container], capture_output=True, check=False)
        for process in processes:
            process.terminate()
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                process.kill()


if __name__ == "__main__":
    main()
