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
node tools/dev/gate.mjs -- python -m unittest discover -s tests/python -t tests/python -p test_foo.py
```

- The command runs in the container at the same path below the checkout (`/repo/...`).
- `--log <dir> <name>` writes `<dir>/<name>-<sha8>.log` with the first and last line of
  `implementer/gates.sh`: `SHA … dirty=… start … cmd: …` and `SHA … dirty=… end … exit …`.
  A changed commit or a dirty tree makes the run invalid (exit 3).
- The command's exit code is passed through. Exit 2: usage error. Exit 4: Docker is not
  reachable. There is **no** local fallback. Exit 5: the container would have to be replaced
  (see below) while checks run in it.
- The first run with a new `package-lock.json` installs node_modules for Linux once (`npm ci`
  in a throwaway container with the same limits, the checkout mounted read-only; a download:
  rule 2, report it first). Parallel first runs wait on a lock directory in the volume.
- Python: the image has Python 3.12 as `python`/`python3` (not `py`) and the project's
  dependencies; `PYTHONPATH=src` is set, so the worktree's own sources are imported.
  Example: `node tools/dev/gate.mjs -- python -m unittest discover -s tests/python -t tests/python -p test_foo.py`.
- Git in the container reads only: the main checkout's `.git` is mounted **read-only** on top
  of `/repo` (D-582: a `git init` with inherited `GIT_DIR` once rewrote the shared config).
  A worktree's `.git` file names a Windows path. The image's `git` (`tools/dev/gates-git.sh`)
  finds the worktree's repository from that file and passes `--git-dir`/`--work-tree` as
  arguments; the run's environment has **no** `GIT_*` variable (F-496-1), so a test's own
  scratch repository (`git init` in a temp folder) stays plain. SHA and dirty state for the
  log are read on the host.
- node_modules are mounted over current worktrees only; `prunable` ones are left out.

## Build and start

```bash
node tools/dev/gate.mjs --print-build    # prints the docker build command, versions from their source files
```

Run the printed command from the main checkout. `QUILTOR_GATES_PYTHON=<x.y.z>` switches the
Python image (default: `releaseToolchains.python` of toolchains.json, 3.12.10, D-572). A new Playwright, Rust or Node version means
a rebuild, which downloads: report it first.

The first `gate.mjs` call starts the container. It runs with Docker's default isolation: no
added capability, not privileged, default AppArmor and seccomp. Every mount is set at start:

- the main checkout at `/repo` (only it and the worktrees below it can be checked);
- the volume `quiltor-gates-nm`, subpath `<lock hash>/node_modules`, over `/repo/node_modules`
  and over the `node_modules` of every worktree that has one (their Windows packages would
  otherwise shadow it; worktrees without one resolve upward to `/repo/node_modules`).

A label on the container records the limits, the lock hash and the list of worktrees. If the
caller's differ (new lock, new worktree with node_modules, new limits), gate.mjs replaces the
container, but only when `docker top quiltor-gates` shows no running check; otherwise exit 5
and nothing is stopped. Two worktrees with different locks therefore take turns.

Chromium runs without its own sandbox (Playwright's default, `chromiumSandbox: false`); the
container is the boundary.

## Change the limits

Edit `tools/dev/gates.limits.json` (`cpus`, `memory` such as `"8g"`; swap equals memory). The
next `gate.mjs` call replaces the idle container with the new limits. `docker stats
quiltor-gates` shows the load against the limit.

## Clean up node_modules

All Linux node_modules live in the volume `quiltor-gates-nm`, one directory per lock hash
(`<hash>/node_modules`; the hash is the first 16 hex digits of the SHA-256 of
`package-lock.json`). One volume with subpaths replaces one volume per hash: it needs no
volume per lock to be created and removed by hand.

```bash
docker run --rm -v quiltor-gates-nm:/nm quiltor-gates sh -c "du -sh /nm/*"          # list
docker run --rm -v quiltor-gates-nm:/nm quiltor-gates rm -rf /nm/<hash> /nm/<hash>.lock # remove one
docker rm -f quiltor-gates && docker volume rm quiltor-gates-nm                     # remove all
```

A run killed during `npm ci` can leave `/nm/<hash>.lock` behind; remove it as above. Do not
remove the hash the running container uses.

## Not in the container: Windows-bound checks

These run on GitHub's Windows runner (push to `int/*`, rule 30) or in the final run:

- real windows: `window_smoke`, pywebview, the tray;
- Windows paths: WinError cases, 8.3 short names, drive letters, `\\?\` paths;
- Windows process access (kernel32, process lists by PID);
- GPU / WebLLM (step 2c of the final run).
