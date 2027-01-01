import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

/*
 * capture-twice.mjs end to end in a scratch repository: a tracked baseline is left alone, an
 * untracked one is taken again by a generator, and the verdict depends on whether the
 * generator writes the same bytes twice.
 */

const TOOL = fileURLToPath(new URL("./capture-twice.mjs", import.meta.url));

// The scratch repository must not inherit the caller's repository: with GIT_DIR or
// GIT_WORK_TREE set (as tools/dev/gate.mjs does in the container), `git init` rewrote the
// real repository's config (D-582). Every git call of this test, and the tool, get an
// environment without GIT_* variables.
function withoutGit(env) {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !/^GIT_/i.test(k)));
}

function repository(t, baseEnv = process.env) {
  const root = mkdtempSync(join(tmpdir(), "capture-twice-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const clean = withoutGit(baseEnv);
  const git = (...args) => spawnSync("git", args, { cwd: root, encoding: "utf8", env: clean });
  git("init", "-q");
  mkdirSync(join(root, "snaps"));
  writeFileSync(join(root, "snaps", "old.png"), "old");
  git("add", "snaps/old.png");
  // Writes snaps/new.png: the same bytes every time, or new ones when UNSTABLE is set.
  const generator = join(root, "generate.mjs");
  writeFileSync(
    generator,
    "import { writeFileSync } from 'node:fs';\n" +
      "const unstable = process.env.UNSTABLE === '1';\n" +
      "if (process.env.SKIP !== '1')\n" +
      "  writeFileSync('snaps/new.png', unstable ? String(Math.random()) : 'stable');\n" +
      "process.exit(1);\n",
  );
  const run = (env = {}) =>
    spawnSync(process.execPath, [TOOL, "snaps", "--", process.execPath, generator], {
      cwd: root,
      encoding: "utf8",
      env: { ...clean, ...env },
    });
  return { root, generator, run };
}

test("the scratch repository leaves the caller's repository alone", (t) => {
  // A caller repository the test must not touch, named the way gate.mjs names one.
  const caller = mkdtempSync(join(tmpdir(), "capture-twice-caller-"));
  t.after(() => rmSync(caller, { recursive: true, force: true }));
  const { root, run } = repository(t, {
    ...process.env,
    GIT_DIR: join(caller, ".git"),
    GIT_WORK_TREE: caller,
    GIT_INDEX_FILE: join(caller, "index"),
  });
  assert.equal(run().status, 0);
  assert.deepEqual(readdirSync(caller), []);
  assert.ok(existsSync(join(root, ".git", "index")));
});

test("nothing new: nothing is taken again", (t) => {
  const { run } = repository(t);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no new baselines/);
});

test("a new baseline that comes out the same twice passes, though the generator exits 1", (t) => {
  const { root, run } = repository(t);
  writeFileSync(join(root, "snaps", "new.png"), "stable");
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /all 1 new baseline\(s\) came out the same twice/);
});

test("a new baseline that differs on the second take fails and keeps both", (t) => {
  const { root, run } = repository(t);
  writeFileSync(join(root, "snaps", "new.png"), "first");
  const result = run({ UNSTABLE: "1" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /snaps\/new\.png: differs from the first take/);
  // Both takes where the CI uploads its diagnostics, none left in the snapshot directory.
  const kept = join(root, "test-results", "capture-twice");
  assert.equal(readFileSync(join(kept, "new.first-take.png"), "utf8"), "first");
  assert.notEqual(readFileSync(join(kept, "new.second-take.png"), "utf8"), "first");
  assert.deepEqual(readdirSync(join(root, "snaps")).sort(), ["new.png", "old.png"]);
});

const { PNG } = createRequire(import.meta.url)("playwright-core/lib/utilsBundle");

for (const [step, status] of [
  [2, 0],
  [3, 1],
]) {
  test(`a colour value ${step} of 255 apart on the second take ends with ${status}`, (t) => {
    const { root, generator, run } = repository(t);
    const image = (value) => {
      const png = new PNG({ width: 2, height: 1 });
      png.data.fill(255);
      png.data[4] = value;
      return PNG.sync.write(png);
    };
    writeFileSync(join(root, "snaps", "new.png"), image(100));
    writeFileSync(join(root, "second.png"), image(100 + step));
    writeFileSync(
      generator,
      "import { copyFileSync } from 'node:fs';\ncopyFileSync('second.png', 'snaps/new.png');\n",
    );
    assert.equal(run().status, status);
  });
}

test("a new baseline the second take does not write fails", (t) => {
  const { root, run } = repository(t);
  writeFileSync(join(root, "snaps", "new.png"), "stable");
  const result = run({ SKIP: "1" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /not written by the second take/);
  assert.ok(existsSync(join(root, "snaps", "new.png")), "the first take is put back");
});

test("a tracked baseline is never taken again", (t) => {
  const { root, run } = repository(t);
  writeFileSync(join(root, "snaps", "old.png"), "changed");
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no new baselines/);
});
