# Gate containers (`quiltor-gates` image)

Heavy local checks (vitest, `npm run check`, tsc, Playwright specs with their own server,
`mutate.mjs` counter-checks, Python modules, reproductions) run in Docker, not directly on
Windows (T-496, D-568). Every run gets its own throwaway container. At most `maxRuns` of them
run at once, each with `cpus` and `memory` from `tools/dev/gates.limits.json`, so all runs
together never use more than `maxRuns × cpus` CPUs and `maxRuns × memory` (D-586; today
2 × 2 CPUs, 2 × 4 GiB).

## Run a check

From the worktree under test. A run from the main checkout is refused with exit 2 (F-496-4):
from there every other worktree would be writable. Call it with Windows `node` only; a caller
in another pid namespace (WSL, a container) could not judge whether a run is still alive.

```bash
node tools/dev/gate.mjs -- npx vitest run packages/client/src/foo.test.ts
node tools/dev/gate.mjs --log /path/to/quiltor-kb/logs check -- npm run check
node tools/dev/gate.mjs -- python -m unittest discover -s tests/python -t tests/python -p test_foo.py
node tools/dev/gate.mjs --max-minutes 90 -- npx playwright test tests/e2e/foo.spec.ts --repeat-each=20
```

- The command runs in the container at the same path below the checkout (`/repo/...`).
- A run may hold its place for `maxMinutes` from `tools/dev/gates.limits.json` (45), counted from
  the moment it gets the place; waiting does not count. `--max-minutes <n>` sets another limit
  for one run. After that gate.mjs removes its **own** container and exits with 97. Such a run is
  **not a result**: the output and the last line of the log say `NOT a result`. It is not
  started again. The stopped command cannot clean up: a `mutate.mjs` counter-check leaves its
  mutation in the file. gate.mjs names the changed files and restores nothing; look at them
  before you go on. Filling node_modules holds a place of its own with the same limit; when they
  are complete already, a short container without a place says so and the run queues only once.
- A run over `maxRuns` **waits** for a free place. At once and then every 10 minutes it names the
  runs that hold the places: worktree, pid, since when, command. In the command
  these words appear as `...`: a word with `=`, a quote, a space or another special character,
  and a word that equals the value of an environment variable (or one of its parts between
  spaces) or contains one of at least 6 characters. A secret typed as a plain word is shown.
  "queued since" instead of "since" means that only the start of the container is known, not
  when it got the place.
- If Docker answers and the run's own container is gone before the command could start (a restart
  of Docker removes it), the run ends with exit 98 and `NOT a result` instead of waiting forever.
  If it goes while the command runs, the run ends the same way and names the changed files, as
  at the time limit. A command that ends with 137 itself while its container is there keeps it.
- Docker has 5 minutes to answer each question. Without an answer to `docker info` or
  `docker run` the run stops with exit 4. Without an answer to `docker ps` or `docker inspect` a
  place counts as taken and nothing is removed (F-496-8).
- Places are counted with the label `quiltor.gates.run` and `docker ps`. A container whose
  gate.mjs process is gone is removed by the next caller, so a crashed run holds no place. The
  process is known by its pid **and** its start (labels `quiltor.gates.pid`,
  `quiltor.gates.started`): a pid that Windows gave to a later process does not keep the place
  (F-496-6). A process this user may not
  signal or read counts as alive, and so does a place whose pid or start label is missing or
  unreadable: a run removes only what it knows for certain to be dead (F-496-8). A caller whose
  own start cannot be read is refused (exit 2), since others could not judge its run.
  A waiting run looks every 10 seconds. It reads the start of a living holder at most every
  5 minutes, since that takes a PowerShell on Windows, but always freshly before it removes a
  container (D-624).
- Ctrl+C, SIGTERM and SIGHUP end a run, while it waits as well as while its command runs (T-621).
  gate.mjs removes the run's **own** container, which gives its place in the queue back, and exits
  with 130 and `NOT a result`. If the command had started, it names the changed files, as at the time
  limit. This happens at once while Docker answers. gate.mjs says that it waits for the removal, which
  may take the 5 minutes of any question to Docker, repetitions included; a signal while `docker run`
  is still starting the container waits for its id first, up to 5 minutes more. A second signal changes
  nothing: a removal or a question to git that it cuts off is asked again, up to 20 times. A Ctrl+C
  held down can use up the tries of git; that costs the log's end line and the list of changed files.
  If Docker does not confirm the removal, or git gives no answer, gate.mjs says so.
