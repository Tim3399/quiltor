"""Python half of the platform-branch scanner (T-281).

Reads a JSON object ``{"root": ..., "files": [...]}`` on stdin and writes the findings as a
JSON list on stdout. Only the AST counts, so comments, docstrings and string literals never
produce a finding. tools/quality/platform_branches.mjs calls this through tools/dev/python.mjs
and does the reconciliation with the register. docs/quality/platform-branches.md lists what is
seen.
"""

from __future__ import annotations

import ast
import json
import re
import sys
from collections.abc import Sequence
from functools import cache
from pathlib import Path

# Calls of the platform adapter's OS answers. A finding wherever they are called outside the
# adapter package, in whatever form: comparison, variable, table lookup, argument.
ADAPTER_QUERIES = {
    "os_name": "os",
    "machine_arch": "cpu-arch",
    "is_apple_silicon": "cpu-arch",
}
ADAPTER_PACKAGE = "src/quiltor/infrastructure/platform/adapters/"
# Raw interpreter and webview queries. They count everywhere; the architecture test decides
# where they may stand, the register records that they do.
RAW_ATTRIBUTES = {
    ("sys", "platform"): "os",
    ("os", "name"): "os",
    ("webview", "guilib"): "webview-engine",
    ("webview", "platform"): "webview-engine",
}
RAW_CALLS = {
    ("platform", "system"): "os",
    ("platform", "mac_ver"): "os",
    ("platform", "win32_ver"): "os",
    ("platform", "uname"): "os",
    ("os", "uname"): "os",
    ("platform", "machine"): "cpu-arch",
}
RAW_NAMES = {"IS_MAC", "IS_WINDOWS", "IS_LINUX"}
# Enums whose members name a platform answer. Comparing with a member, keying a table by one or
# matching on one is a branch; constructing or passing a member is not.
ENUM_KINDS = {
    "ProcessRole": "desktop-vs-browser",
    "HostKind": "desktop-vs-browser",
    "PlatformKind": "os",
    "Architecture": "cpu-arch",
}
# The fields of the runtime target and the build profile that hold such an enum.
FIELD_ENUMS = {"platform": "PlatformKind", "host": "HostKind", "architecture": "Architecture"}
# The values of those enums, as runtime_target.py declares them (a test holds them equal).
ENUM_VALUES = {
    "PlatformKind": {"macos", "windows", "linux", "ios", "android", "web", "any"},
    "HostKind": {"desktop", "mobile", "web", "python"},
    "Architecture": {"arm64", "x86_64", "universal", "wasm", "platform-independent"},
}
# Objects with a `platform` attribute of their own, which the raw queries above cover.
NOT_A_TARGET = {"sys", "webview"}
# The runtime target's process role, read as a value: comparing it is a desktop-vs-browser
# branch even when the members it is compared with sit in a constant.
ROLE_VALUE = "process_role"
# Methods that turn an answer into an answer.
ANSWER_METHODS = {"lower", "upper", "casefold", "startswith", "endswith"}

# A cheap textual superset of the queries, built from the tables above; the AST decides. Files
# that only pass on or import a constant are added later, by the constant's name.
# Plain substrings: many times faster than one regular expression of alternatives.
TRIGGERS = tuple(
    sorted(
        {
            *(
                word
                for module, name in (*RAW_ATTRIBUTES, *RAW_CALLS)
                for word in (f"{module}.{name}", f"from {module} import")
            ),
            *RAW_NAMES,
            *ADAPTER_QUERIES,
            *ENUM_KINDS,
            ROLE_VALUE,
            *(f".{field}" for field in FIELD_ENUMS),
        }
    )
)
# A module that re-exports everything does not name the constant it passes on.
STAR_IMPORT = re.compile(r"\bimport \*")

# What a module-level name stands for, in its own module and wherever it is imported:
#   ("constant", kind, name)  a platform answer, every use is a finding
#   ("members", enum)         a tuple of enum members, comparing with it is a finding
#   ("strings", values)       a tuple of strings, comparing a target field with it is one
Entry = tuple
Span = tuple[int, int, int | None, int | None]
RawImports = dict[str, tuple[str, str]]


def _span(node: ast.expr | ast.stmt | ast.pattern) -> Span:
    return node.lineno, node.col_offset, node.end_lineno, node.end_col_offset


