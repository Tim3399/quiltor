# CI timings

Where the time of a CI run goes, measured from the GitHub API. This is the baseline for every
change that claims to make CI faster: a claim compares against these numbers, measured the same
way.

## How it was measured

`gh run list` for the workflows `Test` and `Release Build`, then `gh run view <id> --json jobs`
for every completed run (successful or failed, never cancelled). Job and step timestamps give
the columns below. Medians, in minutes.

- **Test:** the 14 runs since 2026-10-01, when the workflow got its current shape (Windows product
  in 8 shards, 4 Linux browser slots). 5 `push` on main, 3 `pull_request`, 6 `workflow_dispatch`.
- **Release Build:** the 20 completed runs since 2026-09-01.
- **Queue** is the runner queue: job start minus the moment the job could have started (run
  creation, or the end of `frontend` for jobs that `needs: frontend`). Waiting for `frontend`
  itself is not queue time; it is listed separately.
- **Playwright** is the `npx playwright install --with-deps chromium` step. Its split into system
  dependencies and the browser download comes from the job logs of 20 jobs across five runs
  (timestamp of the first `Downloading Chrome for Testing` line).

## Minutes per job, system and workflow (T-341)

`tools/dev/ci-minutes.mjs` measures what CI costs rather than how long it takes. It reads every
job of every run in a window through `gh api` (read-only) and sums them per operating system,
workflow, trigger, job and attempt:

```bash
node tools/dev/ci-minutes.mjs --days 30
node tools/dev/ci-minutes.mjs --days 30 --dump > jobs.json   # save the jobs once
node tools/dev/ci-minutes.mjs --from-file jobs.json --json    # recount without the network
```

- A job counts as GitHub bills it: rounded up to a whole minute, at least one, skipped jobs not
  at all. **L-min** is that number in Linux minutes: Windows counts twice, macOS ten times.
- Every attempt after the first is a **rerun**. "Re-run failed jobs" lists the jobs it did not
  repeat under the new attempt as well, with a new id and the old start and end; those count once,
  in the attempt that ran them (F-341-11).
- The red-run line ignores the gate job `browser-e2e`, which runs on Linux and turns red
  whenever any required job does. With it counted, nearly every red run would look Linux-red
  (F-341-1).
- `tools/dev/ci-minutes.test.mjs` holds the arithmetic against fixed API answers.

### Budget watcher (T-341 part C)

The last job of every Test run, `ci-budget`, sums the billed minutes of its own attempt with the
billing of `ci-minutes.mjs` and writes one line to the log and the step summary, with a table
per job below it:

```text
CI cost: 816 L-min (lin 78 / win 198 / mac 540), profile full, raised none
```

- **Budget:** `integration` 200, `full` 900 L-min, the starting values of the T-341 plan. Above
  them the job writes a `::warning::`. The values are set again after part F has measured both
  profiles.
- **Outliers**, also warnings: a matrix leg at 1.5 times the median of its legs and at least five
  minutes above it, or any job of 25 minutes or more. Across the last twelve
  green full runs, pooled, no leg went past 1.43 times the median (macOS 10 → 13, Windows 7 → 10, Linux 9 → 12 minutes),
  and the longest job, Core on windows-2025, took 18. A leg past the line has stalled or waited,
  not tested more: the 15-minute macOS aborts of T-321 sit at 1.5 against a median of 10.
- **Never red, no permission.** Release Build calls test.yml with `contents: read` only, and a
  called job that asks for more stops the call. The jobs API of a public repository needs none;
  when the token is refused the watcher asks once more without it, and when that fails too it
  writes a warning and nothing else. It is no need of `browser-e2e`, so it is outside the verdict.
- Its own job is still running and is not in the sum (about one L-min).

