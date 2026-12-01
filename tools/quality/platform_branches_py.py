"""Python half of the platform-branch scanner (T-281).

Reads a JSON object ``{"root": ..., "files": [...]}`` on stdin and writes the findings as a
JSON list on stdout. Only the AST counts, so comments, docstrings and string literals never
produce a finding. tools/quality/platform_branches.mjs calls this through tools/dev/python.mjs
and does the reconciliation with the register.
"""

from __future__ import annotations

import ast
import json
import re
import sys
from collections.abc import Sequence
from pathlib import Path

# Calls of the platform adapter's OS answers. A finding wherever they are called outside the
# adapter package, in whatever form: comparison, variable, table lookup, argument.
ADAPTER_QUERIES = {
    "os_name": "os",
    "machine_arch": "cpu-arch",
    "is_apple_silicon": "cpu-arch",
}
ADAPTER_PACKAGE = "src/quiltor/infrastructure/platform/adapters/"
# Raw interpreter queries. They count everywhere; the architecture test decides where they
# may stand, the register records that they do.
RAW_ATTRIBUTES = {("sys", "platform"): "os", ("os", "name"): "os"}
RAW_CALLS = {
    ("platform", "system"): "os",
    ("platform", "mac_ver"): "os",
    ("platform", "win32_ver"): "os",
    ("platform", "machine"): "cpu-arch",
}
RAW_NAMES = {"IS_MAC", "IS_WINDOWS", "IS_LINUX"}
# Enums whose members name a platform answer. Comparing with a member, keying a table by one or
# matching on one is a branch; constructing or passing a member is not.
ENUM_KINDS = {"ProcessRole": "desktop-vs-browser", "PlatformKind": "os"}
# The runtime target's process role, read as a value: comparing it is a desktop-vs-browser
# branch even when the members it is compared with sit in a constant.
ROLE_VALUE = "process_role"


def _enum_member(node: ast.AST) -> str | None:
    if (
        isinstance(node, ast.Attribute)
        and isinstance(node.value, ast.Name)
        and node.value.id in ENUM_KINDS
    ):
        return node.value.id
    return None