def _enum_member(node: ast.AST) -> str | None:
    if (
        isinstance(node, ast.Attribute)
        and isinstance(node.value, ast.Name)
        and node.value.id in ENUM_KINDS
    ):
        return node.value.id
    return None


def _items(node: ast.AST) -> list[ast.expr] | None:
    """The elements of a tuple, list or set, written out or through `tuple()` and friends."""
    if (
        isinstance(node, ast.Call)
        and isinstance(node.func, ast.Name)
        and node.func.id in {"tuple", "list", "set", "frozenset"}
        and len(node.args) == 1
    ):
        node = node.args[0]
    if isinstance(node, (ast.Tuple, ast.List, ast.Set)):
        return node.elts
    return None


def _strings(node: ast.AST) -> set[str] | None:
    items = _items(node) if not isinstance(node, ast.Constant) else [node]
    if not items:
        return None
    values = [
        item.value
        for item in items
        if isinstance(item, ast.Constant) and isinstance(item.value, str)
    ]
    return set(values) if len(values) == len(items) else None


def _enum_values(strings: set[str]) -> bool:
    """Only values of one enum can turn a comparison with them into a finding."""
    return any(strings <= values for values in ENUM_VALUES.values())


def _dotted(node: ast.AST) -> str | None:
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        left = _dotted(node.value)
        return None if left is None else f"{left}.{node.attr}"
    return None


def _field(node: ast.AST) -> tuple[str, bool] | None:
    """(enum, read through `.value`) for a read of a target's platform, host or architecture."""
    by_value = False
    if isinstance(node, ast.Attribute) and node.attr == "value":
        node, by_value = node.value, True
    if not isinstance(node, ast.Attribute) or node.attr not in FIELD_ENUMS:
        return None
    if isinstance(node.value, ast.Name) and node.value.id in NOT_A_TARGET:
        return None
    return FIELD_ENUMS[node.attr], by_value


def _reads_role(node: ast.AST) -> bool:
    return any(
        (isinstance(part, ast.Name) and part.id == ROLE_VALUE)
        or (isinstance(part, ast.Attribute) and part.attr == ROLE_VALUE)
        for part in ast.walk(node)
    )


def _is_none(node: ast.AST) -> bool:
    return isinstance(node, ast.Constant) and node.value is None


