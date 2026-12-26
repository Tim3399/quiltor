@AGENTS.md

## Claude Code only

- The shared team rules are in `AGENTS.md` and imported above. Changes to the rules belong there, not here.
- Every role is its own chat, and the title determines the role (see `AGENTS.md`). A chat without a role title is not an Orchestrator. The subagents live in `.claude/agents/`.
- `.claude/agents/`, `.claude/output-styles/` and the team entries in `.claude/settings.json` are **generated**. To change a role, change `team/roles/<role>.md` and then run `node team/sync.mjs`.

Project-specific notes for Claude Code are in the following block. `agent-team update` leaves it unchanged.

<!-- agent-team:project -->

<!-- markdownlint-disable-file MD041 -- the first line is the generated @AGENTS.md import, not a heading -->

# Working in this repository

## Language: German for the user, English for the developer

Decided by the reader, not by the file.

- **German** — what a person reads while writing in Quiltor: `locales/de/*`, strings that
  assert German interface text, fixture prose and ids, the German texts of the test world
  (`tests/world/texts/*.de.mjs`), the manuscripts in `tools/evaluation/`, and skip reasons or
  assertion strings that quote a German view by name.
- **English** — what a person reads while working _on_ Quiltor: code, comments, identifiers,
  CLI flags, commit messages, log and error messages, tool output, test titles in all three
  suites, assertion messages, persisted field names.

An English comment may quote a German product string. A `console.error` in `tools/` is
developer-facing; a `getByRole("button", { name: "Kapitel" })` is product-facing.

When sweeping for leftover German, a word list is not enough: phrases such as
`Baseline aktualisieren` carry no umlaut. Read every `test(` title and every `assert.match`
regex by eye, and move a message together with the assertion that matches it.

## dist/ is committed, and the product suite runs against it

`npm run build` writes `dist/`; the wheel and the Docker image serve it, and the `frontend`
CI job fails when sources changed without a rebuild.

The product Playwright suite talks to the Python server on `:8010`, which serves the built
`dist/`, not the sources. **After any change under `packages/client/src`, run
`npm run build` before the product suite.** The unit tests and the design suite do not use
`dist/`.

The dev and test server uses `:8010`; the shipped product keeps `:8000`. Start it with
`py -3.12 apps/web/server.py 8010 --no-open` or `npm start`. `PLAYWRIGHT_BASE_URL`
overrides the suite's end.

Python loads its modules once: a server started before a change to `src/quiltor/` keeps
serving the old code, and two processes can listen on `:8010` at once. If the server
rejects a payload the sources accept, the server is stale. List the processes with:

```bash
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name like '%python%'\" | Select-Object ProcessId,CommandLine | Format-List"
```

## Proving a fix

A test that is green after a fix might have been green before. Undo the fix and watch the
test fail:

```bash
node tools/dev/mutate.mjs <file> --from "<text>" --to "<text>" -- <command>
```

The command runs twice: without the change it must pass, with it it must fail. Exit 5 means
it was red already and nothing was proven. Read the end of the red run: it must fail at the
assertion you expect, not at an import or syntax error. The file is restored afterwards.

The command after `--` runs without a shell, so `&&`, pipes and redirections need
`-- bash -c "a && b"`. From PowerShell a bare `bash` is WSL: name Git Bash by its path. A
command that cannot be started exits 2.

## Toolchains are pinned, exactly

`distribution/toolchains.json` names the versions; `release_preflight.py` and
`npm run set-version` refuse anything else. `npm run doctor` lists every deviation with its
install line.

Never call a bare `python`. On Windows use `py -3.12 …`; in npm scripts go through the
launcher and name what the command needs:

```bash
node tools/dev/python.mjs --needs ruff -m ruff format --check .
```

In a git worktree a bare `py -3.12` imports the main checkout: set `PYTHONPATH=src`.

## Visual baselines

`tests/e2e/visual-baseline.spec.ts-snapshots/` holds one set per platform (`-win32`,
`-linux`, `-darwin`). The "Generate visual baselines" workflow only fills in **missing**
images:

- to accept a deliberate design change, delete the affected images for the platforms you
  cannot photograph yourself and let the workflow refill them; the run right after the
  deletion is red until they land;
- a changed image is always a failure a person has to look at, never an automatic update.

## The test world grows, it does not change

`tests/world/` is the one world every suite, the README pictures and the shipped example
world are built from. Any agent may extend it without asking.

- **Append, do not change.** Existing ids, positions and texts stay. A test that needs
  something new adds it to the world instead of inventing it inline.
- **Changing what exists** is allowed only together with every test and baseline it breaks,
  in the same change.
- **German first, English in the same change.** `texts/*.de.mjs` is the source,
  `texts/*.en.mjs` its translation; confirm an unchanged translation with
  `npm run world:update -- --confirm-translation <key>`.

New content goes into the check part (`parts/edge.mjs`, ids `x-…`) unless it is meant to be
seen. The base world (`parts/base.mjs`) ships and is what the README shows; growing it means
`npm run screenshots:readme`. The check part never ships.

Specs use `seedExampleWorld` or `mockExampleWorld` (`tests/e2e/support/example-world.ts`) and
name ids through `world.ids`. After any change run `npm run world:update`.

## Contracts are machine-checked

`npm run check` validates the schemas and fixtures in `contracts/`.
`contracts/fixtures/persistence/sqlite-migration-chain.v1.json` must list every schema step.
A migration step runs against databases that carry only `meta`: ask `sqlite_master` whether
a table exists before reading it.

## Platform branches are registered

Every branch on operating system, CPU, webview engine or desktop-versus-browser stands in
`contracts/platform-branches.json` with a reason. `npm run check:platform` fails on a branch
that is not there, on an entry whose branch is gone, and on a count or per-kind baseline that
differs in either direction; `npm run check:contracts` fails on an entry without a reason.
Before adding one, look for an adapter capability that answers the question instead. What the
scanner sees and how an entry is keyed: `docs/quality/platform-branches.md`.

## Frontend design

Read `docs/design/FRONTEND_STYLEGUIDE.md` first: its entry section, section 1 and
Definition of Done, then the sections for the task. `DESIGN.md` holds the product identity,
`packages/client/src/design/README.md` the system contract. A review alone does not
authorize edits; an implementation request does.
An own dialog, menu, overlay, portal or styled surface in `app/`, `modules/` or `shared/`
needs an entry with reason and decision in `contracts/design-exceptions.json`;
`npm run check:design-system` fails without the entry and on stale ones,
`npm run check:contracts` on a missing reason or decision.

## Gates

The full suites run once, when a version goes to acceptance.

For every task and every merge:

- `npm run check` (it includes the TypeScript check);
- the tests of the files you changed: `npx vitest run <file>`, a single Playwright spec, a
  single Python test module;
- the counter-check from "Proving a fix" for every fix;
- after a merge, a search for conflict markers.

Only for the acceptance of a version, on the frozen state:

- `npx vitest run` — all client unit tests.
- `npx playwright test` — product suite; needs the server on `:8010` and a fresh `dist/`.
- `npx playwright test --config playwright.design.config.ts` — design suite. It starts its
  own gallery and never reuses a running one; two worktrees at once each set
  `QUILTOR_DESIGN_PORT` (default 4174).
- `py -3.12 -m unittest discover -s tests/python -t tests/python` — backend.
  `npm run check` does **not** run it.
- the CI matrix and the Linux and macOS probe runs.

## A Windows note

Development happens on Windows with Git Bash. A here-document eats backslashes (`\\b`
arrives as a control character): write patch scripts to a file and run the file.
<!-- /agent-team:project -->
