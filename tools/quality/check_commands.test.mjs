// T-281-F2: the two check commands run as processes on a fixture tree: exit status and message
// for a clean tree and for each violation, and the options they refuse.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const env = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)),
);
const REASON = "Fixture reason sentence.";

function tree(t, files) {
  const root = mkdtempSync(join(tmpdir(), "quiltor-command-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) write(root, path, text);
  return root;
}

function write(root, path, text) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), typeof text === "string" ? text : JSON.stringify(text));
}

function run(root, script, ...args) {
  const result = spawnSync(process.execPath, [join(here, script), ...args], {
    cwd: root,
    env,
    encoding: "utf8",
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

const platformEntry = {
  file: "tools/a.mjs",
  symbol: "f",
  kind: "os",
  pattern: "process.platform",
  count: 1,
  reason: REASON,
};
const platformRegister = (change = {}) => ({
  version: 1,
  scope: { extensions: [".mjs"], exempt: [] },
  baseline: { os: 1, "cpu-arch": 0, "webview-engine": 0, "desktop-vs-browser": 0 },
  kindOverrides: [],
  entries: [platformEntry],
  ...change,
});
const REGISTER = "contracts/platform-branches.json";
const platformTree = (t, register = platformRegister()) =>
  tree(t, {
    "tools/a.mjs": "export function f() {\n  return process.platform;\n}\n",
    [REGISTER]: register,
  });
const platform = (root, ...args) => run(root, "check_platform_branches.mjs", ...args);

test("check:platform passes a tree that matches its register", (t) => {
  const result = platform(platformTree(t));
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /register holds: 1 os/);
});

test("check:platform fails on an unregistered branch", (t) => {
  const root = platformTree(t);
  write(root, "tools/b.mjs", "export const g = () => process.arch;\n");
  const result = platform(root);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /unregistered: tools\/b\.mjs :: g \[cpu-arch\] process\.arch/);
});

test("check:platform fails on an orphaned entry", (t) => {
  const root = platformTree(t);
  write(root, "tools/a.mjs", "export function f() {}\n");
  const result = platform(root);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /orphaned: tools\/a\.mjs/);
});

test("check:platform fails on a baseline that is off by one, either way", (t) => {
  for (const [os, type] of [
    [0, /baseline-exceeded/],
    [2, /baseline-below/],
  ]) {
    const register = platformRegister();
    register.baseline.os = os;
    const result = platform(platformTree(t, register));
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, type);
  }
});

const lines = (output) => output.trim().split("\n");

test("check:platform says what to do when the baseline is exceeded", (t) => {
  const register = platformRegister();
  register.baseline.os = 0;
  const result = platform(platformTree(t, register));
  assert.deepEqual(lines(result.output), [
    "Platform-branch register violations (1):",
    "- baseline-exceeded: 1 os entries, baseline 0; raise the baseline or use an adapter capability",
    'An unregistered branch needs an entry with a reason in contracts/platform-branches.json; every other case is in docs/quality/platform-branches.md, "Changing it".',
  ]);
});

test("check:platform fails on a stale override and on an extension nothing scans", (t) => {
  const kindOverrides = [{ file: "tools/a.mjs", symbol: "gone", kind: "webview-engine" }];
  const stale = platform(platformTree(t, platformRegister({ kindOverrides })));
  assert.equal(stale.status, 1, stale.output);
  assert.match(stale.output, /stale-override: tools\/a\.mjs :: gone/);
  const scope = { extensions: [".mjs", ".zz"], exempt: [] };
  const unknown = platform(platformTree(t, platformRegister({ scope })));
  assert.equal(unknown.status, 1, unknown.output);
  assert.match(unknown.output, /lists \.zz, which no scanner reads/);
});

test("check:platform fails on an exempt path that matches nothing in a git tree", (t) => {
  const scope = { extensions: [".mjs"], exempt: [{ path: "gone/", reason: REASON }] };
  const root = platformTree(t, platformRegister({ scope }));
  const init = spawnSync("git", ["init", "-q"], { cwd: root, env });
  assert.equal(init.status, 0);
  const result = platform(root);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /stale-exempt: gone\//);
});

