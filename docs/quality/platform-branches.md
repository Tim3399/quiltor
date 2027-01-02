# Platform branches

Every place the code asks which operating system, CPU, webview engine or host it runs on is
listed in [`contracts/platform-branches.json`](../../contracts/platform-branches.json), with
one sentence on why the branch exists. `npm run check:platform` compares the register with the
code and fails on any difference, in both directions.

## Kinds

| Kind                 | What it is                                                            |
| -------------------- | --------------------------------------------------------------------- |
| `os`                 | which operating system                                                |
| `cpu-arch`           | which processor                                                       |
| `webview-engine`     | which web view or renderer: the `webview` queries and `kindOverrides` |
| `desktop-vs-browser` | which host or process role: `ProcessRole`, `HostKind`, `pywebview`    |

A pattern scanner cannot see everything. The two lists below are the whole promise: the scanner
sees the spellings under "Seen", each held by a test of the same ID
(`tools/quality/platform_closed_list.test.mjs`); what a row names in backticks stands, as its own
token, on a line of that test's fixture that takes part in an expected finding. A spelling no row
names is left to review, and "Not seen" lists the known ones.

Capability calls of the adapter (`executable_name()`, `spawn_flags()`, ...) are not branches.
They are the shared answer the adapter exists for.

## Module constants

The same rule for JavaScript and Python. A **module constant** is a module-level binding of one
name whose value is the platform answer itself: the query, a comparison, negation, boolean
combination or choice, an attribute or property of an answer, a string method on it (in
JavaScript also `.test(` with it as the argument), or a string built from it. A table or the
result of any other call, and what is read from them, is not one: the branch inside is already a
finding, and reading the value later is not another branch.

Every use of a module constant is a finding (`ref:NAME`) in the symbol that uses it: in its own
module, imported by name (renamed or not), read through its module as a namespace, and passed on
by a re-export, over as many modules as it takes. JavaScript follows relative imports, Python
relative and absolute ones.

A module-level tuple, list or set of enum members or of strings is not a constant: comparing a
target's platform, host or architecture with it is the finding.

## Seen

### JavaScript and TypeScript

| ID    | Seen                                                                                                                                                     |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| JS-01 | `process.platform`                                                                                                                                       |
| JS-02 | `process.arch`                                                                                                                                           |
| JS-03 | `navigator.platform`                                                                                                                                     |
| JS-04 | `navigator.userAgent`                                                                                                                                    |
| JS-05 | `navigator.userAgentData`                                                                                                                                |
| JS-06 | the same reads through a cast (`as`), `!` or parentheses                                                                                                 |
| JS-07 | the same reads through `globalThis` and optional chains (`?.`)                                                                                           |
| JS-08 | `const { platform, arch } = process`, also with nested patterns beside it                                                                                |
| JS-09 | `const { userAgentData } = navigator`, also behind a longer chain (`self.navigator`)                                                                     |
| JS-10 | `import { platform } from "node:process"`                                                                                                                |
| JS-11 | a default or namespace import of `node:process`                                                                                                          |
| JS-12 | `os.platform()` of `node:os` (or `"os"`)                                                                                                                 |
| JS-13 | `os.type()` of `node:os` (or `"os"`)                                                                                                                     |
| JS-14 | `os.arch()` of `node:os` (or `"os"`)                                                                                                                     |
| JS-15 | `os.machine()` of `node:os` (or `"os"`)                                                                                                                  |
| JS-16 | `require("node:os")`, bound (`const os = require`) or destructured (`const { arch } = require`)                                                          |
| JS-17 | the `pywebview` expression: `window.pywebview` and the bare `pywebview`                                                                                  |
| JS-18 | a constant holding a comparison (`===`), a negation (`!process`), a choice (`?`) or a property of an answer (`.length`)                                  |
| JS-19 | a constant holding a query call (`os.platform()`)                                                                                                        |
| JS-20 | a constant holding a template or a concatenation (`+`) built from an answer                                                                              |
| JS-21 | a constant holding `.toLowerCase()`, `.toUpperCase()`, `.startsWith(`, `.endsWith(` or `.includes(` on an answer, or `.test(` with an answer as argument |
| JS-22 | a constant imported from a relative module, renamed (`as`) or not                                                                                        |
| JS-23 | a constant read through a namespace import                                                                                                               |
| JS-24 | a constant passed on by `export * from`                                                                                                                  |
| JS-25 | a constant passed on by a renaming re-export (`export {`, `as`), over several modules                                                                    |
| JS-26 | a constant imported and exported again (`export {`)                                                                                                      |
| JS-27 | a constant with a dollar sign in its name, `$WIN`                                                                                                        |
| JS-28 | every extension of the family, read and imported across: `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`                                    |

### Python