class Scanner(ast.NodeVisitor):
    def __init__(
        self,
        file: str,
        names: dict[str, Entry] | None = None,
        spaces: dict[str, dict[str, Entry]] | None = None,
        raw_names: dict[str, tuple[str, str]] | None = None,
        raw_calls: dict[str, tuple[str, str]] | None = None,
    ) -> None:
        self.file = file
        # Module-level names, own or imported, and the modules imported as a namespace.
        self.names = names or {}
        self.spaces = spaces or {}
        # Local names bound by `from sys import platform` and friends -> (kind, pattern).
        self.raw_names = raw_names or {}
        self.raw_calls = raw_calls or {}
        self.in_adapter = file.startswith(ADAPTER_PACKAGE)
        self.scope: list[str] = []
        self.findings: list[dict] = []
        self.positions: set[Span] = set()
        self.defining: str | None = None

    def symbol(self) -> str:
        if self.scope:
            return ".".join(self.scope)
        return self.defining or "<module>"

    def add(self, node: ast.expr | ast.stmt | ast.pattern, kind: str, pattern: str) -> None:
        self.positions.add(_span(node))
        self.findings.append(
            {
                "file": self.file,
                "symbol": self.symbol(),
                "kind": kind,
                "pattern": pattern,
                "line": node.lineno,
            }
        )

    def _nested(self, node: ast.AST, name: str) -> None:
        self.scope.append(name)
        self.generic_visit(node)
        self.scope.pop()

    def visit_ClassDef(self, node: ast.ClassDef) -> None:
        self._nested(node, node.name)

    def visit_FunctionDef(self, node: ast.FunctionDef) -> None:
        self._nested(node, node.name)

    def visit_AsyncFunctionDef(self, node: ast.AsyncFunctionDef) -> None:
        self._nested(node, node.name)

    def _visit_module_binding(self, node: ast.AST, targets: list[ast.expr]) -> None:
        names = [target.id for target in targets if isinstance(target, ast.Name)]
        if not self.scope and len(names) == 1:
            self.defining = names[0]
            self.generic_visit(node)
            self.defining = None
        else:
            self.generic_visit(node)

    def visit_Assign(self, node: ast.Assign) -> None:
        self._visit_module_binding(node, node.targets)

    def visit_AnnAssign(self, node: ast.AnnAssign) -> None:
        self._visit_module_binding(node, [node.target])

    def visit_Call(self, node: ast.Call) -> None:
        func = node.func
        name = None
        if isinstance(func, ast.Name):
            name = func.id
            raw_call = self.raw_calls.get(name)
            if raw_call:
                self.add(node, *raw_call)
                self.generic_visit(node)
                return
        elif isinstance(func, ast.Attribute):
            name = func.attr
            if isinstance(func.value, ast.Name):
                raw = RAW_CALLS.get((func.value.id, func.attr))
                if raw:
                    self.add(node, raw, f"{func.value.id}.{func.attr}()")
                    self.generic_visit(node)
                    return
        if name in ADAPTER_QUERIES and not self.in_adapter:
            self.add(node, ADAPTER_QUERIES[name], f"{name}()")
        self.generic_visit(node)

    def _use(self, node: ast.expr, entry: Entry | None) -> None:
        if entry and entry[0] == "constant":
            self.add(node, entry[1], f"ref:{entry[2]}")

    def visit_Attribute(self, node: ast.Attribute) -> None:
        if isinstance(node.value, ast.Name):
            raw = RAW_ATTRIBUTES.get((node.value.id, node.attr))
            if raw:
                self.add(node, raw, f"{node.value.id}.{node.attr}")
        if isinstance(node.ctx, ast.Load):
            self._use(node, self.spaces.get(_dotted(node.value) or "", {}).get(node.attr))
        self.generic_visit(node)

    def visit_Name(self, node: ast.Name) -> None:
        if isinstance(node.ctx, ast.Load):
            if node.id in RAW_NAMES:
                self.add(node, "os", node.id)
            elif node.id in self.raw_names:
                self.add(node, *self.raw_names[node.id])
            elif node.id != self.defining:
                self._use(node, self.names.get(node.id))

    def _entry(self, node: ast.AST) -> Entry | None:
        if isinstance(node, ast.Name):
            return self.names.get(node.id)
        if isinstance(node, ast.Attribute):
            return self.spaces.get(_dotted(node.value) or "", {}).get(node.attr)
        return None

    def _held_enum(self, node: ast.AST) -> str | None:
        """The enum a member, a tuple of members or a module tuple of them belongs to."""
        entry = self._entry(node)
        if entry and entry[0] == "members":
            return entry[1]
        return next(filter(None, map(_enum_member, [node, *(_items(node) or [])])), None)

    def _field_compare(self, parts: list[ast.expr]) -> str | None:
        """A target field compared by string, by `.value` or with a tuple of strings."""
        if any(map(_is_none, parts)):
            return None
        for index, part in enumerate(parts):
            field = _field(part)
            if not field:
                continue
            enum, by_value = field
            if by_value:
                return enum
            for other in parts[:index] + parts[index + 1 :]:
                entry = self._entry(other)
                values = entry[1] if entry and entry[0] == "strings" else _strings(other)
                if values and values <= ENUM_VALUES[enum]:
                    return enum
        return None

    def visit_Compare(self, node: ast.Compare) -> None:
        parts = [node.left, *node.comparators]
        enum = next(filter(None, map(self._held_enum, parts)), None)
        # `role is not None` asks whether a role was given, not which one.
        if enum is None and any(map(_reads_role, parts)) and not any(map(_is_none, parts)):
            enum = "ProcessRole"
        enum = enum or self._field_compare(parts)
        if enum:
            self.add(node, ENUM_KINDS[enum], f"{enum} comparison")
        self.generic_visit(node)

    def visit_Dict(self, node: ast.Dict) -> None:
        enum = next(filter(None, (_enum_member(key) for key in node.keys if key)), None)
        if enum:
            self.add(node, ENUM_KINDS[enum], f"{enum} table")
        self.generic_visit(node)

    def visit_Match(self, node: ast.Match) -> None:
        values = [
            pattern.value
            for case in node.cases
            for pattern in ast.walk(case.pattern)
            if isinstance(pattern, ast.MatchValue)
        ]
        enum = next(filter(None, map(_enum_member, values)), None)
        if enum is None and _reads_role(node.subject):
            enum = "ProcessRole"
        field = _field(node.subject)
        if enum is None and field:
            literals = {v.value for v in values if isinstance(v, ast.Constant)}
            if field[1] or (literals and literals <= ENUM_VALUES[field[0]]):
                enum = field[0]
        if enum:
            self.add(node, ENUM_KINDS[enum], f"{enum} match")
        self.generic_visit(node)


