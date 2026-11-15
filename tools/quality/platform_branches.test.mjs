import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { platformBranchKinds, scanPlatformBranches } from "./platform_branches.mjs";
import { reconcileRegister } from "./register.mjs";

const ADAPTERS = "src/quiltor/infrastructure/platform/adapters";
const scope = {
  extensions: [".py", ".ts", ".tsx", ".mjs", ".rs", ".sh", ".ps1"],
  exempt: [{ path: "exempt/", reason: "Fixture directory that must not be read." }],
};

// One tree for all cases: each TypeScript start costs a second or two.
const files = {
  // A1.1: every call form outside the adapter package.
  "src/app/forms.py": `
from quiltor.infrastructure.platform import system
from quiltor.infrastructure.platform.system import is_apple_silicon


class Installer:
    def direct(self):
        return system.os_name() == "windows"

    def variable(self):
        name = system.os_name()
        return name == "darwin"

    def lookup(self, table):
        return table.get(system.os_name())

    def argument(self):
        return Kind(system.os_name())

    def apple(self):
        return is_apple_silicon()

    def capability(self):
        return system.executable_name("quiltor")


class Other:
    def direct(self):
        """Never call os_name() here; sys.platform is for the adapter."""
        # system.os_name() in a comment is not a branch
        return "os_name()"
`,
  // Raw interpreter queries count inside the adapter package too.
  [`${ADAPTERS}/fixture.py`]: `
import platform
import sys


def machine_arch():
    return platform.machine()


def os_name():
    return "windows" if sys.platform == "win32" else "linux"
`,
  // A1.3: comparisons and tables with ProcessRole; construction and passing do not count.
  "src/app/roles.py": `
from quiltor.infrastructure.platform.runtime_target import ProcessRole


def compare(role):
    return role is ProcessRole.DESKTOP


def membership(target):
    return target.process_role in (ProcessRole.DESKTOP, ProcessRole.CLI)


def table():
    return {ProcessRole.WEB: 1, ProcessRole.SERVER: 2}


def construct(process_role=None):
    if process_role is not None:
        return build(process_role=ProcessRole.CLI)
    return ProcessRole("web")
`,
  // A1.2: a module constant, its uses in the same file, and a use in another file.
  "tools/dev/env.mjs": `
const WINDOWS = process.platform === "win32";
export const exe = (name) => (WINDOWS ? \`\${name}.exe\` : name);
export function shell() {
  if (WINDOWS) return "cmd";
  return "sh";
}
`,
  "packages/client/src/shared/apple.ts": `
export const IS_APPLE_OS =
  typeof navigator !== "undefined" && /Mac/i.test(\`\${navigator.platform || ""}\`);
export const selector = '[data-platform="mac"]';
`,
  "packages/client/src/shared/index.ts": `
export * from "./apple";
`,
  "packages/client/src/modules/c/Barrel.tsx": `
import { IS_APPLE_OS } from "../../shared";
export function Barrel() {
  return IS_APPLE_OS ? "mac" : "pc";
}
`,
  "packages/client/src/modules/a/Label.tsx": `
import { IS_APPLE_OS as apple } from "../../shared/apple";
export const Label = memo(function LabelInner() {
  return apple ? "⌘" : "Ctrl";
});
`,
  "packages/client/src/modules/b/space.ts": `
import * as shared from "../../shared/apple";
export function modifier() {
  return shared.IS_APPLE_OS ? "meta" : "ctrl";
}
`,
  // The client bridge: a type and a comment do not count, the expression does.
  "packages/client/src/platform/bridge.ts": `
declare global {
  interface Window {
    pywebview?: { api?: unknown };
  }
}
/** pywebview's bridge, when it is there. */
export function bridge() {
  return globalThis.window.pywebview?.api;
}
`,
  // A1.4: Node's os module in its three import forms.
  "tools/dev/node-os.mjs": `
import os from "node:os";
import { arch as cpu, tmpdir } from "node:os";
import * as nodeOs from "os";
export const a = os.platform();
export const b = cpu();
export const c = nodeOs.type();
export const d = tmpdir();
`,
  "native/src/lib.rs": `
// cfg(windows) in a comment does not count
#[cfg(windows)]
fn windows_only() {}
fn pick() {
    if cfg!(target_os = "macos") {}
}
`,
  "scripts/setup.sh": `
# uname in a comment does not count
case "$(uname -s)" in
  Darwin) ;;
esac
`,
  "scripts/setup.ps1": `
if ($IsWindows) { "win" }
`,
  // Qualified names: two methods of the same name in two classes are two symbols.
  "src/app/twins.py": `
from quiltor.infrastructure.platform import system


class A:
    def run(self):
        return system.os_name()


class B:
    def run(self):
        return system.os_name()
`,
  // Renderer choice, moved to webview-engine through kindOverrides.
  "src/app/pdf.py": `
from quiltor.infrastructure.platform import system


def renderer_name():
    return RENDERERS.get(system.os_name())
`,
  // Exempt directories are never read: this file would not even parse.
  "exempt/broken.py": "def (:\n",
  "exempt/broken.ts": "export const = ;\n",
};

let root;
let result;

