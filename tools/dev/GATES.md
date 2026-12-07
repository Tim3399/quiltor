# Gate container `quiltor-gates`

Heavy local checks (vitest, `npm run check`, tsc, Playwright specs with their own server,
`mutate.mjs` counter-checks, Python modules, reproductions) run in one shared Docker container,
not directly on Windows (T-496, D-568). The container's CPU and memory limit caps the **sum**
of all runs from all worktrees.

## Run a check

From the worktree under test:

```bash
node tools/dev/gate.mjs -- npx vitest run packages/client/src/foo.test.ts
node tools/dev/gate.mjs --log C:/Users/timra/git/quiltor-kb/logs check -- npm run check
node tools/dev/gate.mjs -- py -m unittest tests.python.test_foo   # see "Python" below
```

- The command runs in the container at the same path below the checkout (`/repo/...`).
- `--log <dir> <name>` writes `<dir>/<name>-<sha8>.log` with the first and last line of
  `implementer/gates.sh`: `SHA … dirty=… start … cmd: …` and `SHA … dirty=… end … exit …`.
  A changed commit or a dirty tree makes the run invalid (exit 3).
- The command's exit code is passed through. Exit 2: usage error. Exit 4: Docker is not
  reachable. There is **no** local fallback.
- The first run after `package-lock.json` changes installs node_modules for Linux once
  (`npm ci`, a download: rule 2, report it first). Parallel first runs wait for one install.
- Python: the image has Python 3.12 as `python`/`python3` (not `py`) and the project's
  dependencies; `PYTHONPATH=src` is set, so the worktree's own sources are imported.
  Example: `node tools/dev/gate.mjs -- python -m unittest discover -s tests/python -t tests/python -p test_foo.py`.
- Git inside the container is not used: the `.git` file of a worktree names a Windows path.
  gate.mjs reads SHA and dirty state on the host.

## Build and start

```bash
node tools/dev/gate.mjs --print-build    # prints the docker build command, versions from their source files
```

Run the printed command from the main checkout. `QUILTOR_GATES_PYTHON=3.12.10` switches the
Python image (default `3.12.14`, already pulled). A new Playwright, Rust or Node version means
a rebuild, which downloads: report it first.

The first `gate.mjs` call starts the container if it is not running:
`docker run -d --name quiltor-gates --cpus=<cpus> --memory=<memory> …`, with the main checkout
mounted at `/repo` and the volume `quiltor-gates-nm` at `/nm`. Only the main checkout and the
worktrees below it (`.claude/worktrees/*`) can be checked.

## Change the limits

Edit `tools/dev/gates.limits.json` (`cpus`, `memory` such as `"8g"`; swap equals memory), then
recreate the container while no run is active:

```bash
docker rm -f quiltor-gates
```

The next `gate.mjs` call starts it with the new limits. `docker stats quiltor-gates` shows the
load against the limit.

## Clean up node_modules

All Linux node_modules live in the volume `quiltor-gates-nm`, one directory per lock hash
(`/nm/<hash>`; the hash is the first 16 hex digits of the SHA-256 of `package-lock.json`).
Docker cannot attach a new volume to a running container, so one volume with one directory per
hash replaces one volume per hash.

```bash
docker exec quiltor-gates sh -c "du -sh /nm/*"                 # list
docker exec quiltor-gates rm -rf /nm/<hash> /nm/<hash>.lock     # remove one
docker rm -f quiltor-gates && docker volume rm quiltor-gates-nm # remove all
```

## Not in the container: Windows-bound checks

These run on GitHub's Windows runner (push to `int/*`, rule 30) or in the final run:

- real windows: `window_smoke`, pywebview, the tray;
- Windows paths: WinError cases, 8.3 short names, drive letters, `\\?\` paths;
- Windows process access (kernel32, process lists by PID);
- GPU / WebLLM (step 2c of the final run);
- Firefox: `editor-navigation-keys.spec.ts` (T-454); the image has Chromium only;
- the CI-only linters (actionlint, hadolint, shellcheck, osv-scanner, cargo-deny).
