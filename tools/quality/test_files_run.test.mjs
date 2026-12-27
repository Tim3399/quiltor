import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, matchesGlob, posix, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { LINKS } from "../dev/run-check.mjs";

// A test no command runs protects nothing and looks as if it did (T-561). Every test file in the
// repository has to lie where a runner looks for it: vitest, `node --test` in a link of
// `npm run check`, unittest's discovery or one of the Playwright configs.

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const TEST_FILE = /(?:\.(?:test|spec)\.[cm]?[jt]sx?|(?:^|\/)test_[^/]*\.py|_test\.py)$/;

/** The files and globs `node --test` gets in the scripts the links of `npm run check` reach. */
function nodeTestPatterns(scripts, links) {
  const patterns = [];
  const seen = new Set();
  const visit = (name) => {
    if (seen.has(name) || !scripts[name]) return;
    seen.add(name);
    for (const command of scripts[name].split("&&").map((part) => part.trim())) {
      const next = /^npm run (\S+)/.exec(command);
      if (next) visit(next[1]);
      if (command.startsWith("node --test ")) patterns.push(...command.split(/\s+/).slice(2));
    }
  };
  for (const link of links) visit(link);
  return patterns;
}

/** Where a Playwright config looks, and the patterns its projects narrow that to. */
function playwrightSuite(path, source) {
  const directory = /testDir: (?:resolve\(import\.meta\.dirname, )?"([^"]+)"/.exec(source)?.[1];
  // Guessing a folder would count every test in it as run.
  if (!directory) throw new Error(`${path}: its testDir cannot be read`);
  return {
    directory: posix.join(posix.dirname(path), directory),
    only: [...source.matchAll(/testMatch: \/(.+)\/,/g)].map((match) => new RegExp(match[1])),
  };
}

/** @returns {string[]} the test files no runner picks up */
function silentTests(files, { nodeTests, suites }) {
  return files
    .filter((file) => TEST_FILE.test(file))
    .filter((file) => {
      if (file.endsWith(".py")) return !/^tests\/python\/test_[^/]*\.py$/.test(file);
      if (/^packages\/client\/src\/.*\.test\.tsx?$/.test(file)) return false;
      if (nodeTests.some((pattern) => matchesGlob(file, pattern))) return false;
      return !suites.some(
        ({ directory, only }) =>
          file.startsWith(`${directory}/`) && (!only.length || only.some((one) => one.test(file))),
      );
    });
}

test("every test file of the repository is run by a command", () => {
  const files = execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" })
    .trim()
    .split("\n");
  const read = (path) => readFileSync(resolve(ROOT, path), "utf8");
  // vitest and unittest: their patterns stand in silentTests, so they are held to the originals.
  assert.match(
    read("vitest.config.ts"),
    /include: \["packages\/client\/src\/\*\*\/\*\.test\.\{ts,tsx\}"\]/,
  );
  assert.match(
    read(".github/workflows/test.yml"),
    /run: python -m unittest discover -s tests\/python -t tests\/python -v\n/,
  );
  const suites = files
    .filter((file) => /(?:^|\/)playwright[^/]*\.config\.ts$/.test(file))
    .map((file) => playwrightSuite(file, read(file)));
  const nodeTests = nodeTestPatterns(JSON.parse(read("package.json")).scripts, LINKS);
  assert.deepEqual(silentTests(files, { nodeTests, suites }), []);
});

test("a test file outside every runner's reach is named", () => {
  const scripts = {
    "check:a": "node --test tools/a/*.test.mjs && node tools/a/check.mjs",
    all: "npm run check:a && npm run check:b",
    "check:b": "node --test tools/b.test.mjs",
    "by-hand": "node --test tools/hand.test.mjs",
  };
  const nodeTests = nodeTestPatterns(scripts, ["all"]);
  assert.deepEqual(nodeTests, ["tools/a/*.test.mjs", "tools/b.test.mjs"]);
  const suites = [
    playwrightSuite("playwright.config.ts", 'testDir: "./tests/e2e",'),
    playwrightSuite("tools/probe/playwright.config.ts", 'testDir: ".",'),
    playwrightSuite(
      "playwright.audit.config.ts",
      'testDir: "./tests/audit",\n testMatch: /rules\\.spec\\.ts$/,',
    ),
    playwrightSuite(
      "tools/release/playwright.stage.config.ts",
      'testDir: resolve(import.meta.dirname, "../../tests/stage"),',
    ),
  ];
  const run = [
    "tools/a/one.test.mjs",
    "tools/b.test.mjs",
    "tests/e2e/one.spec.ts",
    "tools/probe/probe.spec.ts",
    "tests/audit/rules.spec.ts",
    "tests/stage/one.spec.ts",
    "tests/python/test_one.py",
    "packages/client/src/one.test.tsx",
    "tools/a/check.mjs",
  ];
  const silent = [
    "tools/a/deeper/one.test.mjs",
    "tools/hand.test.mjs",
    "tests/other/one.spec.ts",
    "tests/audit/new.spec.ts",
    "tools/release/one.spec.ts",
    "tests/python/deeper/test_one.py",
    "tools/test_one.py",
    "packages/client/src/one.spec.tsx",
  ];
  assert.deepEqual(silentTests([...run, ...silent], { nodeTests, suites }), silent);
});

test("a Playwright config whose folder cannot be read is an error, not a guess", () => {
  for (const source of ["testDir: specs,", "testDir: resolve(root, specs),", "retries: 1,"])
    assert.throws(
      () => playwrightSuite("tools/x/playwright.config.ts", source),
      /tools\/x\/playwright\.config\.ts: its testDir cannot be read/,
    );
});
