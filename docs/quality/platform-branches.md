# Platform branches

Every place the code asks which operating system, CPU, webview engine or host it runs on is
listed in [`contracts/platform-branches.json`](../../contracts/platform-branches.json), with
one sentence on why the branch exists. `npm run check:platform` compares the register with the
code and fails on any difference, in both directions.

## What counts

| Kind                 | Finding                                                                                                                                                                                                                                                                                                                               |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `os`                 | A call of `os_name()` outside the adapter package; `sys.platform`, `os.name`, `platform.system()` and friends anywhere; a comparison with a `PlatformKind` member or a table keyed by them; `process.platform`, `navigator.platform`, `navigator.userAgent`, Node's `os.platform()`/`os.type()`; Rust `cfg(target_os)`; shell `uname` |
| `cpu-arch`           | `machine_arch()`, `is_apple_silicon()`, `platform.machine()`, `process.arch`, `os.arch()`, Rust `target_arch`                                                                                                                                                                                                                         |
| `webview-engine`     | An `os` finding inside a symbol listed in `kindOverrides`: the symbol picks a renderer or webview engine                                                                                                                                                                                                                              |
| `desktop-vs-browser` | A comparison with a `ProcessRole` member or with `process_role` (not with `None`), a table keyed by members, a `match` on them; the client's `window.pywebview` expression                                                                                                                                                            |

A module constant whose value is one of these answers (`const WINDOWS = process.platform ===
"win32"`) makes every use of it a finding too, as `ref:WINDOWS`, in the symbol that uses it.
That holds across one import, relative or absolute (`from quiltor.a.b import X` resolves to
`src/quiltor/a/b.py`), renamed, through a namespace import or a barrel. A table or a command
result stored in a constant does not: the branch inside it is already a finding.

### Spellings it reads, and where it stops

The scanner reads the spellings real code uses for the same question:

- `const { platform } = process`, `const { userAgent } = navigator`, also through
  `globalThis.` — one finding per property at the destructuring;
- optional chains, `globalThis.navigator?.userAgent`;
- `import { platform, arch } from "node:process"` and a default or namespace import of it —
  a finding at each use;
- `require("node:os")` and `require("os")`, bound to a name or destructured, like the
  `import` forms;
- Python `from sys import platform`, `from os import name`, `from platform import system`
  (and the other `platform` calls), renamed or not — a finding at each use.

Deliberately out of reach, because nobody writes them by accident: element access with a
string (`process["platform"]`, `getattr(sys, "platform")`), a module bound under another name
by assignment (`const p = process`, `s = sys`), `import platform as p`, dynamic `import()`,
and a platform answer wrapped in a function — `isWin()` counts where it is defined, not where
it is called. A constant that holds the answer counts at each use; a variable inside a
function does not (`role = target.process_role` and then `role in X` is not seen).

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