def _is_answer(node: ast.expr, scanner: Scanner) -> bool:
    """The module-constant rule, the same as for JS (platform_branches.mjs): the value is the
    answer itself. A table or the result of another call is not."""
    if _span(node) in scanner.positions:
        return True
    if isinstance(node, (ast.Compare, ast.BoolOp, ast.IfExp, ast.BinOp, ast.JoinedStr)):
        return True
    if isinstance(node, ast.UnaryOp):
        return isinstance(node.op, ast.Not)
    if isinstance(node, ast.Attribute):
        return _is_answer(node.value, scanner)
    return (
        isinstance(node, ast.Call)
        and isinstance(node.func, ast.Attribute)
        and node.func.attr in ANSWER_METHODS
        and _is_answer(node.func.value, scanner)
    )


def _own_entries(
    tree: ast.Module, file: str, raw: tuple[RawImports, RawImports]
) -> dict[str, Entry]:
    found: dict[str, Entry] = {}
    for statement in tree.body:
        targets: Sequence[ast.expr] = ()
        value = None
        if isinstance(statement, ast.Assign):
            targets, value = statement.targets, statement.value
        elif isinstance(statement, ast.AnnAssign) and statement.value is not None:
            targets, value = [statement.target], statement.value
        if value is None or len(targets) != 1 or not isinstance(targets[0], ast.Name):
            continue
        name = targets[0].id
        # `__all__` lists exports; it is no tuple anybody compares with.
        if name.startswith("__"):
            continue
        items = _items(value)
        if items is not None:
            enum = next(filter(None, map(_enum_member, items)), None)
            if enum:
                found[name] = ("members", enum)
            elif (strings := _strings(value)) and _enum_values(strings):
                found[name] = ("strings", frozenset(strings))
            continue
        # A table keyed by members is the branch itself; reading it later is not another one.
        if isinstance(value, ast.Dict):
            continue
        probe = Scanner(file, raw_names=raw[0], raw_calls=raw[1])
        probe.visit(value)
        if probe.findings and _is_answer(value, probe):
            found[name] = ("constant", probe.findings[0]["kind"], name)
    return found


@cache
def _module_candidates(file: str, level: int, module: str | None) -> list[str]:
    """Scanned files an import can name: relative to the file, or absolute from src/ or root."""
    parts = module.split(".") if module else []
    if level:
        base = Path(file).parent
        for _ in range(level - 1):
            base = base.parent
        bases = [base.joinpath(*parts)]
    elif parts:
        bases = [Path("src").joinpath(*parts), Path(*parts)]
    else:
        return []
    return [
        candidate
        for target in bases
        for candidate in (
            target.with_suffix(".py").as_posix() if target.name else "",
            (target / "__init__.py").as_posix(),
        )
    ]


def _named_modules(node: ast.AST) -> list[tuple[str, int, str]]:
    """(bound name, level, module) of every module an import statement can name."""
    if isinstance(node, ast.Import):
        return [(alias.asname or alias.name, 0, alias.name) for alias in node.names]
    if not isinstance(node, ast.ImportFrom):
        return []
    return [
        (
            alias.asname or alias.name,
            node.level,
            f"{node.module}.{alias.name}" if node.module else alias.name,
        )
        for alias in node.names
        if alias.name != "*"
    ]


def _import_targets(nodes: Sequence[ast.AST], file: str) -> set[str]:
    """The files the imports of `nodes` can name, submodules of a `from` import included."""
    targets: set[str] = set()
    for node in nodes:
        if isinstance(node, ast.ImportFrom):
            targets.update(_module_candidates(file, node.level, node.module))
        for _, level, name in _named_modules(node):
            targets.update(_module_candidates(file, level, name))
    return targets


