import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { listRegisterFiles, reconcileRegister, registerSkeleton } from "./register.mjs";

const kinds = ["os", "cpu-arch"];
const finding = (overrides = {}) => ({
  file: "src/a.py",
  symbol: "Host.start",
  kind: "os",
  pattern: "os_name()",
  line: 3,
  ...overrides,
});
const entry = (overrides = {}) => ({
  file: "src/a.py",
  symbol: "Host.start",
  kind: "os",
  pattern: "os_name()",
  count: 1,
  reason: "Windows needs a different launcher.",
  ...overrides,
});
const register = (entries, baseline = { os: entries.length, "cpu-arch": 0 }) => ({
  baseline,
  entries,
});
const types = (result) => result.violations.map((item) => item.type).sort();

test("a finding that matches its entry is clean", () => {
  const result = reconcileRegister({ findings: [finding()], register: register([entry()]), kinds });
  assert.deepEqual(result.violations, []);
});

test("an unregistered finding is a violation", () => {
  const result = reconcileRegister({
    findings: [finding(), finding({ symbol: "Host.stop" })],
    register: register([entry()]),
    kinds,
  });
  assert.deepEqual(types(result), ["unregistered"]);
  assert.match(result.violations[0].message, /Host\.stop/);
});

test("an entry without a finding is orphaned", () => {
  const result = reconcileRegister({ findings: [], register: register([entry()]), kinds });
  assert.deepEqual(types(result), ["orphaned"]);
});

test("a count above or below the registered one fails in both directions", () => {
  const two = [finding(), finding({ line: 9 })];
  assert.deepEqual(
    types(reconcileRegister({ findings: two, register: register([entry()]), kinds })),
    ["count-exceeded"],
  );
  assert.deepEqual(
    types(
      reconcileRegister({
        findings: [finding()],
        register: register([entry({ count: 2 })]),
        kinds,
      }),
    ),
    ["count-below"],
  );
});

test("the baseline per kind fails in both directions", () => {
  const above = reconcileRegister({
    findings: [finding()],
    register: register([entry()], { os: 0, "cpu-arch": 0 }),
    kinds,
  });
  assert.deepEqual(types(above), ["baseline-exceeded"]);
  const below = reconcileRegister({
    findings: [finding()],
    register: register([entry()], { os: 1, "cpu-arch": 2 }),
    kinds,
  });
  assert.deepEqual(types(below), ["baseline-below"]);
});

test("the pattern is part of the key, so two branches in one symbol are two entries", () => {
  const result = reconcileRegister({
    findings: [finding(), finding({ pattern: "machine_arch()" })],
    register: register([entry()]),
    kinds,
  });
  assert.deepEqual(types(result), ["unregistered"]);
});

test("same-named methods in two classes are two keys", () => {
  const result = reconcileRegister({
    findings: [finding({ symbol: "A.run" }), finding({ symbol: "B.run" })],
    register: register([entry({ symbol: "A.run" }), entry({ symbol: "B.run" })]),
    kinds,
  });
  assert.deepEqual(result.violations, []);
});

test("a duplicate entry is reported", () => {
  const result = reconcileRegister({
    findings: [finding()],
    register: register([entry(), entry()], { os: 1, "cpu-arch": 0 }),
    kinds,
  });
  assert.deepEqual(types(result), ["duplicate"]);
});

test("the skeleton keeps existing reasons and counts entries per kind", () => {
  const skeleton = registerSkeleton({
    findings: [finding(), finding({ line: 5 }), finding({ symbol: "x", kind: "cpu-arch" })],
    register: register([entry({ reason: "Kept reason, written by hand." })]),
    reasonFields: { reason: "no reason found, candidate for removal" },
  });
  assert.equal(skeleton.entries.length, 2);
  assert.equal(skeleton.entries.find((item) => item.symbol === "Host.start").count, 2);
  assert.equal(
    skeleton.entries.find((item) => item.symbol === "Host.start").reason,
    "Kept reason, written by hand.",
  );
  assert.deepEqual(skeleton.baseline, { "cpu-arch": 1, os: 1 });
});

function tree(files) {
  const root = mkdtempSync(join(tmpdir(), "quiltor-register-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const scope = {
  extensions: [".py"],
  exempt: [
    { path: "tests/", reason: "x" },
    { path: "**/*.test.*", reason: "x" },
  ],
};

test("a git tree lists tracked and untracked files but not ignored ones", (t) => {
  const root = tree({
    ".gitignore": "ignored/\n",
    "src/a.py": "import sys\n",
    "src/new.py": "import sys\n",
    "ignored/b.py": "import sys\nsys.platform\n",
    "tests/c.py": "x\n",
    "src/a.test.py": "x\n",
  });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["add", ".gitignore", "src/a.py", "tests/c.py"], { cwd: root });
  assert.deepEqual(listRegisterFiles(root, scope), ["src/a.py", "src/new.py"]);
});

test("a file deleted from disk but still in the index is skipped", (t) => {
  const root = tree({ "src/a.py": "x\n", "src/gone.py": "x\n" });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["add", "."], { cwd: root });
  rmSync(join(root, "src/gone.py"));
  assert.deepEqual(listRegisterFiles(root, scope), ["src/a.py"]);
});

test("a .git file, as in a linked worktree, counts as a git tree", (t) => {
  const main = tree({ "src/a.py": "x\n", ".gitignore": "ignored/\n" });
  t.after(() => rmSync(main, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: main });
  execFileSync("git", ["add", "."], { cwd: main });
  execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "x"],
    { cwd: main },
  );
  const linked = join(main, "..", `${main.split(/[\\/]/).at(-1)}-linked`);
  execFileSync("git", ["worktree", "add", "-q", linked], { cwd: main });
  t.after(() => rmSync(linked, { recursive: true, force: true }));
  mkdirSync(join(linked, "ignored"));
  writeFileSync(join(linked, "ignored/b.py"), "x\n");
  assert.deepEqual(listRegisterFiles(linked, scope), ["src/a.py"]);
});

test("without .git the filesystem is read, skipping .venv and exempt directories", (t) => {
  const root = tree({
    "src/a.py": "x\n",
    ".venv-desktop/lib/b.py": "x\n",
    "node_modules/c.py": "x\n",
    "tests/d.py": "x\n",
  });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.deepEqual(listRegisterFiles(root, scope), ["src/a.py"]);
});