| ID    | Seen                                                                                                                                                                                 |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| PY-01 | `sys.platform`                                                                                                                                                                       |
| PY-02 | `os.name`                                                                                                                                                                            |
| PY-03 | `from sys import platform`, `from os import name`, renamed (`as`) or not                                                                                                             |
| PY-04 | `platform.system()`                                                                                                                                                                  |
| PY-05 | `platform.mac_ver()`                                                                                                                                                                 |
| PY-06 | `platform.win32_ver()`                                                                                                                                                               |
| PY-07 | `platform.uname()`                                                                                                                                                                   |
| PY-08 | `os.uname()`                                                                                                                                                                         |
| PY-09 | `platform.machine()`                                                                                                                                                                 |
| PY-10 | a call imported by name (`from platform import system`)                                                                                                                              |
| PY-11 | `webview.guilib`                                                                                                                                                                     |
| PY-12 | `webview.platform`                                                                                                                                                                   |
| PY-13 | the name `IS_MAC`                                                                                                                                                                    |
| PY-14 | the name `IS_WINDOWS`                                                                                                                                                                |
| PY-15 | the name `IS_LINUX`                                                                                                                                                                  |
| PY-16 | `os_name()` of the adapter, outside the adapter package                                                                                                                              |
| PY-17 | `machine_arch()` of the adapter, outside the adapter package                                                                                                                         |
| PY-18 | `is_apple_silicon()` of the adapter, outside the adapter package                                                                                                                     |
| PY-19 | a `ProcessRole` member compared with `is`, `==`, `!=` or `in`                                                                                                                        |
| PY-20 | a `HostKind` member compared with `is`, `==`, `!=` or `in`                                                                                                                           |
| PY-21 | a `PlatformKind` member compared with `is`, `==`, `!=` or `in`                                                                                                                       |
| PY-22 | a `Architecture` member compared with `is`, `==`, `!=` or `in`                                                                                                                       |
| PY-23 | a table keyed by enum members                                                                                                                                                        |
| PY-24 | a `match` on enum members                                                                                                                                                            |
| PY-25 | any comparison or `match` of `process_role` (not with None)                                                                                                                          |
| PY-26 | `.platform`, `.host`, `.architecture` compared with a string that is a value of its enum                                                                                             |
| PY-27 | `.platform`, `.host`, `.architecture` read through `.value`, compared (`==`) or matched (`match`)                                                                                    |
| PY-28 | a `match` on `.platform`, `.host` or `.architecture` with its enum's values                                                                                                          |
| PY-29 | a comparison with a module tuple of enum members                                                                                                                                     |
| PY-30 | a field compared with a module tuple of its values, defined there, imported by name (`values import`) or read through its module (`from py.b import values`, `from . import values`) |
| PY-31 | a constant holding `==`, `not`, `and`, `or`, `if`, an attribute (`.system`) or a string built with `f"` or `+`                                                                       |
| PY-32 | a constant holding a query call (`system.os_name()`) or `.lower()`, `.upper()`, `.casefold()`, `.startswith(`, `.endswith(` on an answer                                             |
| PY-33 | a constant imported absolutely, renamed (`as`) or not                                                                                                                                |
| PY-34 | a constant imported relatively                                                                                                                                                       |
| PY-35 | a constant read through its module (`from py.py_35 import consts`, `from . import consts`, `consts.WIN`)                                                                             |
| PY-36 | a constant read through `import py.py_36.consts`, with or without `as`                                                                                                               |
| PY-37 | a constant passed on by a re-export (`__init__.py`)                                                                                                                                  |
| PY-38 | a constant passed on by a star import (`import *`)                                                                                                                                   |

### Rust

| ID    | Seen                                                                                                                                                                                                   |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| RS-01 | `cfg(target_os` as an attribute and `cfg!(`                                                                                                                                                            |
| RS-02 | predicates inside `not(`, `any(`, `all(`, over several lines                                                                                                                                           |
| RS-03 | the condition of `cfg_attr(`                                                                                                                                                                           |
| RS-04 | the predicates `windows` and `unix`                                                                                                                                                                    |
| RS-05 | `target_arch`                                                                                                                                                                                          |
| RS-06 | `target_family`                                                                                                                                                                                        |
| RS-07 | `std::env::consts::` followed by `OS`, `ARCH` or `FAMILY`, also as `consts::OS`                                                                                                                        |
| RS-08 | an attribute counts for the item directly below it (`mod`, `fn`; further attributes such as `#[allow` and `pub(crate) async` may stand between); on a statement (`let`) for the function that holds it |

### Shell, PowerShell and cmd

