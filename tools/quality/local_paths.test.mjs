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
    ["https://claude.ai", "code", "abc"].join("/"),
  ];
  for (const form of forms) {
    const problems = check({ "docs/a.md": `first\nsee ${form}\n` });
    assert.equal(problems.length, 1, form);
    assert.match(problems[0], /^docs\/a\.md:2: /, form);
  }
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

test("an allowlisted file passes, and an entry that matches nothing is reported", () => {
  const allowlist = [{ file: "a.md", reason: "test" }];
  assert.deepEqual(check({ "a.md": unix("home", "someone") }, allowlist), []);
  assert.match(check({ "a.md": "clean" }, allowlist).join("\n"), /a\.md: allowlisted but/);
});

test("a tracked file that is gone from the working tree is skipped", () => {
  assert.deepEqual(checkLocalPaths(tmpdir(), ["quiltor-no-such-file"], []), []);
});