def _imported(
    nodes: Sequence[ast.AST], file: str, exported: dict[str, dict[str, Entry]]
) -> tuple[dict[str, Entry], dict[str, dict[str, Entry]]]:
    """The entries `nodes` import, by name and by module namespace."""

    def module(level: int, name: str | None) -> dict[str, Entry] | None:
        found = (exported.get(path) for path in _module_candidates(file, level, name))
        return next((entries for entries in found if entries is not None), None)

    names: dict[str, Entry] = {}
    spaces: dict[str, dict[str, Entry]] = {}
    for node in nodes:
        for local, level, name in _named_modules(node):
            if entries := module(level, name):
                spaces[local] = entries
        if isinstance(node, ast.ImportFrom):
            source = module(node.level, node.module) or {}
            for alias in node.names:
                if alias.name == "*":
                    names.update(source)
                elif alias.name in source:
                    names[alias.asname or alias.name] = source[alias.name]
    return names, spaces


def _raw_imports(nodes: list[ast.AST]) -> tuple[RawImports, RawImports]:
    """`from sys import platform` binds the raw query to a bare name; so do the call forms."""
    names: RawImports = {}
    calls: RawImports = {}
    for node in nodes:
        if not isinstance(node, ast.ImportFrom) or node.level or not node.module:
            continue
        for alias in node.names:
            key = (node.module, alias.name)
            local = alias.asname or alias.name
            if key in RAW_ATTRIBUTES:
                names[local] = (RAW_ATTRIBUTES[key], f"{node.module}.{alias.name}")
            elif key in RAW_CALLS:
                calls[local] = (RAW_CALLS[key], f"{node.module}.{alias.name}()")
    return names, calls


def _collect(
    trees: dict[str, ast.Module], raw: dict[str, tuple[RawImports, RawImports]]
) -> dict[str, dict[str, Entry]]:
    """What every parsed module exports, its own entries and those it imports."""
    exported = {file: _own_entries(tree, file, raw[file]) for file, tree in trees.items()}
    # A module-level import passes an entry on, through as many modules as it takes.
    passed_on = True
    while passed_on:
        passed_on = False
        for file, tree in trees.items():
            for name, entry in _imported(tree.body, file, exported)[0].items():
                if name not in exported[file]:
                    exported[file][name] = entry
                    passed_on = True
    return exported


def scan(root: Path, files: list[str]) -> list[dict]:
    texts = {file: (root / file).read_text(encoding="utf-8") for file in files}
    chosen = [file for file in files if any(word in texts[file] for word in TRIGGERS)]
    trees: dict[str, ast.Module] = {}
    nodes: dict[str, list[ast.AST]] = {}
    raw: dict[str, tuple[RawImports, RawImports]] = {}
    # Parse, collect the entries, and go on while their names lead to further files.
    while chosen:
        for file in chosen:
            trees[file] = ast.parse(texts[file], filename=file)
            nodes[file] = [
                node
                for node in ast.walk(trees[file])
                if isinstance(node, (ast.Import, ast.ImportFrom))
            ]
            raw[file] = _raw_imports(nodes[file])
        exported = _collect(trees, raw)
        names = sorted({name for entries in exported.values() for name in entries})
        by_name = re.compile(rf"\b(?:{'|'.join(map(re.escape, names))})\b") if names else None
        # A tuple of values holds no query word: the modules a parsed file imports from count.
        imported = {path for file in chosen for path in _import_targets(nodes[file], file)}
        chosen = [
            file
            for file in files
            if file not in trees
            and (
                file in imported
                or (by_name and (by_name.search(texts[file]) or STAR_IMPORT.search(texts[file])))
            )
        ]
    findings: list[dict] = []
    if not trees:
        return findings
    exported = _collect(trees, raw)
    for file, tree in trees.items():
        names_here, spaces = _imported(nodes[file], file, exported)
        scanner = Scanner(file, {**exported[file], **names_here}, spaces, *raw[file])
        scanner.visit(tree)
        findings.extend(scanner.findings)
    return findings


def main() -> int:
    request = json.loads(sys.stdin.read())
    try:
        findings = scan(Path(request["root"]), request["files"])
    except SyntaxError as error:
        print(
            f"Python syntax error in {error.filename}:{error.lineno}: {error.msg}", file=sys.stderr
        )
        return 1
    sys.stdout.write(json.dumps(findings))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