| ID     | Seen                                                      |
| ------ | --------------------------------------------------------- |
| SH-01  | `uname` in `.sh` and `.bash`                              |
| SH-02  | `$OSTYPE` and `${OSTYPE}`                                 |
| PS-01  | `$IsWindows`, `$IsMacOS`, `$IsLinux`                      |
| PS-02  | `$env:OS`                                                 |
| CMD-01 | `%OS%` in `.cmd` and `.bat`                               |
| CMD-02 | `%PROCESSOR_ARCHITECTURE%` and `%PROCESSOR_ARCHITEW6432%` |

Comments never count. In JavaScript and Python only the syntax tree counts, so strings and
docstrings never do either, and Rust string contents are ignored. In shell, PowerShell and cmd
every word outside a comment counts, inside a string too. In shell and PowerShell a `#` at the
start of a line or after a blank starts a comment for the scanner, inside a string as well.

## Not seen

| Spelling                                                                                               | Why it stays out                                                           |
| ------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| `process.env.OS`                                                                                       | no code asks Windows this way; `process.platform` is the question          |
| `process["platform"]`, `getattr(sys, "platform")`                                                      | nobody writes them by accident                                             |
| `const p = process`, `s = sys`, `import platform as p`                                                 | a module bound under another name would need data flow                     |
| dynamic `import()`, `export * as ns from`, a default-exported constant, `const { X } = require("./x")` | module forms the tree does not use for constants                           |
| a JavaScript constant imported through a path alias                                                    | the tree imports its constants relatively                                  |
| a constant built from another constant, or assigned inside a function                                  | the first one is counted where it is built; following further is data flow |
| an answer wrapped in a function (`isWin()`)                                                            | counts where it is defined, not where it is called                         |
| `os.release()`, `os.version()`, `os.EOL`, `path.sep`                                                   | they infer the platform from a side effect                                 |
| `"pywebview" in window`                                                                                | a string, and only the platform gateway may hold it                        |
| `platform.platform()`, `platform.processor()`, `sys.getwindowsversion()`                               | descriptions for reports; `platform.system()` is the question              |
| a target field kept in a local (`host = target.host; host == "web"`)                                   | needs data flow                                                            |
| a table keyed by strings and read with a target field                                                  | the keys are not tied to an enum                                           |
| a comparison with a string that is no value of the field's enum                                        | not a question about the target                                            |
| `webview.platforms.…`, `import webview.guilib`                                                         | pywebview internals, not used                                              |
| Rust `use std::env::consts::OS;` and then `OS`                                                         | the bare name says nothing by itself                                       |
| `[Environment]::OSVersion`, `$PSVersionTable.Platform`, `$env:PROCESSOR_ARCHITECTURE`                  | the repository has no PowerShell that asks them                            |
| `[ "$OS" = … ]`, `$HOSTTYPE`, `arch` in shell                                                          | `uname` and `$OSTYPE` are the spellings in use                             |
| Rust `use std::env::consts::{ARCH, OS};`                                                               | the grouped import is not read; the single `use …::OS;` line is            |
| `.slice(` and other methods on an answer in a constant                                                 | only the string methods the rows name pass an answer on                    |
| what follows `#` inside a shell or PowerShell string                                                   | read as a comment                                                          |
| `Dockerfile`, scripts without an extension, other file kinds                                           | only the extensions in `scope.extensions` are read                         |

## How an entry is keyed

`file` + `symbol` + `kind` + `pattern`, with `count` occurrences. `symbol` is the qualified
name (`Class.method`, a module-level binding by its name, a local binding that holds or wraps a
function by its name, `<module>` otherwise), so two branches in one function with different
patterns are two entries. In Rust it is the `fn` above the line, and for an outer attribute that
stands directly on an item that item. Shell, PowerShell and cmd findings stand in `<module>`.

## Changing it

- A new branch fails as `unregistered`. Add an entry with a reason and raise the kind's
  `baseline` by one, or use an adapter capability instead.
- A removed branch fails as `orphaned`; remove the entry and lower the baseline.
- A branch more or fewer in the same symbol fails as `count-exceeded` or `count-below`.
- A `kindOverrides` row without an OS finding, and in a git tree a `scope.exempt` path that no
  file matches, fail as stale.
- `node tools/quality/check_platform_branches.mjs --timings` prints how long the scan took.

`npm run check:platform` compares code and register. That every entry has a reason is held by
`npm run check:contracts`, which checks the register against its schema. Both run in
`npm run check`.

The files come from `git ls-files` (tracked and untracked, `.gitignore` respected); only
without `.git` is the filesystem read. `scope.exempt` in the register names what is not
scanned, directories and file-name patterns, each with a reason. A file link is not read
through, with or without `.git`, and a directory link is not followed.

`tests/python/test_platform_system.py` remains the rule for _where_ raw OS queries may stand;
the register records _which_ branches exist.