- The signal has to reach gate.mjs itself. Under a launcher, such as Volta's `node`, the pid of the
  command you started is the launcher's: a SIGTERM to it ends the launcher only, and the run goes on
  with its container. gate.mjs prints its own pid first (`gate: pid <n> (stop with: kill <n>)`, also in
  the first line of the log): use that one. On Windows the line says `stop with: Ctrl+C` instead.
  Ctrl+C in a terminal and a signal to the whole process group reach it, too.
- SIGKILL gives gate.mjs no chance to act: the log has no end line, which is no result, and the next
  caller removes the container. On Windows every end but Ctrl+C or a closed console is of that kind.
  **Not proven on Windows:** no signal test runs there, and Ctrl+C also reaches a `docker run` or
  `docker rm` under way, so the wait for the id and for the removal may not hold; a container left
  behind goes with the next caller.
- `--log <dir> <name>` writes `<dir>/<name>-<sha8>.log` with the first and last line of
  `implementer/gates.sh`: `SHA … dirty=… start … pid … cmd: …` and `SHA … dirty=… end … exit …`.
  A changed commit or a dirty tree makes the run invalid (exit 3). The line
  `image <tag> <id> <platform>` before the command's output names the image the run's container
  was made from. A plain run and an `--amd64` run on the same commit write to the same file, so
  give them different names. The command's output is written while it runs, so the log shows where
  a slow run is: `npm run check` prints a line when a link starts and when it ends. The first line
  holds the full command, as evidence of what ran: no secret belongs in the command line.
- The command's exit code is passed through. Exit 2: usage error. Exit 4: Docker is not
  reachable. Exit 97: stopped by the time limit. Exit 98: own container lost, while waiting or while the command ran, or the docker call of the
  command ended before the command did: a signal to `docker exec` alone ends it with 0, so the command
  leaves its own exit code in the container and gate.mjs compares the two. The command runs in a
  session of its own there, so a script that ends its process group (`kill 0`) keeps its exit code.
  Exit 130 with `NOT a result`: stopped by a signal. None of these is a result. There is **no** local fallback.
- The first run with a new `package-lock.json` installs node_modules for Linux once (`npm ci`
  in its own place-holding container, the checkout read-only; a download: rule 2, report it
  first). Parallel first runs wait on a lock `/nm/<hash>.lock` in the volume, which names the
  container holding it. A lock whose container no longer runs (removed with `docker rm -f`
  during `npm ci`) is removed by the next run, and the half fill is redone (F-496-5).
- Python: the image has Python 3.12 as `python`/`python3` (not `py`) and the project's
  dependencies; `PYTHONPATH=src` is set, so the worktree's own sources are imported.
- Git: a worktree's `.git` file names a Windows path. The image's `git`
  (`tools/dev/gates-git.sh`) finds the worktree's repository from that file and passes
  `--git-dir`/`--work-tree` as arguments. The run's environment has **no** `GIT_*` variable
  (F-496-1), and the wrapper stays plain git for `init`, `clone`, `-C`, `--git-dir` and
  `--work-tree`, so a test's own scratch repository never reaches the real one (D-582). SHA and
  dirty state for the log are read on the host.

## What a run can write

Mounts of a run from worktree `w`, later ones on top:

| Path in the container                    | Source                                                        | Access    |
| ---------------------------------------- | ------------------------------------------------------------- | --------- |
| `/repo`                                  | main checkout                                                 | read-only |
| `/repo/.claude/worktrees/w`              | the caller's worktree                                         | writable  |
| `/repo/.git`                             | the repository                                                | read-only |
| `/repo/.claude/worktrees/w/.git`         | the caller's `.git` file                                      | read-only |
| `/repo/.claude/worktrees/w/node_modules` | volume `quiltor-gates-nm`, subpath `<lock hash>/node_modules` | writable  |

