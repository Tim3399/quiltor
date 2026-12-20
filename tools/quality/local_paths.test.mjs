import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { checkLocalPaths } from "./local_paths.mjs";

const scratch = [];
after(() => {
  for (const directory of scratch) rmSync(directory, { recursive: true, force: true });
});

function check(files, allowlist = []) {
  const root = mkdtempSync(join(tmpdir(), "quiltor-local-paths-"));
  scratch.push(root);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return checkLocalPaths(root, Object.keys(files), allowlist);
}

// Joined at run time, so this file does not match the check it tests.
const unix = (...parts) => ["", ...parts].join("/");

test("every form of a user path and a claude.ai link is reported with its line", () => {
  const forms = [
    ["C:", "Users", "someone", "x"].join("/"),
    ["c:", "users", "someone"].join("\\"),
    ["C:", "Users", "someone"].join("\\\\"),
    unix("Users", "someone", "x"),
    unix("Users", "Some.One2"),
    unix("c", "Users", "someone"),
    unix("home", "someone", "x"),
    unix("home", "Some.One2"),
    unix("mnt", "c", "Users", "someone"),
    ["https://claude.ai", "code", "abc"].join("/"),
  ];
  for (const form of forms) {
    const problems = check({ "docs/a.md": `first\nsee ${form}\n` });
    assert.equal(problems.length, 1, form);
    assert.match(problems[0], /^docs\/a\.md:2: /, form);
  }
});

// One or two real backslashes per separator of the path, depending on how often it was escaped.
const windows = (...parts) => parts.join("\\");

function assertReported(form) {
  assert.equal(check({ "a.md": `see ${form}\n` }).length, 1, form);
}

test("a WSL home behind wsl$ is reported", () => {
  assertReported(windows("", "", "wsl$", "Ubuntu", "home", "someone", "x"));
});

test("a WSL home behind wsl.localhost is reported, escaped too", () => {
  assertReported(windows("", "", "wsl.localhost", "Ubuntu", "home", "someone"));
  assertReported(["", "", "wsl.localhost", "Ubuntu", "home", "someone"].join("\\\\"));
});

test("a user path on an administrative share is reported", () => {
  assertReported(windows("", "", "host", "c$", "Users", "someone"));
});

test("a Windows path escaped twice is reported", () => {
  assertReported(["C:", "Users", "someone"].join("\\\\\\\\"));
});

test("home and Users folders inside another path pass", () => {
  assert.deepEqual(
    check({
      "a.ts": [
        `./pages${unix("home", "Hero")}`,
        `/api${unix("home", "feed")}`,
        `https://example.com${unix("home", "page")}`,
        `src/components${unix("Users", "Table.tsx")}`,
        `/api${unix("Users", "x")}`,
      ].join("\n"),
    }),
    [],
  );
});

test("a user path at a path start is reported whatever precedes it", () => {
  for (const before of ["", "PATH=", '"', "(", "file://", "-v /srv:"]) {
    assertReported(`${before}${unix("home", "someone")}`);
    assertReported(`${before}${unix("Users", "someone")}`);
  }
});

test("a home below /var is reported, a var/home folder further down passes", () => {
  assertReported(unix("var", "home", "someone", "x"));
  assert.deepEqual(check({ "a.ts": `./pages${unix("var", "home", "Hero")}` }), []);
});

test("a path after an escaped newline, return or tab is reported, after the bare letter not", () => {
  for (const letter of ["n", "r", "t"]) {
    assertReported(`"line\\${letter}${unix("home", "someone", "x")}"`);
    assertReported(`"a\\${letter}${unix("Users", "someone")}"`);
    assert.deepEqual(check({ "a.ts": `ma${letter}${unix("home", "Hero")}` }), [], letter);
  }
});

test("claude.ai without a path is prose and passes", () => {
  assert.deepEqual(check({ "a.md": "see claude.ai in prose" }), []);
});

test("placeholders, other paths and binary files pass", () => {
  assert.deepEqual(
    check({
      "a.md": [
        unix("Users", "<name>", "x"),
        unix("home", "*", ".cache"),
        unix("home", "web_user"),
        unix("api", "users", "someone"),
        "https://claude.com/claude-code",
      ].join("\n"),
      "b.bin": `\0${unix("Users", "someone")}`,
    }),
    [],
  );
});

test("an allowlisted line passes, and an entry that matches nothing is reported", () => {
  const line = `see ${unix("home", "someone")}`;
  const allowlist = [{ file: "a.md", line, reason: "test" }];
  assert.deepEqual(check({ "a.md": `${line}\n` }, allowlist), []);
  assert.match(check({ "a.md": "clean" }, allowlist).join("\n"), /a\.md: allowlisted line not/);
});

test("another user path in an allowlisted file is still reported", () => {
  const line = `see ${unix("home", "someone")}`;
  const problems = check({ "a.md": `${line}\n${unix("Users", "other")}\n` }, [
    { file: "a.md", line, reason: "test" },
  ]);
  assert.deepEqual(problems, ["a.md:2: macOS user path"]);
});

test("a tracked file that is gone from the working tree is skipped", () => {
  assert.deepEqual(checkLocalPaths(tmpdir(), ["quiltor-no-such-file"], []), []);
});

test("a listed directory, as a submodule is, is skipped", () => {
  assert.deepEqual(checkLocalPaths(tmpdir(), ["."], []), []);
});
