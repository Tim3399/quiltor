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

test("placeholders and other paths pass", () => {
  assert.deepEqual(
    check({
      "a.md": [
        unix("Users", "<name>", "x"),
        unix("home", "*", ".cache"),
        unix("home", "web_user"),
        unix("api", "users", "someone"),
        "https://claude.com/claude-code",
      ].join("\n"),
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

/** A binary file: a NUL byte and other non-text bytes around `text`. */
const binary = (text) =>
  Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0xff]),
    Buffer.from(text),
    Buffer.from([0, 0xfe]),
  ]);

/** A binary file whose path follows the letters of another string, as strings are packed. */
const packed = (before, text) => Buffer.concat([Buffer.from([0]), Buffer.from(before + text)]);

test("a user path packed right after another string in a binary file is reported", () => {
  // A SQLite row writes its columns one after the other: the path follows the world's name.
  const row = Buffer.concat([
    Buffer.from("SQLite format 3\0"),
    packed("Gezeitenatlas", unix("Users", "someone", "Library", "Quiltor", "a.sqlite3")),
  ]);
  assert.deepEqual(check({ "world.sqlite3": row }), ["world.sqlite3: macOS user path (binary)"]);
  // A compiled Rust program packs its source locations, and the cargo home follows them.
  const program = packed("src/lib.rs", unix("Users", "someone", ".cargo", "registry", "src"));
  assert.deepEqual(check({ program }), ["program: macOS user path (binary)"]);
});

test("a user path in a binary file is reported", () => {
  assert.deepEqual(check({ "icon.png": binary(unix("Users", "someone", "x")) }), [
    "icon.png: macOS user path (binary)",
  ]);
  assert.deepEqual(check({ "icon.png": binary("no path") }), []);
});

test("a Windows home behind the Docker Desktop mount of WSL 2 is reported", () => {
  assertReported(unix("run", "desktop", "mnt", "host", "c", "Users", "someone", "git"));
});

test("a Windows home behind the Docker Desktop host mount is reported", () => {
  assertReported(unix("host_mnt", "c", "Users", "someone", "git"));
});

test("a Windows home behind the Cygwin drive mount is reported", () => {
  assertReported(unix("cygdrive", "c", "Users", "someone", "git"));
});

test("a macOS home on another volume is reported", () => {
  assertReported(unix("Volumes", "Data", "Users", "someone", "git"));
  assertReported(unix("System", "Volumes", "Data", "Users", "someone", "x"));
});

test("a home below /export is reported", () => {
  assertReported(unix("export", "home", "someone", "x"));
});

/*
 * Parity with the grep of the T-573 brief: whatever that grep finds, the check reports. The
 * corpus holds every spelling the reviews of T-573 named, in a text and in a binary file.
 * `git grep -E` reads its pattern as a POSIX ERE; for this pattern a JavaScript RegExp matches
 * the same lines.
 */
const BRIEF_GREP = new RegExp(
  ["C:[/\\\\]Users[/\\\\]", "/Users/[a-z]+/", "/home/[a-z]+/", "claude\\.ai/"].join("|"),
);

const REPORTED = [
  ["C:", "Users", "someone", "x"].join("/"),
  ["c:", "users", "someone"].join("\\"),
  ["C:", "Users", "someone", "x"].join("\\"),
  ["C:", "Users", "someone", "x"].join("\\\\"),
  ["C:", "Users", "someone", "x"].join("\\\\\\\\"),
  windows("", "", "host", "c$", "Users", "someone"),
  windows("", "", "wsl$", "Ubuntu", "home", "someone", "x"),
  windows("", "", "wsl.localhost", "Ubuntu", "home", "someone"),
  ["", "", "wsl.localhost", "Ubuntu", "home", "someone"].join("\\\\"),
  unix("Users", "someone", "x"),
  unix("Users", "Some.One2", "x"),
  unix("c", "Users", "someone", "x"),
  unix("mnt", "c", "Users", "someone", "x"),
  unix("run", "desktop", "mnt", "host", "c", "Users", "someone", "git"),
  unix("host_mnt", "c", "Users", "someone", "git"),
  unix("cygdrive", "c", "Users", "someone", "git"),
  unix("Volumes", "Data", "Users", "someone", "git"),
  unix("System", "Volumes", "Data", "Users", "someone", "x"),
  unix("home", "someone", "x"),
  unix("home", "Some.One2", "x"),
  unix("var", "home", "someone", "x"),
  unix("export", "home", "someone", "x"),
  ...["n", "r", "t"].flatMap((letter) => [
    `"line\\${letter}${unix("home", "someone", "x")}"`,
    `"a\\${letter}${unix("Users", "someone", "x")}"`,
  ]),
  ...["PATH=", '"', "(", "file://", "-v /srv:"].map(
    (before) => `${before}${unix("home", "someone", "x")}`,
  ),
  ["https://claude.ai", "code", "abc"].join("/"),
];

// Ordinary folders named home or Users in a text file (F-573s2-1). The brief's grep does not hit them either:
// its names are lowercase and end in a slash.
const PASSED = [
  `./pages${unix("home", "Hero")}`,
  `/api${unix("home", "feed")}`,
  `src/components${unix("Users", "Table.tsx")}`,
  "see claude.ai in prose",
];

test("the check reports every line of the corpus that the brief's grep finds", () => {
  for (const line of [...REPORTED, ...PASSED]) {
    // In a binary file after arbitrary bytes, after a string and after a source location.
    const contents = [binary(line), packed("Gezeitenatlas", line), packed("src/lib.rs", line)];
    for (const content of [`x\n${line}\n`, ...contents]) {
      const reported = check({ "a.bin": content }).length > 0;
      if (BRIEF_GREP.test(line)) assert.ok(reported, `the grep finds it, the check not: ${line}`);
    }
  }
});

test("the corpus: every spelling is reported, the ordinary folders pass", () => {
  for (const line of REPORTED) {
    assert.equal(check({ "a.md": `${line}\n` }).length, 1, line);
    assert.equal(check({ "a.bin": binary(line) }).length, 1, line);
    assert.equal(check({ "a.bin": packed("Gezeitenatlas", line) }).length, 1, line);
  }
  for (const line of PASSED) {
    assert.equal(BRIEF_GREP.test(line), false, `the brief's grep hits ${line}`);
    // Only in text: a binary file has no path start, so there a home folder is reported.
    assert.deepEqual(check({ "a.ts": `${line}\n` }), [], line);
  }
});