test.before(async () => {
  root = mkdtempSync(join(tmpdir(), "quiltor-branches-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text.replace(/^\n/, ""));
  }
  result = await scanPlatformBranches(root, {
    scope,
    kindOverrides: [{ file: "src/app/pdf.py", symbol: "renderer_name", kind: "webview-engine" }],
  });
});
test.after(() => rmSync(root, { recursive: true, force: true }));

const of = (file) =>
  result.findings
    .filter((finding) => finding.file === file)
    .map(({ symbol, kind, pattern }) => `${symbol} ${kind} ${pattern}`)
    .sort();

test("every adapter call form is a finding, a capability call and prose are not", () => {
  assert.deepEqual(of("src/app/forms.py"), [
    "Installer.apple cpu-arch is_apple_silicon()",
    "Installer.argument os os_name()",
    "Installer.direct os os_name()",
    "Installer.lookup os os_name()",
    "Installer.variable os os_name()",
  ]);
});

test("raw interpreter queries count inside the adapter package", () => {
  assert.deepEqual(of(`${ADAPTERS}/fixture.py`), [
    "machine_arch cpu-arch platform.machine()",
    "os_name os sys.platform",
  ]);
});

test("ProcessRole comparisons and tables count, construction and passing do not", () => {
  assert.deepEqual(of("src/app/roles.py"), [
    "compare desktop-vs-browser ProcessRole comparison",
    "membership desktop-vs-browser ProcessRole comparison",
    "table desktop-vs-browser ProcessRole table",
  ]);
});

test("uses of a module constant count in the symbol that uses it", () => {
  assert.deepEqual(of("tools/dev/env.mjs"), [
    "WINDOWS os process.platform",
    "exe os ref:WINDOWS",
    "shell os ref:WINDOWS",
  ]);
});

test("a constant imported from a relative module counts, renamed, through a namespace or a barrel", () => {
  assert.deepEqual(of("packages/client/src/shared/apple.ts"), [
    "IS_APPLE_OS os navigator.platform",
  ]);
  assert.deepEqual(of("packages/client/src/modules/a/Label.tsx"), ["Label os ref:IS_APPLE_OS"]);
  assert.deepEqual(of("packages/client/src/modules/b/space.ts"), ["modifier os ref:IS_APPLE_OS"]);
  assert.deepEqual(of("packages/client/src/modules/c/Barrel.tsx"), ["Barrel os ref:IS_APPLE_OS"]);
});

test("the client bridge counts as an expression, not as a type or in a comment", () => {
  assert.deepEqual(of("packages/client/src/platform/bridge.ts"), [
    "bridge desktop-vs-browser pywebview",
  ]);
});

test("Node's os queries count in every import form, other os functions do not", () => {
  assert.deepEqual(of("tools/dev/node-os.mjs"), [
    "a os os.platform()",
    "b cpu-arch os.arch()",
    "c os os.type()",
  ]);
});

test("Rust cfg and shell OS checks count outside comments", () => {
  assert.deepEqual(of("native/src/lib.rs"), [
    "<module> os cfg(windows|unix)",
    "pick os cfg(target_os)",
  ]);
  assert.deepEqual(of("scripts/setup.sh"), ["<module> os uname"]);
  assert.deepEqual(of("scripts/setup.ps1"), ["<module> os $IsWindows|$IsMacOS|$IsLinux"]);
});

test("same-named methods in two classes are two qualified symbols", () => {
  assert.deepEqual(of("src/app/twins.py"), ["A.run os os_name()", "B.run os os_name()"]);
});

test("kindOverrides move a renderer choice to webview-engine", () => {
  assert.deepEqual(of("src/app/pdf.py"), ["renderer_name webview-engine os_name()"]);
});

test("exempt directories are never read", () => {
  assert.deepEqual(of("exempt/broken.py"), []);
  assert.deepEqual(of("exempt/broken.ts"), []);
});

test("a new use of a registered constant raises the count, a new file is unregistered", () => {
  const register = (entries) => ({
    baseline: Object.fromEntries(
      platformBranchKinds.map((kind) => [kind, entries.filter((e) => e.kind === kind).length]),
    ),
    entries,
  });
  const current = result.findings.filter((finding) => finding.file === "tools/dev/env.mjs");
  const entries = [
    { file: "tools/dev/env.mjs", symbol: "WINDOWS", kind: "os", pattern: "process.platform" },
    { file: "tools/dev/env.mjs", symbol: "exe", kind: "os", pattern: "ref:WINDOWS" },
    { file: "tools/dev/env.mjs", symbol: "shell", kind: "os", pattern: "ref:WINDOWS" },
  ].map((entry) => ({ ...entry, count: 1, reason: "Fixture reason sentence." }));
  const extraUse = [...current, { ...current.find((f) => f.symbol === "shell"), line: 99 }];
  const exceeded = reconcileRegister({
    findings: extraUse,
    register: register(entries),
    kinds: platformBranchKinds,
  });
  assert.deepEqual(
    exceeded.violations.map((item) => item.type),
    ["count-exceeded"],
  );
  const elsewhere = [...current, { ...current[0], file: "tools/dev/other.mjs", symbol: "x" }];
  const unregistered = reconcileRegister({
    findings: elsewhere,
    register: register(entries),
    kinds: platformBranchKinds,
  });
  assert.deepEqual(
    unregistered.violations.map((item) => item.type),
    ["unregistered"],
  );
});
