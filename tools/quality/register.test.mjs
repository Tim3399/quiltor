import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { isExempt, listRegisterFiles, reconcileRegister, staleExemptions } from "./register.mjs";

// No git call of this file may reach the caller's repository (D-582): a caller with GIT_DIR or
// GIT_INDEX_FILE set would have its config and index rewritten.
const withoutGit = (env) =>
  Object.fromEntries(Object.entries(env).filter(([name]) => !/^GIT_/i.test(name)));
const git = (cwd, args, base = process.env) =>
  execFileSync("git", args, { cwd, env: withoutGit(base) });
// listRegisterFiles reads with this process's environment.
for (const name of Object.keys(process.env)) if (/^GIT_/i.test(name)) delete process.env[name];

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

test("an entry without a positive count is refused", () => {
  for (const count of [undefined, 0, 1.5, "1"]) {
    const result = reconcileRegister({
      findings: [finding()],
      register: register([entry({ count })]),
      kinds,
    });
    assert.ok(types(result).includes("invalid-count"), String(count));
  }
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
  git(root, ["init", "-q"]);
  git(root, ["add", ".gitignore", "src/a.py", "tests/c.py"]);
  assert.deepEqual(listRegisterFiles(root, scope), ["src/a.py", "src/new.py"]);
});

test("a file deleted from disk but still in the index is skipped", (t) => {
  const root = tree({ "src/a.py": "x\n", "src/gone.py": "x\n" });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, ["init", "-q"]);
  git(root, ["add", "."]);
  rmSync(join(root, "src/gone.py"));
  assert.deepEqual(listRegisterFiles(root, scope), ["src/a.py"]);
});

test("a .git file, as in a linked worktree, counts as a git tree", (t) => {
  const main = tree({ "src/a.py": "x\n", ".gitignore": "ignored/\n" });
  t.after(() => rmSync(main, { recursive: true, force: true }));
  git(main, ["init", "-q"]);
  git(main, ["add", "."]);
  git(main, ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "x"]);
  const linked = join(main, "..", `${main.split(/[\\/]/).at(-1)}-linked`);
  git(main, ["worktree", "add", "-q", linked]);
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

test("the git calls of this file do not reach a repository named by the caller", (t) => {
  const caller = tree({});
  const scratch = tree({});
  t.after(() => rmSync(caller, { recursive: true, force: true }));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  git(scratch, ["init", "-q"], { ...process.env, GIT_DIR: join(caller, ".git") });
  assert.deepEqual(readdirSync(caller), []);
  assert.deepEqual(readdirSync(scratch), [".git"]);
});

test("a ? in an exempt glob is a plain character", () => {
  const exempt = [{ path: "**/python?.mjs", reason: "x" }];
  assert.equal(isExempt("tools/python.mjs", exempt), false);
  assert.equal(isExempt("tools/python?.mjs", exempt), true);
});

test("an exempt path that matches no file is reported in a git tree, not without one", (t) => {
  const root = tree({ "tests/c.py": "x\n" });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const exempt = [
    { path: "tests/", reason: "x" },
    { path: "gone/", reason: "x" },
    { path: "**/*.spec.*", reason: "x" },
  ];
  assert.deepEqual(staleExemptions(root, exempt), []);
  git(root, ["init", "-q"]);
  assert.deepEqual(
    staleExemptions(root, exempt).map((item) => item.message.split(" ")[1]),
    ["gone/", "**/*.spec.*"],
  );
});

test("without .git the build folders are skipped at the root only", (t) => {
  const root = tree({
    "target/a.py": "x\n",
    "dist/a.py": "x\n",
    "runtime/a.py": "x\n",
    "src/pkg/target/b.py": "x\n",
    "src/pkg/dist/b.py": "x\n",
    "src/pkg/runtime/b.py": "x\n",
    "src/pkg/node_modules/c.py": "x\n",
  });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.deepEqual(listRegisterFiles(root, scope), [
    "src/pkg/dist/b.py",
    "src/pkg/runtime/b.py",
    "src/pkg/target/b.py",
  ]);
});

// Only a file system that keeps the bytes can hold such a name: Windows names are UTF-16 and
// cannot express the byte 0xff, and macOS refuses it. Linux keeps it, so there it must run.
function writeRawName(root) {
  const name = Buffer.from([0x62, 0x61, 0x64, 0xff, 0x2e, 0x70, 0x79]);
  try {
    writeFileSync(Buffer.concat([Buffer.from(`${root}/src/`), name]), "x\n");
  } catch {
    return false;
  }
  return readdirSync(join(root, "src"), { encoding: "buffer" }).some((item) => item.equals(name));
}

test("a file name that is not UTF-8 is an error", (t) => {
  for (const withRepository of [false, true]) {
    const root = tree({ "src/a.py": "x\n" });
    t.after(() => rmSync(root, { recursive: true, force: true }));
    if (!writeRawName(root)) {
      assert.notEqual(process.platform, "linux");
      t.skip("this file system cannot hold a file name that is not valid UTF-8");
      return;
    }
    if (withRepository) git(root, ["init", "-q"]);
    assert.throws(() => listRegisterFiles(root, scope), /not valid UTF-8/);
  }
});

test("a file link is not read, with or without .git", (t) => {
  const outside = tree({ "secret.py": "x\n" });
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  for (const withRepository of [false, true]) {
    const root = tree({ "src/a.py": "x\n" });
    t.after(() => rmSync(root, { recursive: true, force: true }));
    try {
      symlinkSync(join(outside, "secret.py"), join(root, "src/link.py"), "file");
    } catch (error) {
      // Windows lets only an elevated or developer-mode user create a file link.
      assert.equal(error.code, "EPERM");
      t.skip("this user cannot create a file link");
      return;
    }
    if (withRepository) git(root, ["init", "-q"]);
    assert.deepEqual(listRegisterFiles(root, scope), ["src/a.py"]);
  }
});

test("a baseline that is not a number, and an unknown kind, are violations", () => {
  for (const os of [undefined, "many", {}, -1, 1.5]) {
    const result = reconcileRegister({
      findings: [finding()],
      register: register([entry()], { os, "cpu-arch": 0 }),
      kinds,
    });
    assert.ok(types(result).includes("invalid-baseline"), JSON.stringify(os));
  }
  const unknown = reconcileRegister({
    findings: [finding({ kind: "gpu" })],
    register: register([entry({ kind: "gpu" })], { os: 0, "cpu-arch": 0 }),
    kinds,
  });
  assert.deepEqual(types(unknown), ["invalid-kind"]);
});