The **share of raised runs** comes from the plan job: its raise step writes
`::notice::raised_reason=<reason>`, the same value as the plan output `raised_reason` and the
field `raisedReason` in `verdict.json`. The quota reads those notices for every manual run in a
window (runs from before part C fall back to part B's notice about native paths):

```bash
node tools/dev/ci-budget.mjs quota --days 30
```

| Reason         | Meaning                                                                 |
| -------------- | ----------------------------------------------------------------------- |
| `none`         | not raised: the run stayed `integration`, or the raise step did not run |
| `native-paths` | a native path changed since the base                                    |
| `no-base`      | no integration base, or a base without profile rules                    |
| `base-rules`   | the base's rules chose another base, or could not decide                |
| `failed`       | the base's copy of the filter failed                                    |

`workflow_contract.py` holds that the raise step writes exactly these and that the watcher knows
exactly these. The quota reads attempt 1 of each run only: a rerun that decides differently is
not counted. The Implementer runs `quota` weekly with `ci-minutes.mjs` and writes both numbers
here.

**Docs-only runs (plan P6), measured 2026-11-23:** of the 173 manual Test runs from 23 October to
22 November, 1 changed nothing but `docs/` or `knowledgebase/` against its base (the base rule of
D-241); counting any `*.md` except a README as documentation gives the same 1. A docs-only path
group therefore saves next to nothing in minutes; it is kept for the rule, not the money.

## Wall clock per run

| Workflow      | Event                 | Runs | Median | Max  |
| ------------- | --------------------- | ---- | ------ | ---- |
| Test          | push, main            | 5    | 23.1   | 35.6 |
| Test          | pull_request          | 3    | 23.9   | 30.9 |
| Test          | workflow_dispatch     | 6    | 23.1   | 39.3 |
| Release Build | push / dispatch, main | 20   | 23.8   | 46.2 |

## Test, per job (push on main)

| Job                                    | Queue (max)    | Waits for frontend  | Checkout | Toolchains | npm ci | pip | Playwright | Tests | Job total |
| -------------------------------------- | -------------- | ------------------- | -------- | ---------- | ------ | --- | ---------- | ----- | --------- |
| frontend                               | 0.1 (0.9)      | --                  | 0.1      | 0.3        | 0.1    | 0.0 | --         | 2.8   | 3.4       |
| backend                                | 0.1 (0.8)      | --                  | 0.0      | 0.2        | --     | 0.1 | --         | 2.8   | 3.3       |
| portable-core                          | 0.1 (0.8)      | --                  | 0.1      | 0.1        | --     | --  | --         | 0.0   | 0.3       |
| visual-baseline-reach                  | 0.1 (0.9)      | --                  | 0.0      | 0.1        | --     | --  | --         | 0.0   | 0.2       |
| Core on macos-15                       | 0.1 (1.0)      | --                  | 0.1      | 0.1        | --     | 0.1 | --         | 3.5   | 3.9       |
| Core on windows-2025                   | 0.1 (**20.0**) | --                  | 0.1      | 0.2        | --     | 0.3 | --         | 5.3   | 6.3       |
| Browser E2E / slot 1 of 4              | 0.0 (0.2)      | 3.5                 | 0.0      | 0.3        | 0.1    | 0.1 | 0.5        | 12.4  | 13.9      |
| Browser E2E / slot 2 of 4              | 0.1 (0.1)      | 3.5                 | 0.0      | 0.3        | 0.1    | 0.1 | 0.4        | 6.3   | 7.9       |
| Browser E2E / slot 3 of 4              | 0.0 (0.1)      | 3.5                 | 0.0      | 0.2        | 0.1    | 0.1 | 0.4        | 6.6   | 8.0       |
| Browser E2E / slot 4 of 4              | 0.0 (0.1)      | 3.5                 | 0.0      | 0.1        | 0.1    | --  | 0.5        | 2.4   | 3.3       |
| Product on macos-15                    | 0.1 (**20.3**) | 3.5                 | 0.1      | 0.0        | 0.1    | 0.1 | 0.2        | 12.8  | 13.5      |
| Product on windows-2025 / shard 1 of 8 | 0.0            | 3.5                 | 0.1      | 0.2        | 0.3    | 0.2 | 3.5        | 8.2   | 12.7      |
| Product on windows-2025 / shard 2 of 8 | 0.0            | 3.5                 | 0.1      | 0.2        | 0.3    | 0.3 | 3.2        | 7.2   | 11.6      |
| Product on windows-2025 / shard 3 of 8 | 0.0            | 3.5                 | 0.1      | 0.2        | 0.3    | 0.2 | 3.4        | 7.2   | 11.5      |
| Product on windows-2025 / shard 4 of 8 | 0.0            | 3.5                 | 0.1      | 0.2        | 0.3    | 0.5 | 3.5        | 5.7   | 10.6      |
| Product on windows-2025 / shard 5 of 8 | 0.0 (**16.5**) | 3.5                 | 0.1      | 0.2        | 0.2    | 0.2 | 3.5        | 5.7   | 10.3      |
| Product on windows-2025 / shard 6 of 8 | 0.0            | 3.5                 | 0.1      | 0.2        | 0.3    | 0.2 | 3.3        | 6.5   | 10.7      |
| Product on windows-2025 / shard 7 of 8 | 0.0            | 3.5                 | 0.1      | 0.2        | 0.3    | 0.2 | 3.3        | 5.4   | 9.7       |
| Product on windows-2025 / shard 8 of 8 | 0.0            | 3.5                 | 0.1      | 0.2        | 0.2    | 0.2 | 2.8        | 4.9   | 8.6       |
| Design on macos-15                     | 0.1 (0.2)      | 3.5                 | 0.1      | 0.0        | 0.1    | --  | 0.2        | 8.3   | 8.8       |
| Design on windows-2025                 | 0.0 (0.1)      | 3.5                 | 0.1      | 0.1        | 0.3    | --  | 3.4        | 13.9  | 17.9      |
| browser-e2e (aggregator)               | --             | waits for all slots | --       | --         | --     | --  | --         | --    | 0.1       |

Pull-request runs look the same within a minute per job; Design on windows-2025 is the longest
job there at 19.8 minutes.

## Playwright install, split

| Runner       | System dependencies                                   | Browser download | Step total | Jobs sampled |
| ------------ | ----------------------------------------------------- | ---------------- | ---------- | ------------ |
| ubuntu-24.04 | 15–65 s (apt)                                         | 7–10 s           | 24–73 s    | 7            |
| windows-2025 | 125–250 s (`Install-WindowsFeature` Media Foundation) | 10–27 s          | 136–277 s  | 9            |
| macos-15     | 1–4 s                                                 | 9–12 s           | 10–16 s    | 4            |

The browser download is 7–27 seconds everywhere. A browser cache can save at most that much per
job. The expensive part is the system half: on Windows, `--with-deps` enables a Windows feature
on every run, which no cache can carry across runners -- 3 to 4 minutes in each of the ten Windows
browser jobs.

**The runner images lack what the system half installs; Windows skips it anyway, Linux cannot.**

- **windows-2025:** in all 9 sampled jobs `Install-WindowsFeature` reported
  `Success True, Exit Code Success, Feature Result {Media Foundation}`. A feature that is already
  present reports `NoChangeNeeded` and an empty result; this one is installed fresh every time.
  The suites do not need it, though (T-45): a full-matrix run with a plain
  `playwright install chromium` on Windows was green, see "Windows without `--with-deps`".
- **ubuntu-24.04:** in all 5 sampled jobs apt installed 9–10 new packages, the same set each time:
  `fonts-freefont-ttf fonts-ipafont-gothic fonts-tlwg-loma-otf fonts-unifont fonts-wqy-zenhei
xfonts-cyrillic xfonts-encodings xfonts-scalable xfonts-utils`. These are fonts. Without them
  text renders with other fallbacks, which changes what the Linux visual baselines compare.

## Runner queue

Of about 200 job starts since 2026-10-01, four waited more than three minutes for a runner, and
those four waited 16–20 minutes:

| Run                                    | Job                                    | Queue |
| -------------------------------------- | -------------------------------------- | ----- |
| 37961937563 (push, release 2026-10-09) | Core on windows-2025                   | 20.0  |
| 37961937563 (push, release 2026-10-09) | Product on windows-2025 / shard 5 of 8 | 16.5  |
| 37113154094 (push, release 2026-10-03) | Product on macos-15                    | 20.2  |
| 37216539640 (dispatch, 2026-10-04)     | Product on macos-15                    | 20.3  |

Three of the four are release pushes, but **the account's concurrency limit does not explain
them**. Counting every job of every workflow that ran around those pushes (Test, Release Build,
Release Publish, Generate visual baselines, Distribution Contracts), minute by minute:

| Push               | Peak, all workflows | Peak Windows | Peak macOS | Waiting job and when it started                                                      |
| ------------------ | ------------------- | ------------ | ---------- | ------------------------------------------------------------------------------------ |
| release 2026-10-09 | 15                  | 8            | 2          | Core on windows-2025: queued from 16:50, while no Windows job ran at all until 16:53 |
| release 2026-10-03 | 18                  | 10           | 2          | Product on macos-15: queued 20 min while 1–2 macOS jobs ran                          |

GitHub documents 20 concurrent jobs and 5 macOS jobs for the Free plan; the account's plan is not
readable with the token used here. Both peaks stay under those numbers, Windows ran ten jobs at
once on 2026-10-03 (so there is no lower Windows cap), and the macOS job waited with three macOS
slots free. The waits look like runner supply on GitHub's side rather than this repository's
load: a job sometimes gets its runner about 20 minutes late, whatever else is running. Between
releases they are as rare as during them -- four in about 200 starts.

### A job GitHub gives up on (T-154)

Since 2026-11 a wait can end without a runner at all. In Release Build 41738619319 (dispatch,
2026-11-03) "Core on macos-15" was created at 23:22:27 and cancelled at 23:37:28, with no runner
name and no step. Its annotations say why:

- failure: "The job was not acquired by Runner of type hosted even after multiple attempts"
- notice, three times: "Due to capacity constraints, jobs targeting macOS arm64 runners may
  experience longer queue times."

Nothing in this repository cancelled it:

- no `timeout-minutes` in `test.yml`, and a timeout counts execution, not queue time;
- `test.yml`'s concurrency cancels only pull requests, and `release.yml` has none;
- every matrix has `fail-fast: false`, and the browser slot that failed at 23:35:51 is in another
  job;
- `browser-e2e` started at 23:37:30, after the cancellation, and only reads results.

The run's macOS load was four jobs, under the documented five: slots 1 and 2 started within 18
seconds, slot 3 after five minutes, Core never. No other workflow used macOS at the time. In the
seven full runs before it, every macOS job got its runner within 30 seconds.

So this is runner supply, as above, but now GitHub cancels after about 15 minutes instead of
starting late. No workflow setting avoids it. The verdict stays strict -- a cancelled required job
fails `browser-e2e`, as C-18 demands -- and the recovery is **Re-run failed jobs** on the Release
Build run: it re-runs the cancelled job, `browser-e2e` and every job after it, and
`release-manifest` checks the head and the tag again in that attempt. Release Publish follows the
attempt that completes with success.

## Release Build, per job

| Job                             | Queue (max)      | Toolchains | npm ci | Playwright | Gate / work | Job total |
| ------------------------------- | ---------------- | ---------- | ------ | ---------- | ----------- | --------- |
| Require the exact main revision | 0.1 (0.5)        | 0.0        | --     | --         | 0.0         | 0.1       |
| version-check                   | 0.2 (0.7)        | 0.1        | --     | --         | 0.0         | 0.3       |
| Portable release gate           | 0.2 (20.4)       | 0.3        | 0.1    | 0.5        | 20.0        | 21.1      |
| web-image                       | after the gate   | 0.2        | --     | --         | 1.8         | 2.2       |
| backup-image                    | after the gate   | 0.1        | --     | --         | 0.4         | 0.7       |
| python-package                  | after the gate   | 0.1        | --     | --         | 0.1         | 0.3       |
| release-manifest                | after the images | 0.1        | --     | --         | 0.0         | 0.3       |

The portable release gate is 21 of the 24 minutes; the artifact jobs after it take two.

## What the numbers say

- **Setup is small except for Playwright on Windows.** Checkout, toolchains, `npm ci` and pip take
  well under a minute per job. Caching them could save seconds at most.
- **The longest path is frontend (3.5) followed by the longest browser job** -- Design on
  windows-2025 (14 min of tests with one worker) or Product on macos-15 (13 min). Sharding those
  shortens the run; adding shards elsewhere does not. Since T-46 the browser jobs no longer wait
  for frontend; see "Browser jobs start beside `frontend`".
- **Queue time is rare and not caused by the concurrency limit.** The measured peaks (15 and 18
  jobs across all workflows) stay under the documented 20; the four long waits happened anyway.

## Caches

Test caches three things, each keyed by what it holds (T-341 part C, plan P5):

| Cache               | Where                                                                                                        | Key                                                                                   |
| ------------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| npm                 | `setup-node` with `cache: npm`, every job that runs `npm ci`                                                 | system and `package-lock.json`                                                        |
| pip                 | `setup-python` with `cache: pip`, every job that installs the project                                        | system, the Python version of `distribution/toolchains.json`, `pyproject.toml`        |
| Playwright browsers | `actions/cache` after `npm ci` in the four browser jobs (Linux slots, OIDC, the full matrix, the smoke test) | system, architecture and the exact `playwright-core` version from `package-lock.json` |

The gain is small and was measured before: the browser download is 7–27 s per job, and
`--with-deps` still installs the system half on every run, hit or miss (15–65 s on Linux); the
pip steps take 0.1–0.5 min. Two caches were built and taken out again for that reason. The plan
of T-341 takes them anyway, at ≈ 0.3 min per browser job and 0.1 min per pip job, because they
add up over twenty browser jobs a full run. Part F measures it; if it does not hold, they go
again.

Each restored cache is also a way into the job: whatever an entry holds runs or is imported
there. GitHub scopes entries by ref, so a pull request cannot write what main restores. The
browser key is the exact version, so a new Playwright is a new entry and never an old browser;
pip still resolves and checks every install against the index. Release Build builds its
artifacts without any cache (C-11). `workflow_contract.py` fails on any other cache, on a pip
cache without its key and on a browser cache in another shape, place or job.

### Free runner disk space (T-338)

Runners on image 20261116.376.1 ran out of root disk six to seven minutes into the design shard
("Free space left: 0 MB"), while 20261116.133.1 runners on the same SHA stayed green. The
composite action `.github/actions/free-disk` drops the preinstalled toolsets no Quiltor job uses
(.NET, Android, GHC, CodeQL, Swift, PowerShell) and prints `df -h /` before and after, so a run
shows how much room it had. Every Linux job of test.yml that installs Chromium calls it before
`npm ci` -- today the six Linux slots and the OIDC job. It is the one way (D-208):
`workflow_contract.py` fails on any other step that frees disk, in any workflow, and on a call
from a job that may run on Windows or macOS, where the action itself fails.

### Windows without `--with-deps`

The Windows browser jobs install only the browser: `npx playwright install chromium`. The system
half enabled Media Foundation on every run, and nothing in the product or design suite needs it.

- **Probe:** run 41736724041 (`ci/t45-probe`, `full_matrix=true`). The whole run was green; all 8
  Windows browser slots, product and design, passed without `--with-deps`, with no codec or media
  errors.
- **Install Chromium per Windows job:** probe 15, 16, 17, 17, 17, 18, 18, 20 s (median 17 s);
  with `--with-deps` in run 41725174932: 144, 200, 202, 207, 211, 212, 214, 225 s (median 207 s).
  About 190 s saved per Windows job.
- **Fail-closed check:** with no system half installed, a browser that cannot start would only
  show up as timeouts inside the tests. The next step, `node tools/dev/chromium-starts.mjs`,
  launches Chromium, renders a page and fails the job before any test when that does not work.
  It has no `continue-on-error`.
- **Contract:** `workflow_contract.py` fails when a Windows browser job of test.yml installs with
  `--with-deps`, loses the check or lets it pass on failure, or when macOS loses `--with-deps`.

macOS keeps `--with-deps` (1–4 s). Linux keeps it, through `tools/dev/playwright-linux.sh`, for the
fonts it installs.

## Matrix

Two shapes of the Test workflow, `full` and `integration` (the reduced one), decided by the `plan`
job in one place (T-341 part B):

```text
full_matrix =
     inputs.full_matrix == true
  || inputs.profile == 'full'
  || (github.event_name == 'push' && github.ref == 'refs/heads/main')
  || (github.event_name != 'pull_request'
      && format('{0}', inputs.profile) == ''
      && format('{0}', inputs.full_matrix) != 'false')
```

A manual run (`workflow_dispatch`) chooses `profile: integration | full`, default `integration`.
A caller (`workflow_call`, release.yml) keeps the boolean `full_matrix`, default `true`, and
release.yml passes a literal `true` (C-4). Each trigger declares only its own input, so the other
one reads as `null`. That is how the expression tells a dispatch from a call even when the call
comes from a dry run, whose `github.event_name` is `workflow_dispatch` too.

Fail-safe: the matrix is reduced only for a pull request, a call with an explicit
`full_matrix: false`, or a manual run of `integration` that the raise step leaves there
(see "Profiles" below). An explicit `true` wins even when a caller came from a pull request,
because in a called workflow `github.event_name` is the caller's event.

The last term compares the inputs as text on purpose. GitHub's `==` converts operands of different
types to numbers, so a missing input (`null`) _equals_ `false`, and the plain
`inputs.full_matrix != false` would reduce the matrix exactly when the input has gone missing.
`format('{0}', null)` is `''`, which is not `'false'`.

No job but `plan` reads `github.event_name`. `workflow_contract.py` checks both inputs, the
expression and that rule. `test_release.py` evaluates the expression from test.yml with GitHub's
comparison rules for these cases:

| Case                                   | Result      |
| -------------------------------------- | ----------- |
| push to main                           | full        |
| workflow_call without input            | full        |
| workflow_call with `true`, from a PR   | full        |
| workflow_dispatch with `profile: full` | full        |
| workflow_dispatch with the default     | integration |
| workflow_call with `false`             | integration |
| pull request                           | integration |
| workflow_call with `false`, from a PR  | integration |

| Jobs                                                                | Full (main, call, `profile: full`) | Integration (dispatch default, pull request) |
| ------------------------------------------------------------------- | ---------------------------------- | -------------------------------------------- |
| plan, backend, portable-core, frontend, lint, visual-baseline-reach | 6                                  | 6                                            |
| Core                                                                | 2 (macOS, Windows)                 | 1 (Windows)                                  |
| Linux browser slots + OIDC job + `browser-e2e` aggregator           | 6 + 1 + 1                          | 6 + 1 + 1                                    |
| Browser on Windows (10 slots) and macOS (4 slots)                   | 14                                 | --                                           |
| Smoke                                                               | --                                 | 1 (Windows)                                  |
| **Total**                                                           | **30**                             | **16** (was 18 with macOS)                   |
| Desktop CSP probe on macos-15, only on request (T-272)              | --                                 | +1                                           |

`integration` runs no macOS job of its own: Core leaves macOS out through a matrix `exclude` that
reads the plan output `native_macos` (in full mode it excludes `none`, which matches nothing), and
Smoke runs on Windows alone. macOS is tested in the full profile only, which runs before every
release and whenever the raise step finds a native change.

The desktop CSP probe is outside both totals and outside the verdict: only a manual run with
`desktop_csp_probe: true` and `profile: integration` that the raise step left there starts it,
never a pull request, a push, a release call or a full-matrix run, and `browser-e2e` does not wait
for it (`OPTIONAL_JOBS` in `workflow_contract.py`). The full matrix already runs 5 macOS jobs, the
plan's limit, so the probe never runs beside it. The job opens the real desktop window under
`enforce` and `report-only` with `tools/dev/desktop_csp_probe.py`, checks the two JSON reports for
local paths and tokens, and keeps them for five days. Until T-277 and T-278 land, the job is
expected to end in failure: under `enforce` WKWebView blocks pywebview's bridge
(`bridge-blocked-by-csp`, D-207), and under `report-only` pywebview's Cocoa backend drops the
`window.open` the backup sign-in uses. A red probe job is the measurement, not a broken run.

### Profiles (T-341 part B)

A manual run of `integration` becomes `full` when it changes code that behaves differently on
Windows and macOS. The caller can only raise a profile (`profile: full`), never lower one; there is
no `integration` for a run the plan raised.

- **Native:** `.github/test-paths.json`, `native`: `src/quiltor/hosts/desktop/**`, `Cargo.toml`,
  `Cargo.lock`, `crates/**`, `rust-toolchain.toml` and `distribution/**`, except
  `distribution/tooling/**` and `distribution/assets/**` (D-241). Workflows, `tools/dev` and the
  filter itself are not native; the release dry run catches those (D-232). There is no OS-switch
  register from T-281 in the tree, so the group is this list alone.
- **A version bump is not native** (D-236): a change to `Cargo.toml`, `crates/*/Cargo.toml`,
  `Cargo.lock`, `package.json` or `VERSION` in which every changed line is a version line
  (`version = "…"`, `"version": "…"`, or the bare version in `VERSION`). Any other changed line, a
  new dependency say, counts.
- **Base:** the nearest fork point from a fixed list, `integration_bases` in
  `.github/test-paths.json`: `agent-team-einrichtung`, `main`, `release/*` and every version line
  `int/v*`. Task branches `int/T-…` are never a base (D-241), the run's own branch is not, and
  neither is a branch that already contains the head. The fewest commits between fork point and head
  win. The line is found by its branch, not by `VERSION`: `VERSION` names the previous release
  while a line is being built (F-341-8).
- **No base, full matrix:** no candidate, a failed fetch, a base before T-341 part B (no
  `integration_bases` or `native` in its copy), or a crash all run `full`, with `::warning::` and
  the reason in the step summary.
- **The base decides:** the head's copy of `path_filter.py` only names the base. The base's own
  copy, on the base's configuration, chooses the base again and decides. When the two choices
  differ, the run is `full`. A task cannot narrow `native` or the base list for itself; a branch
  that forked before T-341 part B runs `full` until it is brought up to date.
- **Checkout:** `plan` checks out with `fetch-depth: 0` and `filter: blob:none`: every branch
  and commit, no old file contents. The raise step reads a handful of blobs (the two files from
  the base, and the version files' diffs), which git fetches on demand. That works without a token
  while the repository is public (D-229); a private repository needs `contents: read` with a token
  for the fetch, and until then the fetch fails and the run is `full`.
- **Step summary:** base branch, fork point, commits since then (all and first-parent), and the
  native paths that raised the run. `::notice::profile raised to full by native paths: …` names
  them; `::notice::raised_reason=<reason>` and the plan output `raised_reason` say why, and the
  budget watcher counts those ("Budget watcher" above). Two warnings
  point at a line that does not fit the rule: an int branch outside `int/v<x.y.z>` (no other run
  takes it as its base), and a native hit when the base is further away than the run's own
  first-parent commits (the native change may come from a merged branch). A branch name cannot be
  held by a contract, so these stay warnings.

### Concurrency

| Run                                     | Group                     | Cancels the run before it |
| --------------------------------------- | ------------------------- | ------------------------- |
| pull request                            | `test-pr-<ref>`           | yes                       |
| dispatch, `profile: integration`        | `test-<ref>-integration`  | yes                       |
| dispatch, `profile: full`               | `test-<ref>-full`         | no (a newer one waits)    |
| call from release.yml (push or dry run) | `test-run-<caller's run>` | no, never shared          |

A call has no `profile` input, so it never lands in a dispatch's group and no dispatch can cancel
the release's tests (C-8).

Why this cut:

- **The run waits on its longest job, so the shards even out.** The longest job used to be Design
  on windows-2025 (18 min with setup) and Product on macos-15 (13.5). Each Windows slot now runs a
  product shard 1/8 and a design shard 1/8 -- about 6.4 + 1.7 minutes of tests plus 4 of setup --
  and each macOS slot half of both suites, about 10.5 minutes. Linux product shards split by test
  instead of by file (`PLAYWRIGHT_FULLY_PARALLEL=1`), which evens slot 1 (12.4 min of tests) out
  with slots 2 and 3 (6.5). Windows has run the whole product suite that way for a long time, so
  the tests do not depend on each other's order there. **Should the first CI run show
  order-dependent failures on Linux anyway, they belong to T-34 (flakes), not back into T-33.**
- **Windows has ten slots since T-266, after nine (T-220) and eight.** Chromium exhausted the Windows runner's network buffers after
  more than 115 product tests, even with serialized contexts. Eight runners keep each product
  process at about 66 of the current 531 tests, as before; the design shard runs as its own
  process afterwards.
- **Fewer setups, the same tests.** Product and design used to have separate Windows and macOS
  jobs, each paying for its own packages and Chromium -- on Windows 3–4 minutes of system
  dependencies every time. Now each slot pays once. The unit tests ran in every one of the nine
  cross-platform product jobs; they now run once per system.
- **Pull requests leave the expensive runners free.** A pull request runs everything on Linux,
  the backend and Rust suites on all three systems, and one smoke runner per system (below). That
  is 18 jobs instead of 23, and 4 instead of 13 on Windows and macOS.
- **Concurrent jobs on a main push.** The full matrix starts one Windows/macOS job fewer than
  before (10 instead of 11) plus the seconds-long `plan` job. Peak after `frontend`: the 4 Linux slots, the 10
  Windows/macOS slots and Core on windows-2025 (still running), about 15; with the 2–3 Release
  Build jobs of a release push, about 18. Measured before: 18 at the 2026-10-03 release. The
  documented limit is 20 (5 macOS; the full matrix uses 4 since T-38's third macOS browser slot,
  which adds one job to each peak). The peak stays under it, as it already
  did -- see "Runner queue" for why that does not remove the occasional 20-minute wait.

### Shards by duration

Since T-38 no browser slot uses `--shard`. `tools/dev/test-shards.mjs select` lists both suites
with Playwright, assigns every slot of the system from `tests/playwright/durations.json` --
longest test first onto the slot with the least work, the product suite first, then the design
suite onto what is left -- and writes the slot's two `--test-list` files. It refuses unless
every test lands in exactly one slot, and before anything runs it asks Playwright which tests
each file selects; anything but the assigned tests fails the slot.

`--shard` cut by count. Many product tests skip themselves for a project, so the counts were
equal and the work was not: Linux slot 1 ran 172 tests in 10.3 minutes, slot 2 82 in 4.2 (98
skipped).

- **The table** holds each test's duration in ms by suite and system (`[project] › file › title
path`), plus a wall factor per suite and system: wall time of the slots over the sum of their
  test durations -- the workers, and how well the suite uses them. A system without its own
  table borrows Linux's, then Windows'; the factor is then measured against that table.
- **Fail-safe.** A test missing from the table (new or renamed) gets the table's median and
  still lands in exactly one slot. An entry no test matches is ignored. A slot that its other
  work already fills still gets one test, so no list is empty.
- **Other work** counts as offset: the unit tests in slot 1 of Windows (3.1 min) and macOS
  (2.5 min), the audit rules in Linux slot 6 (9 s), measured in the run on 15e0b43.
- **Windows** keeps its cap: at most 100 product tests per slot (the network buffers ran out
  above 115). Eight slots hold at most 800 and the product suite reached 803 tests with T-220's drag spec, so Windows got nine slots. Nine hold at most 900 and the suites reached 917 tests with T-61, so
  Windows has ten slots since T-266 (D-188); the cap stays at 100, because it is measured, not
  chosen. macOS has no cap. With eight slots the busiest slot got 78.
- **macOS** runs three slots (T-321, T-341 part C). With four (T-160), Core on macos-15 and the
  slots took all five macOS jobs the free plan runs at once, and in four runs of 16 November
  (43875336209, 43895655339, 43914114243, 43922822580) macOS jobs ended exactly 15 minutes in
  without a step (BlobNotFound). With four a slot now takes 10 to
  13 minutes; how long three take with today's suite is not measured (T-160's 9 to 10.7 are older).
  Whether it ends the aborts is not shown either: the next full runs decide. `workflow_contract.py` holds full mode to at most four macOS jobs.
  They are a job of their own, `macos-browser`, with `max-parallel: 2`: Core and two slots run at
  once, and the third slot starts when one of the two ends, so the full run's macOS part takes
  about two slots in a row. In the Windows job the limit would hold its ten slots back as well.

Contracts: `tools/dev/test-shards.test.mjs` (in `npm run check` through `test:tools`)
reads the slot shapes from test.yml, lists the current suites and checks for every system that
every test is assigned exactly once and selected by exactly one slot's list under Playwright's
own matching rule. `workflow_contract.py` holds the slot topology, the fail-closed shell and the
uploads, and requires the browser group for every program a browser job runs.

#### More slots for the free plan's parallelism (T-160)

Run 41799087265 took 13 minutes. No job waited longer than 24 s for a runner, so the queue was
not the limit; the longest jobs were: macOS browser slots 9 to 10.7 minutes, Linux E2E slots 9.6
to 10 (target: about 10 minutes per full run). The free plan allows more concurrent jobs than the
matrix used, so the slots grew and the same duration table (`tests/playwright/durations.json`)
cuts the suites finer:

| System  | Slots before | Slots now | Expected tests per slot (`plan`) | Concurrent jobs of that system in full mode |
| ------- | ------------ | --------- | -------------------------------- | ------------------------------------------- |
| Linux   | 4            | 6         | 6.3 min (audit rules in slot 6)  | 6 + aggregator                              |
| macOS   | 3            | 4         | 6.2 min (unit tests in slot 1)   | 4 + Core on macos-15 = **5**, the limit     |
| Windows | 8            | 9 (T-220) | 5.4 min with eight slots         | 9 + Core on windows-2025                    |

- **macOS stays at the limit of five concurrent jobs.** `workflow_contract.py` counts Core on
  macos-15 plus every macOS browser slot (`MACOS_CONCURRENT_LIMIT`) and fails above five.
  Release Build's `macos-direct` needs the tests, so it never overlaps.
- **Contracts that moved with it** (C-1 and the slot checks): `slot: [1, 2, 3, 4, 5, 6]`,
  `--slots 6 --offset 6=9000`, the `-of-6` artifact names, 6 + 12 matrix expansions, the audit
  step on `matrix.slot == 6`, and `release_preflight.py`'s coverage line.
- **Every test exactly once** still holds per system: `test-shards.mjs plan` refuses an
  assignment that loses or repeats one, and `select` has Playwright confirm each slot's lists.
- **The OIDC group** (`browser-e2e-oidc`, T-58 P7b, D-103) is one more Linux job, not a slot of
  the matrix: it runs only when the plan sets `run_oidc`, uses no macOS runner and so leaves the
  macOS limit at five. In full mode Linux runs 6 browser slots, the aggregator and this job.

#### Duration and wait per job (run 42394051139)

Expected = `test-shards.mjs plan` (tests only; a job adds about 3 to 4 minutes of setup).
Measured = the first full run after the merge, 42394051139 (`full_matrix`, d9b13502,
2026-11-07): whole job including setup, and the time it waited for a runner.

| Job                                     | Expected tests (min) | Measured job (min)                          | Wait for a runner (s)              |
| --------------------------------------- | -------------------- | ------------------------------------------- | ---------------------------------- |
| Browser E2E / slot 1–6                  | 6.3 each             | 7.7–8.8 (7.9, 7.7, 8.8, 8.3, 8.3, 8.5)      | 1–77 (2, 2, 1, 27, 1, 77)          |
| Browser E2E / OIDC sessions             | --                   | 1.2                                         | 1                                  |
| Browser on macos-15 / slot 1 of 4       | 6.2 (incl. 2.5 unit) | 9.6                                         | 3                                  |
| Browser on macos-15 / slot 2–4 of 4     | 6.2 each             | 8.2–8.8 (8.2, 8.6, 8.8)                     | 2 each                             |
| Browser on windows-2025 / slot 1 of 8   | 5.4 (incl. 3.1 unit) | 8.9                                         | 2                                  |
| Browser on windows-2025 / slot 2–8 of 8 | 5.4 each             | 6.3–8.4 (7.2, 6.3, 8.3, 8.0, 7.3, 8.4, 6.5) | 1–284 (223, 284, 14, 24, 1, 1, 10) |
| Wall clock of the run                   | --                   | 11.3 (13 before, run 41799087265)           | --                                 |

Windows slots 2 and 3 waited 223 s and 284 s for a free runner and so ended at about 11
minutes; those two waits, not the longest job (macOS slot 1, 9.6 min), set the run's wall clock.

#### Updating the table

Every browser slot uploads its JSON reports as `browser-durations-<slot>` (7 days, on success
too). Nothing reads them at CI time; the table changes only by a commit:

```bash
gh run download <run-id> --pattern "browser-durations-*" --dir durations-run
node tools/dev/test-shards.mjs update --suite product --os linux durations-run/browser-durations-linux-*/product.json
node tools/dev/test-shards.mjs update --suite design --os linux durations-run/browser-durations-linux-*/design.json
```

The same for `windows` (`browser-durations-windows-2025-*`) and `macos`
(`browser-durations-macos-15-*`). `update` replaces that suite and system entirely, so renamed
tests drop out, and writes the file sorted: the same reports give the same bytes.
`node tools/dev/test-shards.mjs plan --os <system> --slots <n> [--offset …] [--max-tests …]`
prints the expected slot durations.

The first table comes from the job logs of run 40399143433 (15e0b43), not from JSON reports,
which CI did not write yet: with one worker, the gap between two test starts in the line
reporter's log is the earlier test's duration. That gives product on Linux and Windows and
design on Windows. Design on Linux and both suites on macOS ran with two workers; for them only
the wall factor is measured, against the borrowed table. The first run after the push replaces
all of it with measured reports.

#### Before and after

Before: the run on 15e0b43, measured. Tests = the step "Run product and design shards"; job =
the whole job including setup.

| Slot           | Tests before (min) | Job before (min) | Tests after, expected (min)         | From the mean |
| -------------- | ------------------ | ---------------- | ----------------------------------- | ------------- |
| Linux 1        | 12.9               | **24.6**         | 7.6                                 | 0.0 %         |
| Linux 2        | 7.0                | **18.8**         | 7.6                                 | 0.0 %         |
| Linux 3        | 7.8                | 9.3              | 7.6                                 | -0.1 %        |
| Linux 4        | 2.6                | 3.8              | 7.6                                 | 0.1 %         |
| Windows 1–8    | 2.7–5.7            | 6.0–12.6         | 4.4 each (slot 1: + 3.1 unit tests) | 0.0–0.1 %     |
| macOS 1 (of 2) | 10.2 (+ 2.5 unit)  | 13.5             | 6.9 (of 3, incl. 2.5 unit)          | 0.0 %         |
| macOS 2 (of 2) | 8.2                | 8.9              | 6.9 (slots 2 and 3)                 | 0.0 %         |

Expected job length = expected tests + setup (Linux about 1.5 min, Windows about 5, macOS
about 1.5): Linux about 9, Windows about 9.5, macOS about 8.5 minutes.

Linux slots 1 and 2 of that run also spent 10.6 minutes each in `apt-get` of
`playwright install --with-deps` (25.9 MB at 40 kB/s from azure.archive.ubuntu.com; slots 3 and
4 took under a minute). That is the mirror, not the sharding, and no assignment removes it.
The run on 24cd57b showed the same on slots 1–3 (10.2, 10.6, 10.0 minutes). See "apt with a
time limit" below.

### apt with a time limit

Every Linux job that installs Chromium -- the browser slots, the release gate, the layout audit
and the Linux leg of the baseline bootstrap -- runs `tools/dev/playwright-linux.sh` instead of
`npx playwright install --with-deps chromium`. It does the same in two parts:
`npx playwright install-deps chromium` for the apt packages, then `npx playwright install
chromium` for the browser.

- **Limits.** `Acquire::http(s)::Timeout 30` and `Acquire::Retries 3` go to
  `/etc/apt/apt.conf.d/`, because sudo drops `APT_CONFIG`. They do not catch the hang above: apt
  counts silence, and 40 kB/s is not silence. So each attempt also has a wall-clock limit,
  `timeout` run as root so that it stops apt-get itself: 240 s for the first attempt (normal is
  15–65 s), 300 s for the second.
- **One mirror switch.** If the first attempt does not finish, the runner's mirror list
  (`/etc/apt/apt-mirrors.txt`, azure.archive.ubuntu.com first) is replaced by Ubuntu's own
  `archive.ubuntu.com`, after `dpkg --configure -a` for a stopped install. Chosen over a fixed
  faster mirror because the Azure mirror is fast almost every time (slot 4: 0.3 min), and
  because no other official mirror is known to be faster from the runners. This is the one
  targeted retry T-34 allows.
- **Fail-closed.** If the second attempt fails too, the job fails. The visual baselines need the
  fonts apt installs; a job that went on without them would compare wrong pixels.
- **No apt cache** (D-26).

`workflow_contract.py` fails when a job that can run on Ubuntu installs with `--with-deps`, and
when the script loses a limit, its abort after the second attempt, or gains a third attempt or
a `|| true`.

| Install Chromium, Linux slots (min)     | Slot 1                    | Slot 2 | Slot 3 | Slot 4 |
| --------------------------------------- | ------------------------- | ------ | ------ | ------ |
| Run on 15e0b43 (before)                 | 10.9                      | 11.1   | 0.7    | 0.5    |
| Run on 24cd57b (before)                 | 10.2                      | 10.6   | 10.0   | 0.3    |
| After (at most 4 + 5 min, normally ≤ 1) | open until after the push |        |        |        |

**Runtime evidence: open until after the push.** The expected values above come from the table;
the measured ones follow from the first full-matrix run.

### The pull-request smoke test

**Linux stays complete on every pull request that runs browser suites at all** -- every product
and design test, assigned to the six slots by duration, and the layout audit rules. That is the condition for running only a
smoke test on Windows and macOS. `workflow_contract.py` fails if the Linux slots read the matrix
plan or get any job-level `if:` other than the path filter's browser group (see "Path filter",
"The one exception to Linux complete").

On Windows and macOS a pull request runs `npx vitest run` and these product specs (test.yml,
`cross-platform-smoke`, "Product smoke specs"):

| Spec                                      | Tests | Why this one shows a system difference                                                                                                |
| ----------------------------------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `tests/e2e/visual-baseline.spec.ts`       | 15    | Compares pixels against that system's own baseline set -- font rasterisation and native controls differ per system.                   |
| `tests/e2e/world-gate-responsive.spec.ts` | 6     | Creates and opens a world: file creation, locks and paths in the data directory, at several window sizes.                             |
| `tests/e2e/chapter-navigation.spec.ts`    | 3     | Opens and switches chapters, which writes and reads the manuscript files.                                                             |
| `tests/e2e/manuscript-import.spec.ts`     | 9     | Imports manuscript files: file pickers, path separators and text encodings, where Windows differs most.                               |
| `tests/e2e/manuscript-export.spec.ts`     | 18    | Exports to files: file names, line endings and encodings of what is written.                                                          |
| `tests/e2e/editor-session-state.spec.ts`  | 15    | Keeps cursor, scroll and selection per chapter: Home/End are Cmd+Arrow on macOS, and the state is stored beside the manuscript files. |
| `tests/e2e/chapter-version-diff.spec.ts`  | 21    | Compares chapter versions: select-all is Cmd+A on macOS, and the versions come from files written and read back.                      |
| **Total**                                 | 87    | of 531 product tests; Windows ran out of network buffers above 115 in one process                                                     |

Left out on purpose: `workspaces.spec.ts` (126 tests, more than the Windows limit on its own) and
the design suite, whose system differences the visual baseline already samples. Everything left
out runs on main in the full matrix.

### Checks before and after

Every check that ran for a commit on main still runs for it, in the same or a merged job.

| Check                                            | Before                             | After                                                                            | Event                |
| ------------------------------------------------ | ---------------------------------- | -------------------------------------------------------------------------------- | -------------------- |
| Backend suite, contracts, CLI host (Linux)       | backend                            | backend                                                                          | all                  |
| Rust fmt, clippy, tests, cargo-deny              | portable-core                      | portable-core                                                                    | all                  |
| `npm run check` (all gates, formatting, linters) | frontend                           | frontend                                                                         | all                  |
| check:* gates inside `npm run build`             | frontend, a second time            | frontend, once through `npm run check`                                           | all                  |
| tsc -b, vite build, dist/ matches the sources    | frontend                           | frontend                                                                         | all                  |
| Unit tests (Linux)                               | frontend                           | frontend                                                                         | all                  |
| actionlint, hadolint, shellcheck, osv-scanner    | workflow-docker-shell-lint         | unchanged                                                                        | all                  |
| Visual-baseline reach                            | visual-baseline-reach              | unchanged                                                                        | all                  |
| Backend and Rust tests on macOS, Windows         | Core on …                          | unchanged                                                                        | all                  |
| Product and design suites, audit rules (Linux)   | Browser E2E slots 1–6              | unchanged, both suites assigned by duration (T-38)                               | all                  |
| Unit tests on macOS, Windows                     | 9 Product jobs, each               | Browser slot 1 per system (main); Smoke (PR)                                     | main: all; PR: smoke |
| Product suite on macOS                           | Product on macos-15 (whole)        | Browser on macos-15 slots 1–4                                                    | main                 |
| Design suite on macOS                            | Design on macos-15                 | Browser on macos-15 slots 1–4                                                    | main                 |
| Product suite on Windows                         | Product on windows-2025 shards 1–8 | Browser on windows-2025 slots 1–10                                               | main                 |
| Design suite on Windows                          | Design on windows-2025             | Browser on windows-2025 slots 1–10                                               | main                 |
| Product and design suites on macOS, Windows      | the same jobs as on main           | Smoke: visual baseline, world gate, chapter navigation, manuscript import/export | PR                   |

On pull requests the product and design suites on macOS and Windows shrink to the smoke specs.
That is the reduction the brief allows; main still runs them in full.

## Path filter

A pull request runs the job groups its changed paths need (T-37). `.github/test-paths.json` is
the only place that maps paths to groups; `distribution/tooling/path_filter.py` evaluates it in
the `plan` job and `workflow_contract.py` checks it.

### Groups

| Group     | What it runs                                                                                         |
| --------- | ---------------------------------------------------------------------------------------------------- |
| `checks`  | the `frontend` job up to `npm run check`: contracts, architecture, design, i18n, formatting, linters |
| `python`  | `backend`, and `Core on …` (backend suite on macOS and Windows)                                      |
| `rust`    | `portable-core`, and `Core on …` (cargo test on macOS and Windows)                                   |
| `client`  | the `frontend` steps after `npm run check`: unit tests, `tsc -b` and `vite build`, dist/ comparison  |
| `browser` | the 4 Linux browser slots, `visual-baseline-reach`, and Browser on … (main) or Smoke on … (PR)       |
| `lint`    | `workflow-docker-shell-lint`: actionlint, hadolint, shellcheck, osv-scanner                          |

Why these six and not one per directory: a group is a set of jobs or steps that can be left out
together. `server`, `workflows` and `docker` are rules, not groups -- they select existing groups:

| Rule                     | Paths (abridged)                                                                        | Groups                          | Why                                                                                   |
| ------------------------ | --------------------------------------------------------------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------- |
| filter, test-workflow    | `.github/test-paths.json`, `path_filter.py`, `test.yml`                                 | all                             | a change to the filter or to a job is only proven by running everything it could skip |
| project                  | `VERSION`, `package*.json`, `pyproject.toml`, `Cargo.*`, toolchains                     | all                             | versions and toolchains every job installs or compares                                |
| server                   | `src/quiltor/**` except `hosts/cli`, `hosts/desktop`, `hosts/mcp`; `apps/web/server.py` | checks, python, client, browser | the product browser suite talks to this Python on :8010                               |
| python                   | the other hosts, `tests/python/**`, `distribution/**`, `contracts/**`                   | checks, python                  | Python outside the web server, and what the backend suite reads                       |
| client                   | `packages/client/**`, `apps/web` front end, `locales/**`, `dist/**`, build configs      | checks, client, browser         | the client, its build and the committed dist/                                         |
| browser                  | `tests/e2e/**`, `tests/design/**`, Playwright configs, `tools/audit/**`                 | checks, browser                 | the browser suites and the audit rules slot 6 runs                                    |
| rust                     | `crates/**`, `rust-toolchain.toml`, `deny.toml`                                         | checks, rust, lint              | the portable core; osv-scanner reads `Cargo.lock`'s crates                            |
| workflows                | `.github/**` other than the above                                                       | checks, python, lint            | actionlint, zizmor (in check) and `workflow_contract.py` (in the backend suite)       |
| docker                   | `Dockerfile`, `.dockerignore`, `docker-compose.yml`                                     | checks, python, lint            | hadolint and the image contracts in the backend suite                                 |
| lint-inputs              | `**/Dockerfile`, `hadolint.yaml`, `**/*.sh`, every osv lock                             | lint                            | what hadolint, shellcheck and osv-scanner read, derived from `lint-tool.mjs`          |
| contracts-read-by-client | `contracts/**`                                                                          | client                          | the client unit tests import the wire fixtures and schemas                            |
| architecture-docs        | `docs/architecture/**`, `docs/quality/**`, top-level `*.md`, READMEs                    | checks, python                  | the backend suite reads these documents                                               |
| docs                     | other `docs/**/*.md`, `LICENSE`, `knowledgebase/**`, `team/**`, `.claude/**`            | checks                          | prose: formatting, markdownlint and typos only                                        |

A path takes the union of every rule it matches. Three narrow rules add `python` where the backend
suite reads a file of another group: the HTTP client in `packages/client/src/platform/http`
(`test_routes.py`), one image and `dist/index.html`, and the Playwright configs.

**Not tested** (with the reason the contract demands): nothing is listed at present. The README images
`docs/screenshots/*.png` used to be, but `check:readme-screenshots` hashes them against their manifest, so
they sit in the `tools` rule with it. A path may not be both in a rule and on this list.

### Full mode bypasses the filter

In full mode (push to main, `workflow_dispatch` with the default, `workflow_call` without input
or with `true`) every `run_<group>` output is `'true'` and the filter step does not run: no
checkout, no paths read. A documentation-only push to main runs everything (F-35-10). Each output
has the same form, and the contract allows no other:

```text
run_<group> = full_matrix == 'true' ? 'true' : (filter wrote 'false' ? 'false' : 'true')
```

### Fail-safe

Only a finished filter that wrote a literal `'false'` switches a group off. Everything else runs
everything:

- a path no rule and no untested entry matches (the step logs `::notice::` with the paths);
- an empty change list;
- a diff that cannot be read, or a `HEAD` that is not a merge commit (`::warning::`);
- a filter step that did not run or wrote nothing -- the output expression then falls to `'true'`;
- a reduced run that is not a pull request (`workflow_dispatch` with `false`): nothing to diff.

The paths come from `git diff --name-only --no-renames HEAD^1 HEAD` on the merge commit GitHub
builds for the pull request, two commits deep and checked out sparse (`VERSION` only: the step
needs the history, not the pull request's files). That is exactly what the pull request changes
against the current base, with no API page limit, so "more files than the API returns" cannot
happen; a rename counts as both paths. A crash of the script itself fails `plan`, every job is
skipped and `browser-e2e` is red.

### The base decides

The step runs `path_filter.py` and `test-paths.json` **from the base** (`git show HEAD^1:…` into
`$RUNNER_TEMP`), never the pull request's copies (F-37-3). A pull request that rewrites the rules
or the script is judged by the rules it replaces, and those select everything for a change to
the filter. Without the two files in the base -- the pull request that introduces the filter --
or when `git show` cannot read them, the step writes nothing, warns, and every `run_<group>`
falls back to `'true'`. The base's blobs come from a lazy fetch (the sparse checkout is partial);
the repository is public, so that needs no token, and a failed fetch lands in the same fallback.
A filter that **crashes** (broken JSON in the base, a Python error) does not turn the plan red
either (T-48): the step writes `run_<group>=true` for every group and stays green, without
`continue-on-error`. Later lines of `$GITHUB_OUTPUT` win, so this also overrides what the script
wrote before it died. A crash can therefore only cost time, never tests. `workflow_contract.py`
checks that the fallback names exactly the groups of `test-paths.json`;
`test_a_crashed_path_filter_runs_every_group` runs the step with a dying filter.
`test_path_filter.py` (`BaseFilterTests`) runs the step's own script in a scratch repository
with a base, a pull request and a merge commit.

### Derived, not listed

Two selections are checked against what the tools and tests read, not against a list:

- **lint** -- `workflow_contract.py` resolves every string in `argumentsFor` and `osvLockfiles` of
  `tools/dev/lint-tool.mjs` as a git pathspec, the way the tool does, and adds every lock
  `distribution/dependency-locks.json` names. Each of those files must select `lint` (rule
  `lint-inputs`): Dockerfiles anywhere, `hadolint.yaml`, shell scripts, and every osv lock. A new
  tool argument or lock without the rule fails the contract. The programs the job runs are derived
  the same way (`npm run <script>` in the job, the script in `package.json`, each `tools/` file it
  names, plus direct `node tools/...` calls) and must select `lint` (rule `lint-program`), so a
  change to `lint-tool.mjs` itself runs hadolint, shellcheck and osv.
- **client** -- every file outside `packages/` that a `packages/**/*.test.ts(x)` references by
  import, path literal or `join(process.cwd(), …)` must select `client` (rule
  `contracts-read-by-client`): a wire fixture the TypeScript decoder rejects fails the pull
  request, not main.

### Known limit: test.yml itself

A pull request runs the `test.yml` of its own merge commit. One that rewrites the plan job can
switch off anything, and no rule inside the workflow can prevent that: the `test-workflow` rule
selects everything, but the rewritten job need not ask it. Only branch protection with a required
review closes this, and that is the user's decision -- `main` has none today.

### The plan job, loosened

T-33 held `plan` to "no checkout, no actions, `permissions: {}`". T-37 loosens exactly that far:
`contents: read`, `actions/checkout` and `actions/setup-python` (both already in the lock), all
three filter steps guarded by `full_matrix != 'true' && github.event_name == 'pull_request'`. The
contract fails on any other action, permission or condition. No new action, no token use beyond
the checkout (`persist-credentials: false`). T-341 part B reuses the checkout and Python for the
raise step: both now run on `full_matrix != 'true' && (pull request || profile == 'integration')`,
the filter step keeps its own condition, and the raise step runs on a manual `integration` run
only (see "Profiles").

### The gate: `browser-e2e`

`browser-e2e` keeps its name (no branch-protection change) and now gates every filtered job. It
needs `plan` and all nine filtered jobs, runs `if: always()`, and per job passes only `success`,
or `skipped` when the plan did not select it. A selection is written as `!= 'false'`, so a
missing plan output counts as selected and its skip is red. Failure, cancellation, a failed plan
and any other skip are red. `FILTERED_JOBS` in `workflow_contract.py` is the list; a new job in
test.yml without an entry fails the contract, so T-35 (F-35-1) extends the same list.

Side effect: `browser-e2e` now waits for the slowest job (on main, the Windows slots) and turns
red when any filtered job does, not only a browser slot.

### The verdict, and one entry for pushes to main (T-35)

`browser-e2e` also carries the workflow's verdict. In full mode it additionally requires every
filtered job to be selected except the reduced-only smoke test (`REDUCED_ONLY`), and writes
`verdict=full-success` only after that; `workflow_call.outputs.verdict` points at it, with
`permissions: {}`. A push to main no longer starts this workflow: `release.yml` calls it with
`full_matrix: true`, so the check is reported as `Full test matrix / browser-e2e` there and as
`browser-e2e` on a pull request. Only pull requests cancel superseded runs; every other run has a
group of its own (before, 13 of the last 60 main pushes were cancelled by a newer push). The
release now runs the full matrix once, beside its own gate, instead of twice at the same time.
`workflow_contract.py` holds the verdict, the expansions (4 Linux slots, 2 core runners, 11
cross-platform browser slots), the triggers, the concurrency, the allowed step conditions and
that a full-mode run skips nothing.

### Verdict, profile and attempt (T-345)

The gate writes four values, as `browser-e2e` outputs, as `workflow_call` outputs and in the
artifact `test-verdict` (`verdict.json`, with the source revision beside them). `verdict.json`
also carries `raisedReason`, the plan's `raised_reason` (T-341 part C, D-250); the field is new
beside the others, so `schemaVersion` stays 1:

| Value         | Meaning                                                                                                                                                                                                                                                          |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `verdict`     | `full-success`: every job of the full matrix ran and passed. `reduced-success`: a reduced run passed. `tree-reused`: reserved for a run that ends early because a run on the same tree already tested it (T-341 part D, not built yet). Empty: the gate was red. |
| `profile`     | `full` or `integration`: the profile the verdict was reached with. The runs API does not return a dispatch's inputs, so this is the one machine-readable place for it.                                                                                           |
| `run_id`      | The run that produced the verdict. In a call from `release.yml` it is the release run.                                                                                                                                                                           |
| `run_attempt` | The attempt of that run in which the tests passed. "Re-run failed jobs" keeps the attempt of the jobs it does not re-run, so a release whose tests passed only on a second attempt says so (D-147).                                                              |

Only `full-success` with `full` is release evidence. `tree-reused` carries no `-success` on
purpose: it tested nothing itself, and no prefix or glob test may take it for a pass.
`VERDICT_TERM` in `workflow_contract.py` is an equality for the same reason.

The release manifest (schema 8) carries the values themselves under `testEvidence`
(`verdict`, `profile`, `runId`, `runAttempt`), not a pointer to the artifact: artifacts expire.
`release_manifest.py` refuses to create or load a manifest whose evidence is anything other than
`full-success` and `full`, so a release SHA without a green full matrix still gets no manifest.

### Browser jobs start beside `frontend` (T-46)

`browser-e2e-shards`, `cross-platform-browser` and `cross-platform-smoke` used to have
`needs: [plan, frontend]` and waited about 3.5 minutes for it on every run. They now have
`needs: plan` and start beside `frontend`.

- **Nothing flows from `frontend` to them.** No `download-artifact`, no `needs.frontend.outputs`,
  no `needs.frontend.result` in an `if:`. They serve the committed `dist/`; `frontend` only
  compares it with the sources. So no edge had to stay.
- **A red `frontend` still makes the run red.** `browser-e2e` needs `frontend` and requires
  `success`, or `skipped` only when the plan did not select `checks`. The contract names
  `frontend` explicitly, so dropping it from the gate's `needs` is red even if `FILTERED_JOBS`
  changes with it. `test_a_red_frontend_fails_the_gate_beside_green_browsers` runs the gate's own
  shell script under bash: every job green except `frontend` (failure, cancelled or skipped)
  exits 1.
- **The path filter drops nothing new.** The old edge also dropped the browser jobs whenever
  `frontend` was filtered off. That was already true through the rules -- every rule that selects
  `browser` selects `checks` -- and is now a contract: a rule with `browser` without `checks` is red.
- **Critical path.** Before: `frontend` (3.5) followed by the longest browser job. After: the
  longest browser job alone; `frontend` runs beside it. Expected saving per run is the 3.5 minutes
  of waiting. Measured wall clock after push: open.

### The one exception to "Linux complete"

|                      | Before (T-33)                              | After (T-37)                                                                                                |
| -------------------- | ------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| Linux browser slots  | no job-level `if:`, never read the plan    | exactly `if: needs.plan.outputs.run_browser == 'true'`, never read `full_matrix`                            |
| Can they be skipped? | no                                         | only on a pull request whose paths select no `browser` group; in full mode `run_browser` is always `'true'` |
| Contract mutation    | adding `if: …full_matrix == 'true'` is red | still red; `run_browser && full_matrix != 'true'`, another group, or no condition are red too               |

### Example pull requests

| Pull request changes                          | Jobs that run                                                                                                           |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `docs/plans/x.md` (documentation)             | plan, frontend (`npm run check` only), browser-e2e                                                                      |
| `tests/python/…`, `src/quiltor/hosts/cli/…`   | plan, backend, frontend (check only), Core on macOS/Windows, browser-e2e                                                |
| `src/quiltor/delivery/http/…` (server Python) | plan, backend, frontend (all steps), Core on …, Linux browser slots 1–6, visual-baseline-reach, Smoke on …, browser-e2e |
| `packages/client/src/…` (client)              | plan, frontend (all steps), Linux browser slots 1–6, visual-baseline-reach, Smoke on …, browser-e2e                     |
| `.github/workflows/release.yml`               | plan, backend, frontend (check only), workflow-docker-shell-lint, Core on …, browser-e2e                                |
| an unknown path, or `test.yml`                | everything of the reduced matrix                                                                                        |

`test_release.py` (`PathFilterContractTests.test_truth_table`) computes these rows from the real
expressions in test.yml and the real configuration.

### Before and after

| Pull request kind | Jobs before (T-33) | Jobs after (T-37) | Wall clock after push |
| ----------------- | ------------------ | ----------------- | --------------------- |
| documentation     | 15                 | 3                 | open                  |
| Python, no server | 15                 | 6                 | open                  |
| server Python     | 15                 | 13                | open                  |
| client            | 15                 | 10                | open                  |
| workflows only    | 15                 | 7                 | open                  |
| main, release     | 23                 | 23                | unchanged by design   |

Job counts include `plan` and `browser-e2e`, with each matrix slot as one job. The timings are
open until a push with the user's approval.

## Workers per runner

T-39. Each browser runner starts Playwright with a worker count that `test.yml` sets in one
place per system, the workflow-level `env:` block:

| Setting                 | Today | Used by                                                   |
| ----------------------- | ----- | --------------------------------------------------------- |
| `WORKERS_LINUX_PRODUCT` | 1     | product shard on Linux (with `PLAYWRIGHT_FULLY_PARALLEL`) |
| `WORKERS_LINUX_DESIGN`  | 2     | design shard on Linux                                     |
| `WORKERS_WINDOWS`       | 1     | product and design shard and the smoke specs on Windows   |
| `WORKERS_MACOS`         | 2     | product and design shard and the smoke specs on macOS     |

The steps hand the value to Playwright as `PLAYWRIGHT_WORKERS`
(`tests/playwright/workers.ts`). Without it, a local run uses the config's default: 2 for the
product suite, 4 for the design suite. `workflow_contract.py` requires the four settings to be
positive integers and refuses a literal `PLAYWRIGHT_WORKERS` in any browser job.

**Nothing needs to run serially for a reason of its own.** Every product test creates and deletes
its own world through the fixture (`tests/e2e/support/world-fixture.ts`), the design suite serves
fixed pages, and the audit rules use route mocks. No spec holds a fixed port, a global file or a
lock besides the one server on `:8010`, which already serves two workers locally. The only
ceiling found is a runner-wide one: Windows exhausts its network buffers (F2), which is why
`WORKERS_WINDOWS` stays at 1 until a measurement says otherwise. `book-pagination-performance`
records its pagination time but asserts none, so extra workers cannot turn it red.

**The shard assignment does not take the count as input.** `test-shards.mjs` converts test
durations to wall time with the measured wall factor of a suite and system
(`tests/playwright/durations.json`). A new worker count changes that factor, so after a
measurement run `update` (see "Updating the table") from the same reports, otherwise the slots
are cut for the old count.

### Measurement: workers per system and run time

To be filled in by the orchestrator. One row per value and system; flakes are runs of the
slot that went red and turned green unchanged.

| System, suite | Workers | Runs | Slowest slot, tests (min) | Slowest job (min) | Flakes |
| ------------- | ------- | ---- | ------------------------- | ----------------- | ------ |
| Linux product | 2       |      |                           |                   |        |
| Linux product | 3       |      |                           |                   |        |
| Linux product | 4       |      |                           |                   |        |
| Linux design  | 3       |      |                           |                   |        |
| Linux design  | 4       |      |                           |                   |        |
| Windows       | 2       |      |                           |                   |        |
| Windows       | 3       |      |                           |                   |        |
| Windows       | 4       |      |                           |                   |        |
| macOS         | 3       |      |                           |                   |        |
| macOS         | 4       |      |                           |                   |        |

Linux product at 1 and design at 2, Windows at 1 and macOS at 2 are the baseline, measured in
the sections above.

Steps, per value and system (needs the user's approval for every push):

1. On a throw-away branch, change the one setting in the `env:` block of `test.yml`. Change one
   system at a time, so a red run points at it.
2. Push and start `Test` (`workflow_dispatch` with `profile: full` for Windows and macOS).
3. Repeat to at least **three runs** per value. One green run says nothing about a flake that
   shows once in ten.
4. Per run, read the slowest slot's "Run product and design shards" step and its whole job from
   the run page. A rerun of a red slot counts as a flake when the same commit turns green.
5. Enter the medians in the table, set the best value that stayed free of new flakes in the
   `env:` block, and run `node tools/dev/test-shards.mjs update` on that run's
   `browser-durations-*` reports for the new wall factor.

## Flakes

Every first attempt of `test.yml` that went red and turned green on a re-run, from 182 runs
between 2026-08-15 and 2026-10-27, plus the three cases only seen locally (T-34). Runs: R1
40562314621, R2 40467707755, R3 40220535290, R4 37961937563, R5 37216539640, R6 37214593973,
R7 37113154094, R8 37111931104, R9 34236701740, R10 34098759267.

| Case | Job                                                          | Test                                                                                                             | Symptom                                                                                                         | Runs                                                                  | Cause                                                                                                                                                                                                                                                                              | Fix                                                                                                                                                                                                                                                                                                                                          |
| ---- | ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F1   | Core on windows                                              | `test_server_assistant.py` setUp                                                                                 | `urlopen` timed out after 5 s                                                                                   | R2, R4, R6, R8                                                        | the client timeout of 5 s was too short for `worlds/create` on a loaded runner; the server answered, only later                                                                                                                                                                    | one shared client timeout, `tests/python/request_timeout.py` (`REQUEST_TIMEOUT` = 20 s), for all live-server tests                                                                                                                                                                                                                           |
| F2   | Product on windows                                           | `workspaces` 3174, 2948, 1046; `layout-invariants` 703                                                           | page empty after start, heading or toolbar never appears                                                        | R3, R8, R9, R10                                                       | one start module failed with `net::ERR_NO_BUFFER_SPACE` (WSAENOBUFS, runner out of socket buffers); the application never booted. Same in all four traces                                                                                                                          | `support/transient-network.ts` reloads the page once for exactly that failure and records an annotation                                                                                                                                                                                                                                      |
| F3   | Product on macos                                             | `workspaces` "Autosave survives a reload"                                                                        | `Nach Reload vorhandenAnfang`                                                                                   | R5, R7                                                                | the chapter editor remounted empty after showing its text; typed text landed before the chapter body loaded into the new editor, and the merged text was saved. Product behaviour                                                                                                  | open, reported as a product question                                                                                                                                                                                                                                                                                                         |
| F4   | Browser on macos, local win32                                | `visual-baseline` light-figures compact                                                                          | 352 px / 216 px                                                                                                 | R1                                                                    | a compact card's height depends on the zoom; one fitView measured the old height, so the viewport ended 0.3 px apart                                                                                                                                                               | fit until the transform settles; win32 baseline regenerated, darwin and linux figures-compact refilled by the baseline workflow                                                                                                                                                                                                              |
| F5   | Product on macos                                             | `places-drag-pin` "Derived places drag…"                                                                         | stored anchor 28.8 px off                                                                                       | R5                                                                    | the entered map's ground changed between measuring and the drop; only the viewport transform was awaited                                                                                                                                                                           | measure the map once its rectangle is stable                                                                                                                                                                                                                                                                                                 |
| F6   | Product on macos                                             | `audit-followup` "history comparison remains readable"                                                           | dialog right edge 1810 > 1441                                                                                   | R6                                                                    | the sheet was measured halfway through its slide-in (1810 = 1441 + 369 of its 880 px); it had stood still at its place for the first measurement, so its entry animation started late and had no effect before that                                                                | fixed (T-70): `animation-fill-mode: backwards` on `.ui-sheet`, so a delayed start shows the first keyframe, not the final place                                                                                                                                                                                                              |
| I1   | Product on windows                                           | `npm ci`                                                                                                         | `EEXIST` in the npm cache                                                                                       | R4                                                                    | infrastructure, file lock in the npm cache                                                                                                                                                                                                                                         | open                                                                                                                                                                                                                                                                                                                                         |
| L1   | local Windows                                                | live-server Python tests                                                                                         | WinError 10053                                                                                                  | none in CI                                                            | the server refused a request (origin, host, auth, unknown route) before reading its body; Windows closes a socket with unread bytes with a reset instead of a FIN, and the client drops the answer it had already received. Product behaviour                                      | `_discard_unread_body` in `server.py` reads and drops a body of up to 64 KiB with a valid Content-Length within one 2 s deadline before such an answer; anything larger, invalid or slower stays unread                                                                                                                                      |
| L2   | local Windows                                                | `review-regressions` 11                                                                                          | editor not visible 5 s after `goto`                                                                             | none in CI                                                            | a cold start under a two-worker run was bounded by the five seconds of an assertion                                                                                                                                                                                                | wait for the manuscript toolbar, bounded by the test timeout                                                                                                                                                                                                                                                                                 |
| L3   | local Windows                                                | `assistant-proposal-retry` 3 [regular]                                                                           | stored world still empty (`names: []`) 5 s after accepting the elements                                         | none in CI                                                            | the world is saved 800 ms after a change; the click took 0.9 s and the save answered later than the five seconds of `expect.poll` allowed under a full two-worker run. Reproduced with the save delayed by 6 s. Not product behaviour                                              | wait for the save's response, bounded by the test timeout, then read the stored world once                                                                                                                                                                                                                                                   |
| I2   | Frontend on linux                                            | `npm run check`, link `check:format`                                                                             | `failed to install component: 'clippy-preview-x86_64-unknown-linux-gnu', detected conflict: 'bin/cargo-clippy'` | 41190689350                                                           | `setup` installs the toolchain with rustfmt only; `rust-toolchain.toml` also asks for clippy, so the first cargo call has rustup add it. Since the links run in parallel, two cargo calls did that at once and one lost                                                            | `tools/dev/run-check.mjs` runs `rustup toolchain install --no-self-update` once, serially, before the links, whenever a cargo link (`RUST_LINKS`) is selected (T-76); no retry                                                                                                                                                               |
| F7   | Browser on macos                                             | `editor-session-state` "Returning to Text restores the edited chapter, cursor, scroll and input focus" (compact) | `scrollTop` 5863, expected 5880 (17 px short)                                                                   | 41185881579                                                           | `finishRestore` in `packages/client/src/modules/manuscript/EditorSurface.tsx` (lines 336-350) writes `scrollTop` exactly once; a later height correction by CodeMirror shifts the content by about 17 px and the position no longer matches                                        | fixed (T-75): `holdScrollUntilStable` writes the position again after every measure until one passes without moving it (at most 8 rounds); no tolerance in the test                                                                                                                                                                          |
| F8   | Browser on macos                                             | `visual-baseline` dark-assistant compact                                                                         | 17078 px (6 %); the assistant sheet 526 px below its place, backdrop complete                                   | 41194493626                                                           | `toBeVisible` holds from the first frame of the sheet's `ui-sheet-up` slide (220 ms), so the capture started mid-slide; Playwright's `finish()` did not reach the macOS capture, both attempts showed the same frame. Not product behaviour                                        | wait for the sheet's own animations to finish (`animation.finished`) before the capture (T-77); no tolerance, no retry                                                                                                                                                                                                                       |
| L5   | local Windows, full product suite under load (T-84 run)      | `competition-findings` "Set-aside chapters remain editable and survive trash, reload and restore"                | `inBook` expected false, received undefined after 5 s                                                           | none in CI; locally 1 of a full run                                   | the test waited for each save with `expect.poll` and its 5 s budget; under load a request took 2-3 s, so the last poll started before the PUT landed. The app had saved correctly (trace: PUT with `inBook: false`, 200)                                                           | the test waits for the PUT that the click causes and reads the stored manuscript once (`savedAfter`). A probe that holds every save 6 s fails the old test 3 of 3 and passes the new one; 30 of 30 green at 8 workers. Page loads slower than 5 s under heavier load are a separate, general limit                                           |
| L6   | local Windows                                                | layout audit `workspace.text/popover.entity-mention`, tablet                                                     | hover card not visible 5 s after the hover                                                                      | local (T-80, T-104)                                                   | the stored panel layout was loaded in an effect; the first paint showed the default panels and the text column reflowed 40-60 ms later, after the step had measured the name                                                                                                       | read the stored layout while rendering (`useWorkspaceLayout`), T-115; no retry                                                                                                                                                                                                                                                               |
| L4   | local Windows, full Python suite under load (int/T-71, T-89) | `test_backup_routes` `HostedTokenTests.test_there_is_no_browser_flow_to_start`                                   | WinError 10053                                                                                                  | none in CI; locally 2 of 96 and 1 of 72 module runs at 24 in parallel | the L1 reset, one step later: the route itself (`POST /api/backup/login` in multi-user mode) answers 409 without reading the body, and every request with a body closes its connection. Only when the body arrives in its own segment does it stay in the socket, hence the rarity | the dispatcher also discards the body after a route handler that did not read it; readers go through `Handler.read_request_body`, which marks the body as read. Test `test_a_refusal_by_the_route_itself_arrives_whole` sends the body late (`late_body`), 30 of 30 red before the fix; 96 of 96 module runs green under the same load after |

The macOS cases F3, F5 and F6 come from the old unsharded macOS job; whether they still occur
after T-33 is open. None of the fixes adds a general retry: F2 is the one single-case reload,
limited to one failure text and recorded in the report whenever it fires.

### F6: the history sheet measured halfway through its entry (T-70)

The failure read as "the dialog stays wider than the window": right edge 1810 in a 1441 px
viewport. It cannot be a layout. The sheet is 880 px wide (`--sheet-wide`) and its backdrop is
fixed to the viewport, so its edge passes the viewport only through the entry transform
(`translateX(100%)` to none); 1810 - 1441 = 369 px is the sheet at about 58 % of its slide, and
the failure screenshot shows it still moving, left edge at 654. The trace shows a first
measurement that found the sheet at rest, and the failing one a moment later in the middle of the
slide. `.ui-sheet` had no `animation-fill-mode`: until the animation actually starts a sheet is
drawn at its final place, and when the start comes late (a busy macOS runner) it then jumps out to
the right and slides back in. A reader sees that as a flicker, the test as an overflow.

`animation-fill-mode: backwards` applies the first keyframe from the first frame, so there is no
frame at the final place before the slide. `tests/e2e/sheet-entry.spec.ts` delays the start by two
seconds on purpose and checks that the sheet stands outside the viewport until it runs and inside
it afterwards, in the wide and the compact project; it reads "left 560 in a 1440 px viewport" on
the base and passes with the fix. Windows reproduces it because the delay stands in for the late
start; no macOS machine is needed.

### L6: the text column reflowed after the editor appeared (T-115)

The capture step measured "Mara Venn" as soon as "Kapiteltext" was visible. In about one run in
eight the first paint still showed the default panels: `useWorkspaceLayout` loaded the stored
layout in an effect, so for 40-60 ms the text column was 154 px wide instead of 434 px and the
name sat elsewhere. CodeMirror's hover checks the pointer 300 ms after the last move, found
plain text there and never opened the card. CPU throttling did not reproduce it; tracing the
column width per frame did. The stored layout is now read while rendering, so the first paint is
the final one. The audit step is unchanged and has no retry.

To reproduce timing flakes like this one without loading the machine, set
`QUILTOR_AUDIT_STATE_DELAY_MS` (for example 2500) for an audit run: the mocked audit world then
serves the story world that much later, which moved the reflow into the capture step on the base
before T-115 (T-27). Unset, nothing is delayed.

### F2: the cause, a port range too small

WSAENOBUFS on Windows is what Winsock reports when no ephemeral port is left, not only when
memory runs out. Windows takes ephemeral TCP ports from 49152-65535, 16384 ports, the default
since Vista and Server 2008 (Microsoft KB 929851, "The default dynamic port range for TCP/IP has
changed"). A browser slot opens many short connections to the server and to Chromium's own
endpoints, and each closed one holds its port in `TIME_WAIT` for up to two minutes.

Both Windows browser jobs, `cross-platform-browser` and `cross-platform-smoke`, therefore run
`netsh int ipv4 set dynamicport tcp start=10000 num=55535` as their first step: 10000 + 55535
ends at 65534, the largest range Windows accepts, and 10000 stays clear of the fixed ports the
suites use (8010, and 4174 for the design server, the default of `QUILTOR_DESIGN_PORT`). The step is limited to these two jobs: they are the only
Windows jobs in `test.yml` that run Playwright, and `cross-platform-native` never showed the
failure. It runs before checkout, so a refused `netsh` fails the job before anything else
starts; there is no fallback. `workflow_contract.validate_windows_port_range` requires the step
before the first Playwright step of every Windows job that runs Playwright, and fails the
contract when the step is missing, comes later or swallows a failure. The single-case reload in
`support/transient-network.ts` stays until a full matrix without it has shown the widened range
is enough.

## Test data and the slowest tests (T-40)

Measured locally on Windows, the same machine and server (`:8010`), two workers, no other
suite running, base `e5f69a5` against the T-40 branch. CI figures follow after a push.

| Suite                                    | Tests before → after              | Before | After  | Change |
| ---------------------------------------- | --------------------------------- | ------ | ------ | ------ |
| Product, wall clock                      | 558 → 554 runs (353 → 347 passed) | 699 s  | 623 s  | −11 %  |
| Product, sum of tests                    |                                   | 1339 s | 1196 s | −11 %  |
| Backend (`unittest`)                     | 1213 → 1213                       | 323 s  | 180 s  | −44 %  |
| `test_mutations_fail_the_contract` alone | 1 → 1                             | 77.1 s | 4.9 s  | −94 %  |

What changed, and what did not:

- **Shared helpers (b).** Seven local seed helpers and three `mockWorkshop` copies now call
  `tests/e2e/support/seed.ts` and `support/application-api.ts`. No speed gain; one place to
  change. The mocks take every value a screenshot can see as a parameter, so no baseline moved.
- **One project instead of three (c).** Only `mobile-workspace-tabs.spec.ts`, whose blocks set
  their own viewport (`singleViewportSpecs` in `playwright.config.ts`), and the shortcut test in
  `workspaces.spec.ts`. Specs that take a width-dependent path -- the Mehr menu, the binder,
  the workspace switch -- stay in all three, even where they assert no layout.
- **Python (d).** `serve_forever` polls for shutdown every 0.5 s by default; the test servers
  now poll every 50 ms. Servers stay per test, because these classes write to them. The
  path-filter contract class caches the three steps that depend only on the repository.
- **Fixed waits (e).** Six 600-900 ms waits in `layout-invariants.spec.ts` became
  `waitForSettledLayout` (`support/layout-settled.ts`).
- **Shared read-only worlds (a): checked, not worth it.** Almost every test that creates a world
  changes it; the read-only groups (print preview, the two export specs) would save under 10 s
  for a worker-scoped fixture `createTestWorld` does not support today.

Most of the product suite's time is what the tests check -- persistence reloads, theme and
viewport loops, axe scans, screenshots -- not duplicated setup. The brief expected minutes;
locally it is about 11 % on the product suite and 44 % on the backend.

## Generate visual baselines: why runs go red (T-231)

Of the last 130 runs of the workflow, 16 are red (state of 2026-11-08, `gh run list`). Every red run
falls into one of four groups; none is a fault of the workflow's logic.

| Group                         | Runs                                                                                      | Job and line                                                                                                                                                       | Cause                                                                                                                                                                                                                                                                                                                                 |
| ----------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Stale expanded-map references | 41324415522, 41327443566, 41328675806, 41418131871                                        | `bootstrap (ubuntu/macos)`, "Generate the missing baselines": `Snapshot: light-expanded-map.png`, 64 px, `dark-expanded-map.png`, 60 px, every run, every platform | a committed reference differed from the current design by the same pixel count each time: T-97 and T-104 changed the map chrome (see 4bb96a39). A constant count is a changed design, not noise                                                                                                                                       |
| Same, dark only               | 41487628680, 41503967136, 41504186728                                                     | strict verification, `dark-expanded-map-regular`, 25 px on ubuntu and macos                                                                                        | the "A snapshot doesn't exist" lines in these logs belong to the bootstrap pass, which expects them. The failing line is the 25 px dark reference, committed before T-124, again a constant count                                                                                                                                     |
| Windows stuck on loading      | 41859545842                                                                               | `bootstrap (windows-2025)`: `Locator: getByLabel('Kapiteltext')`, `Timeout: 5000ms`, four tests                                                                    | the first browser request waited 30.8 s on a cold Vite; fixed by `tools/dev/warm-vite.mjs` (5d434031). No Windows run since has failed for this reason                                                                                                                                                                                |
| Windows favourites            | 42390857160, 42392346266                                                                  | `bootstrap (windows-2025)`: `light-overview-favourites.png`, 27 px                                                                                                 | connection handles drawn in the overview (T-129 F3, 02bdb87e), fixed on 2026-11-07                                                                                                                                                                                                                                                    |
| Red without a failed job      | 41420682381, 41859545842 (macos part), 41862696026, 41868308165, 41870500032, 41870510335 | `bootstrap (macos-15)` is `cancelled`, 0 steps; check-run annotation "The job was not acquired by Runner of type hosted even after multiple attempts"              | GitHub had no macOS arm64 runner (annotation: "Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times"). GitHub cancels the job after 18 to 20 minutes, and Windows, behind it in the matrix, waited all of that time. The capacity is not solvable here; the wait is: macOS now runs last |

### The compact noise: stale raster, not moving layout

The `expanded-map` noise that remained was on the compact viewport only. A probe takes the
test's steps and saves each capture as a file, then compares them byte for byte against the
first one (win32, `--repeat-each`). Wide and regular were identical from the start. Compact
differed in two places:

- **The canvas**, around Graufurth at the left edge and Tannenhain with the coast beside it.
  The first round added a wait for two identical readings of the viewport transform and every
  card's rectangle. With it, that geometry was byte-identical in every run, and the captures
  still came out in two or three states, each one whole raster tile. Chromium keeps the tiles
  it rastered while the fit was still changing the scale and re-rasters them at the final scale
  later, sometimes not before the capture. Waiting 1.5 s fixed light but not dark.
- **The toolbar's overflow button** "Ortsaktionen", in 1 of 10 real `toHaveScreenshot`
  captures per theme. Only its four rounded corners differed. Its rectangle, colours,
  opacity and outline were the same in all 20 runs, and so were the element under the mouse
  and the focused element. It sits in the toolbar's `scroll-area`, a composited scroller
  whose raster goes stale the same way.

`waitForPlacesCanvasToStandStill` (`tests/e2e/support/places-canvas.ts`) waits for the
geometry to stand still. Then it takes both layers out of the layout for one frame, which
drops their tiles, and puts their scroll positions back. The capture then sees one raster of
the final state.

| Probe, compact, light and dark (win32)                | Captures | Differing               |
| ----------------------------------------------------- | -------- | ----------------------- |
| with the full wait                                    | 6 + 6    | 0                       |
| with the full wait, real `toHaveScreenshot` before it | 40 + 40  | 0                       |
| mutation: no re-raster at all                         | 10 + 10  | 10 (canvas)             |
| mutation: canvas re-rastered, toolbar not             | 20 + 20  | 4 (toolbar button)      |
| mutation: no wait at all                              | 10 + 10  | 10 (canvas and toolbar) |

The stale references themselves were deleted for linux and darwin (all six `*-expanded-map-*`
images of each), so that the bootstrap takes them again. The win32 set was current: the test
passed against it 18 of 18 times.

### Every new baseline is taken twice

A baseline that comes out differently from one page load to the next turns every later
comparison into a coin toss. So the bootstrap job now takes each image it created a second
time. `tools/dev/capture-twice.mjs` sets aside the images that are untracked in the snapshot
directory, runs the bootstrap pass again, and fails unless every image comes out byte for byte
the same. Both takes of a differing image are kept in `test-results/capture-twice/`
(`<name>.first-take.png`, `<name>.second-take.png`), which the diagnostics artifact carries, and
the job stops before anything is checked in.

The check repeats the whole test rather than taking two screenshots of one page.
`toHaveScreenshot` already does that by itself, and every difference above came from a fresh
page load.

Locally, with the win32 compact expanded-map images taken away: two runs were green, and the
run without the wait was red (`1 of 2 new baseline(s) are not reproducible`).
`tools/dev/capture-twice.test.mjs` covers the verdicts: identical, differing, not written
again, and a tracked image never taken again. Two mutations of the comparison make it red.

### macOS runners

`timeout-minutes: 30` bounds a bootstrap that hangs once it has started (a run takes 3 to 7
minutes). It cannot shorten the wait for a runner, because GitHub does not count queue time
against the timeout. That wait is what blocked Windows.

`max-parallel: 1` does not serialize the jobs strictly. In runs 41862696026, 41868308165,
41870500032 and 41870510335, ubuntu ran while macOS waited for a runner, and Windows started
only when GitHub cancelled macOS, 18 to 20 minutes in. macOS is now last in the matrix, so
its wait holds up no other platform. The push never forces, so a branch that moved in between
makes it fail rather than overwrite.

Still open: the regenerated linux and darwin images, and five repeats per platform in CI on
int/T-231.