test("check:platform refuses to write the register and unknown options", (t) => {
  const root = platformTree(t);
  write(root, "tools/b.mjs", "export const g = () => process.arch;\n");
  const before = readFileSync(join(root, REGISTER), "utf8");
  for (const args of [["--write-skeleton"], ["--write-skeleton", "--force"], ["--timing"]]) {
    const result = platform(root, ...args);
    assert.equal(result.status, 2, result.output);
    assert.match(result.output, /^Usage:/);
  }
  assert.equal(readFileSync(join(root, REGISTER), "utf8"), before);
});

const EXCEPTIONS = "contracts/design-exceptions.json";
const exception = {
  file: "packages/client/src/modules/a.css",
  symbol: ".a",
  kind: "fixed-overlay",
  pattern: "position: fixed",
  count: 1,
  reason: REASON,
  decision: "custom-by-design",
};

function designTree(t) {
  const root = tree(t, {
    "packages/client/src/app/App.tsx": "export const App = () => null;\n",
    "packages/client/src/shared/a.ts": "export const a = 1;\n",
    "packages/client/src/modules/a.css": ".a {\n  position: fixed;\n}\n",
    [EXCEPTIONS]: {
      version: 1,
      baseline: {
        role: 0,
        "anchor-button": 0,
        "inline-style": 0,
        portal: 0,
        "fixed-overlay": 1,
      },
      entries: [exception],
    },
    "tools/quality/.keep": "",
  });
  const written = run(root, "check_design_system_debt.mjs", "--write-baseline");
  assert.equal(written.status, 0, written.output);
  return root;
}
const design = (root, ...args) => run(root, "check_design_system_debt.mjs", ...args);

test("check:design-system passes a clean tree and fails on each deviation", (t) => {
  const root = designTree(t);
  const clean = design(root);
  assert.equal(clean.status, 0, clean.output);
  write(root, "packages/client/src/app/App.tsx", 'export const App = () => <div role="menu" />;\n');
  const added = design(root);
  assert.equal(added.status, 1, added.output);
  assert.match(added.output, /unregistered: .*App\.tsx :: App \[role\]/);
  write(root, "packages/client/src/app/App.tsx", "export const App = () => null;\n");
  write(root, "packages/client/src/modules/a.css", ".a {\n  position: absolute;\n}\n");
  const orphaned = design(root);
  assert.equal(orphaned.status, 1, orphaned.output);
  assert.match(orphaned.output, /orphaned: packages\/client\/src\/modules\/a\.css/);
});

test("check:design-system says what to do when the baseline is exceeded", (t) => {
  const root = designTree(t);
  const register = JSON.parse(readFileSync(join(root, EXCEPTIONS), "utf8"));
  register.baseline["fixed-overlay"] = 0;
  write(root, EXCEPTIONS, register);
  const result = design(root);
  assert.equal(result.status, 1, result.output);
  const said = lines(result.output);
  const at = said.indexOf("Design-exception register violations (1):");
  assert.deepEqual(said.slice(at, at + 3), [
    "Design-exception register violations (1):",
    "- baseline-exceeded: 1 fixed-overlay entries, baseline 0; raise the baseline or use an adapter capability",
    'An unregistered dialog, menu, overlay, portal or styled surface needs an entry with a reason and a decision in contracts/design-exceptions.json; every other case is in docs/quality/platform-branches.md, "Changing it".',
  ]);
});

test("check:design-system refuses to write the register and mixed options", (t) => {
  const root = designTree(t);
  const before = readFileSync(join(root, EXCEPTIONS), "utf8");
  for (const args of [
    ["--write-exceptions-skeleton"],
    ["--write-exceptions-skeleton", "--force"],
    ["--write-baseline", "--timings"],
    ["--force"],
  ]) {
    const result = design(root, ...args);
    assert.equal(result.status, 2, result.output);
    assert.match(result.output, /^Usage:/);
  }
  assert.equal(readFileSync(join(root, EXCEPTIONS), "utf8"), before);
});

test("the npm scripts run both commands", () => {
  const { scripts } = JSON.parse(readFileSync(join(here, "../../package.json"), "utf8"));
  assert.match(scripts["check:platform"], /&& node tools\/quality\/check_platform_branches\.mjs/);
  assert.match(
    scripts["check:design-system"],
    /&& node tools\/quality\/check_design_system_debt\.mjs/,
  );
});
