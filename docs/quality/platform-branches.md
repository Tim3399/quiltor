# Platform branches

Every place the code asks which operating system, CPU, webview engine or host it runs on is
listed in [`contracts/platform-branches.json`](../../contracts/platform-branches.json), with
one sentence on why the branch exists. `npm run check:platform` compares the register with the
code and fails on any difference, in both directions.

## What counts

| Kind                 | Finding                                                                                                                                                                                                                                                           |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `os`                 | A call of `os_name()` outside the adapter package; `sys.platform`, `os.name`, `platform.system()` and friends anywhere; `process.platform`, `navigator.platform`, `navigator.userAgent`, Node's `os.platform()`/`os.type()`; Rust `cfg(target_os)`; shell `uname` |
| `cpu-arch`           | `machine_arch()`, `is_apple_silicon()`, `platform.machine()`, `process.arch`, `os.arch()`, Rust `target_arch`                                                                                                                                                     |
| `webview-engine`     | An `os` finding inside a symbol listed in `kindOverrides`: the symbol picks a renderer or webview engine                                                                                                                                                          |
| `desktop-vs-browser` | A comparison with a `ProcessRole` member or a table keyed by them; the client's `window.pywebview` expression                                                                                                                                                     |

A module constant whose value is one of these answers (`const WINDOWS = process.platform ===
"win32"`) makes every use of it a finding too, as `ref:WINDOWS`, in the symbol that uses it.
That holds one relative import deep, renamed or through a namespace import. A table or a
command result stored in a constant does not: the branch inside it is already a finding.

Capability calls of the adapter (`executable_name()`, `spawn_flags()`, ...) are not branches.
They are the shared answer the adapter exists for. Comments, docstrings and strings never
count.

## How an entry is keyed

`file` + `symbol` + `kind` + `pattern`, with `count` occurrences. `symbol` is the qualified
name (`Class.method`, a module-level binding by its name, `<module>` otherwise), so two
branches in one function with different patterns are two entries.

## Changing it

- A new branch fails as `unregistered`. Add an entry with a reason and raise the kind's
  `baseline` by one, or use an adapter capability instead.
- A removed branch fails as `orphaned`; remove the entry and lower the baseline.
- `--timings` prints how long the scan took and where.

The files come from `git ls-files` (tracked and untracked, `.gitignore` respected); only
without `.git` is the filesystem read. `scope.exempt` in the register names the directories
that are not scanned, each with a reason.

`tests/python/test_platform_system.py` remains the rule for _where_ raw OS queries may stand;
the register records _which_ branches exist.