def _held_enum(node: ast.AST) -> str | None:
    member = _enum_member(node)
    if member:
        return member
    if isinstance(node, (ast.Tuple, ast.List, ast.Set)):
        for item in node.elts:
            member = _enum_member(item)
            if member:
                return member
    return None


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
        constants: dict[str, tuple[str, str]],
        raw_names: dict[str, tuple[str, str]] | None = None,
        raw_calls: dict[str, tuple[str, str]] | None = None,
    ) -> None:
        self.file = file
        # Local names bound by `from sys import platform` and friends -> (kind, pattern).
        self.raw_names = raw_names or {}
        self.raw_calls = raw_calls or {}
        self.in_adapter = file.startswith(ADAPTER_PACKAGE)
        self.scope: list[str] = []
        self.findings: list[dict] = []
        # Module constants (own, or imported from a scanned module) -> (kind, defined name).
        self.constants = constants
        self.defining: str | None = None

    def symbol(self) -> str:
        if self.scope:
            return ".".join(self.scope)
        return self.defining or "<module>"

    def add(self, node: ast.AST, kind: str, pattern: str) -> None:
        self.findings.append(
            {
                "file": self.file,
                "symbol": self.symbol(),
                "kind": kind,
                "pattern": pattern,
                "line": getattr(node, "lineno", 0),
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

    def visit_Attribute(self, node: ast.Attribute) -> None:
        if isinstance(node.value, ast.Name):
            raw = RAW_ATTRIBUTES.get((node.value.id, node.attr))
            if raw:
                self.add(node, raw, f"{node.value.id}.{node.attr}")
        self.generic_visit(node)

    def visit_Name(self, node: ast.Name) -> None:
        if isinstance(node.ctx, ast.Load):
            if node.id in RAW_NAMES:
                self.add(node, "os", node.id)
            elif node.id in self.raw_names:
                self.add(node, *self.raw_names[node.id])
            elif node.id in self.constants and node.id != self.defining:
                kind, name = self.constants[node.id]
                self.add(node, kind, f"ref:{name}")

    def visit_Compare(self, node: ast.Compare) -> None:
        parts = [node.left, *node.comparators]
        enum = next((held for held in map(_held_enum, parts) if held), None)
        # `role is not None` asks whether a role was given, not which one.
        if enum is None and any(map(_reads_role, parts)) and not any(map(_is_none, parts)):
            enum = "ProcessRole"
        if enum:
            self.add(node, ENUM_KINDS[enum], f"{enum} comparison")
        self.generic_visit(node)

    def visit_Dict(self, node: ast.Dict) -> None:
        enum = next((_enum_member(key) for key in node.keys if key and _enum_member(key)), None)
        if enum:
            self.add(node, ENUM_KINDS[enum], f"{enum} table")
        self.generic_visit(node)

    def visit_Match(self, node: ast.Match) -> None:
        enum = next(
            (
                _enum_member(pattern.value)
                for case in node.cases
                for pattern in ast.walk(case.pattern)
                if isinstance(pattern, ast.MatchValue) and _enum_member(pattern.value)
            ),
            None,
        )
        if enum is None and _reads_role(node.subject):
            enum = "ProcessRole"
        if enum:
            self.add(node, ENUM_KINDS[enum], f"{enum} match")
        self.generic_visit(node)


def _module_constants(tree: ast.Module, file: str) -> dict[str, str]:
    """Module-level names whose initialiser holds a platform finding, with its kind."""
    found: dict[str, str] = {}
    for statement in tree.body:
        targets: Sequence[ast.expr] = ()
        value = None
        if isinstance(statement, ast.Assign):
            targets, value = statement.targets, statement.value
        elif isinstance(statement, ast.AnnAssign) and statement.value is not None:
            targets, value = [statement.target], statement.value
        if value is None or len(targets) != 1 or not isinstance(targets[0], ast.Name):
            continue
        probe = Scanner(file, {})
        probe.visit(value)
        if probe.findings:
            found[targets[0].id] = probe.findings[0]["kind"]
    return found


# A cheap textual superset of every pattern above. Only files that match are parsed; the AST
# then decides, so a match in a comment or string still produces no finding.
TRIGGER = re.compile(
    r"os_name|machine_arch|is_apple_silicon|sys\.platform|\bos\.name\b"
    r"|\bplatform\.(?:system|mac_ver|win32_ver|machine)\b|\bIS_(?:MAC|WINDOWS|LINUX)\b"
    r"|ProcessRole|PlatformKind|process_role|\bfrom\s+(?:sys|os|platform)\s+import\b"
)


def _module_candidates(file: str, node: ast.ImportFrom) -> list[str]:
    """Scanned files an import can name: relative to the file, or absolute from src/ or root."""
    parts = node.module.split(".") if node.module else []
    if node.level:
        base = Path(file).parent
        for _ in range(node.level - 1):
            base = base.parent
        bases = [base.joinpath(*parts)]
    elif parts:
        bases = [Path("src").joinpath(*parts), Path(*parts)]
    else:
        return []
    return [
        candidate
        for module in bases
        for candidate in (module.with_suffix(".py").as_posix(), f"{module.as_posix()}/__init__.py")
    ]


RawImports = dict[str, tuple[str, str]]


def _raw_imports(tree: ast.Module) -> tuple[RawImports, RawImports]:
    """`from sys import platform` binds the raw query to a bare name; so do the call forms."""
    names: RawImports = {}
    calls: RawImports = {}
    for node in tree.body:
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


def scan(root: Path, files: list[str]) -> list[dict]:
    sources = {file: (root / file).read_text(encoding="utf-8") for file in files}
    trees: dict[str, ast.Module] = {
        file: ast.parse(source, filename=file)
        for file, source in sources.items()
        if TRIGGER.search(source)
    }
    own = {file: _module_constants(tree, file) for file, tree in trees.items()}
    # A file that only imports a constant from a matched module matches by the constant's name.
    exported = {name for constants in own.values() for name in constants}
    if exported:
        names = re.compile(r"\b(?:" + "|".join(map(re.escape, sorted(exported))) + r")\b")
        for file, source in sources.items():
            if file not in trees and names.search(source):
                trees[file] = ast.parse(source, filename=file)
                own[file] = {}
    findings: list[dict] = []
    for file, tree in trees.items():
        constants = {name: (kind, name) for name, kind in own[file].items()}
        for node in tree.body:
            if not isinstance(node, ast.ImportFrom):
                continue
            for candidate in _module_candidates(file, node):
                exported = own.get(candidate)
                if exported is None:
                    continue
                for alias in node.names:
                    if alias.name in exported:
                        constants[alias.asname or alias.name] = (exported[alias.name], alias.name)
                break
        scanner = Scanner(file, constants, *_raw_imports(tree))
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