Other worktrees, the main working tree and other folders are reachable but read-only
(F-496-2). No capability is added, nothing is privileged, AppArmor and seccomp stay default.
Chromium runs without its own sandbox (Playwright's default, `chromiumSandbox: false`); the
container is the boundary.

## Two images from one Dockerfile

| Run                     | Tag                   | Architecture  | node_modules in the volume | For                                       |
| ----------------------- | --------------------- | ------------- | -------------------------- | ----------------------------------------- |
| `gate.mjs -- …`         | `quiltor-gates`       | the host's    | `<lock hash>`              | every ordinary check                      |
| `gate.mjs --amd64 -- …` | `quiltor-gates:amd64` | `linux/amd64` | `<lock hash>-amd64`        | the linux visual baselines, as the CI has |

- On an arm64 host (Apple silicon) `--amd64` runs emulated and slower. visual-baseline without
  `--amd64` is red there by design: the CI's images are x64.
- On an x64 host the plain image, built from this Dockerfile, already has the CI's architecture.
  It needs neither `--amd64` nor the second image and the second `npm ci`.
- A tag is what was last built under it, not what the Dockerfile says now. **Rebuild owed**
  (2026-12-23): `quiltor-gates`, which every plain run uses, is still the image on Debian 12, so a
  plain run is no proof for Ubuntu 24.04. `quiltor-gates:amd64` is on Ubuntu 24.04 but older than
  the digest pin of the Node image. No image has been built from the Dockerfile as it stands. To see
  what a tag holds: `docker run --rm --pull=never --network none quiltor-gates head -1 /etc/os-release`.
- gate.mjs never pulls: a missing image ends the run with an error.

## Build

```bash
node tools/dev/gate.mjs --print-build            # prints the docker build command, versions from their source files
node tools/dev/gate.mjs --print-build --amd64    # the same for quiltor-gates:amd64
```

**A build replaces the tag for every session on this machine**, and the plain tag serves all ordinary
gate runs. So, one build after another, each announced first:

1. Print and run the command in the same checkout, one whose `tools/dev/gates.Dockerfile` holds
   everything the present image has: a worktree at the head of the release branch.
2. Before the build, keep the way back: `docker tag quiltor-gates quiltor-gates:previous` (or
   `docker tag quiltor-gates:amd64 quiltor-gates:amd64-previous`). To go back, tag the other way
   round. Remove nothing until the new image is proven.
3. Prove the new image at once. Plain: `npm run check`, the window smoke once the image carries its
   packages, one backend module and one product spec, which `npm run check` does not run.
   `--amd64`: the visual baselines below.
4. Correct the "Rebuild owed" note above in the task that did the build.

The base is Ubuntu 24.04 as on the CI runners; it
and the Node image are pinned by digest in `distribution/containers/base-images.json`.
`QUILTOR_GATES_PYTHON=<x.y.z>` switches the Python image (default: `releaseToolchains.python` of toolchains.json, 3.12.10, D-572). A new
Playwright, Rust or Node version means a rebuild of **both** tags, each with its downloads: report it
first.

## Visual baselines (linux)

The CI compares `visual-baseline.spec.ts` on ubuntu-24.04 x64, so on an arm64 host the run needs
`--amd64` (section "Two images from one Dockerfile"). `dist/` must be current. The server keeps its
data in the container, not in the worktree. The gate never writes baselines (D-664):

```bash
node tools/dev/gate.mjs --amd64 --max-minutes 90 -- bash -c 'QUILTOR_DATA_DIR=/tmp/quiltor-data python apps/web/server.py 8010 --no-open >/tmp/server.log 2>&1 & for _ in $(seq 60); do curl -fs http://127.0.0.1:8010/ >/dev/null && break; sleep 1; done; npx playwright test tests/e2e/visual-baseline.spec.ts --update-snapshots=none --reporter=line'
```

## Change the limits

Edit `tools/dev/gates.limits.json`: `cpus` and `memory` (such as `"4g"`; swap equals memory)
per run, `maxRuns` at once, `maxMinutes` per place. The next run uses them. `docker stats` shows
each run's load.

## Clean up

```bash
docker ps -a --filter label=quiltor.gates.run                                          # runs and places
docker run --rm -v quiltor-gates-nm:/nm quiltor-gates sh -c "du -sh /nm/*"            # node_modules per lock
docker run --rm -v quiltor-gates-nm:/nm quiltor-gates rm -rf /nm/<hash> /nm/<hash>.lock # remove one
docker volume rm quiltor-gates-nm                                                      # remove all
```

The hash is the first 16 hex digits of the SHA-256 of `package-lock.json`. A lock left by a
killed `npm ci` is removed by the next run; by hand only if no gate container runs.

## The window smoke in the container

`tests/desktop/window_smoke.py` starts the real desktop app in a web view. In the container that
is WebKitGTK under a virtual display, with the desktop venv `/opt/desktop-venv` (PyGObject,
pywebview; `/opt/venv` stays without them so that pyright sees the stubs of the Windows and macOS
builds). It runs in the plain tag `quiltor-gates`, not under `--amd64`: a web view under emulation
is not what the smoke is for. One command runs it as written, from a worktree:

```bash
node tools/dev/gate.mjs --log /path/to/quiltor-kb/logs window-smoke -- bash tools/dev/window-smoke-container.sh
```

The script starts `Xvfb` itself (`xvfb-run` needs `xauth`: the Debian image lacks it, the Ubuntu
image has it, and starting Xvfb directly works in both), sets `DISPLAY`, `PYTHONPATH=src` and
`PYSTRAY_BACKEND=xorg` (without it `import pystray` raises `ValueError` in this image and the app
ends), and runs the smoke with the desktop venv's Python. It takes about two to three minutes. The
PDF of step E answers 500 on Linux (the renderer is T-619): on Linux only, the two lines "long
after the PDF" then print `skipped` and the exit code stays 0. Elsewhere the two session checks
run; a failed PDF alone is a FAIL on Windows only, on macOS it is a note until a runner has
printed. A mutant of the bridge wiring (for example
`open_code=None` in `quiltor.hosts.desktop.app`) goes through `tools/dev/mutate.mjs` with the
same script as its command.

### Owed after the rebuild (T-460, T-542)

No image has been built from the Dockerfile as it stands, so the Ubuntu desktop block and the
window smoke on it are unproven. This list is the one place; after the build, correct it and the
"Rebuild owed" note above. Each run is a gate run with `--log`, dirty=0:

1. **The build** resolves, for both tags: the five apt packages on noble, and PyGObject and
   pycairo compile from source for the copied Python 3.12.10 (under emulation for `--amd64`).
2. **The versions it took**, in the log, for both tags: `/opt/desktop-venv/bin/python -m pip list` and
   `dpkg-query -W libwebkit2gtk-4.1-0 gir1.2-gtk-3.0 libgirepository1.0-dev`. The new image has
   another WebKitGTK and GTK than the Debian one (2.50.6, 3.24.38), so the smoke's green is a new
   measurement.
3. **The toolchain Python is still first on the path**, in both tags: `python3.12 --version` and
   `/opt/desktop-venv/bin/python --version` say 3.12.10, and `/opt/venv/bin/python -c "import gi"`
   still fails (pyright keeps the stubs). `libgirepository1.0-dev` brings the distribution's own
   `python3`; `PATH` must keep `/opt/venv/bin` and `/usr/local/bin` ahead of it.
4. **The window smoke in the plain image** with the command above: exit 0, no FAIL, the nine F
   lines `ok` (the three of the foreign origin included), the log's second line naming the new
   image and Ubuntu. Then three mutants red at step F, each through `tools/dev/mutate.mjs` with
   the script as its command: `open_code=None` (`hosts/desktop/app.py`), the origin check in
   `_window_is_home` returning `True`, and `get_current_url` as a constant (`bridge/api.py`). The
   address a web view reports after a navigation is the part that can differ between WebKitGTK
   versions.
5. **The visual baselines again with `--amd64`** (command in "Visual baselines"): GTK, WebKitGTK
   and their dependencies come into the image the baselines are compared in.
6. **One backend module and one product spec in the plain image**: `npm run check`, one module
   such as `test_application_backup_operations.py`, and one spec such as
   `tests/e2e/world-list-description.spec.ts` (the visual command of this guide without
   `--amd64`).
7. **The texts after the rebuild**: the "Rebuild owed" note, and the `xauth` sentences in this
   section and in `tools/dev/window-smoke-container.sh`.

## Not in the container: Windows-bound checks

These run on GitHub's Windows runner (push to `int/*`, rule 30) or in the final run:

- the real window on Windows and macOS (the Linux window runs in the container, see above);
- Windows paths: WinError cases, 8.3 short names, drive letters, `\\?\` paths;
- Windows process access (kernel32, process lists by PID);
- GPU / WebLLM (step 2c of the final run).
