import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildArgs,
  dockerMissingMessage,
  execArgs,
  lockHash,
  logLine,
  nodeModulesDir,
  parseArgs,
  readLimits,
  runArgs,
  toContainerPath,
} from "./gate.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const script = fileURLToPath(new URL("./gate.mjs", import.meta.url));

test("gate parses the command after -- and an optional log", () => {
  assert.deepEqual(parseArgs(["--", "npx", "vitest", "run", "a.test.ts"]), {
    log: null,
    printBuild: false,
    command: ["npx", "vitest", "run", "a.test.ts"],
  });
  const withLog = parseArgs(["--log", "C:/logs", "check", "--", "npm", "run", "check"]);
  assert.deepEqual(withLog.log, { dir: "C:/logs", name: "check" });
  assert.deepEqual(withLog.command, ["npm", "run", "check"]);
  // options after -- belong to the command
  assert.deepEqual(parseArgs(["--", "x", "--log", "y"]).command, ["x", "--log", "y"]);
  assert.equal(parseArgs(["--print-build"]).printBuild, true);
});

test("gate rejects a missing command, a short --log and unknown options", () => {
  assert.throws(() => parseArgs([]), /usage/);
  assert.throws(() => parseArgs(["--"]), /usage/);
  assert.throws(() => parseArgs(["--log", "dir", "--", "x"]), /--log needs/);
  assert.throws(() => parseArgs(["--fast", "--", "x"]), /unknown option --fast/);
});

test("gate names the node_modules directory after the lock hash", () => {
  const a = lockHash('{"lockfileVersion":3}');
  assert.match(a, /^[0-9a-f]{16}$/);
  assert.equal(lockHash('{"lockfileVersion":3}'), a);
  assert.notEqual(lockHash('{"lockfileVersion":3} '), a);
  assert.equal(nodeModulesDir(a), `/nm/${a}`);
});

test("gate maps Windows and POSIX paths under the checkout into /repo", () => {
  const rootWin = "C:\\Users\\timra\\git\\quiltor\\quiltor";
  assert.equal(toContainerPath(rootWin, rootWin), "/repo");
  assert.equal(
    toContainerPath(rootWin, "c:/Users/timra/git/quiltor/quiltor/.claude/worktrees/dev-5"),
    "/repo/.claude/worktrees/dev-5",
  );
  assert.equal(toContainerPath("C:/x/repo/", "C:\\X\\Repo\\tests\\python"), "/repo/tests/python");
  assert.equal(toContainerPath("/home/u/q", "/home/u/q/tools"), "/repo/tools");
  assert.throws(
    () => toContainerPath(rootWin, "C:/Users/timra/git/quiltor/quiltor-kb"),
    /not inside the mounted checkout/,
  );
  assert.throws(() => toContainerPath("/home/u/q", "/home/u/Q/tools"), /not inside/);
});

test("gate reads the limits file and refuses nonsense", () => {
  assert.deepEqual(
    readLimits(readFileSync(new URL("./gates.limits.json", import.meta.url), "utf8")),
    {
      cpus: 4,
      memory: "8g",
    },
  );
  assert.throws(() => readLimits('{"cpus":0,"memory":"8g"}'), /cpus/);
  assert.throws(() => readLimits('{"cpus":2,"memory":"lots"}'), /memory/);
});

test("gate starts one capped container and execs in the caller's path", () => {
  const run = runArgs({ hostRoot: "C:\\r", limits: { cpus: 4, memory: "8g" } });
  assert.ok(
    run.includes("--cpus=4") && run.includes("--memory=8g") && run.includes("--memory-swap=8g"),
  );
  assert.ok(run.includes("c:/r:/repo"));
  assert.ok(run.includes("quiltor-gates-nm:/nm"));
  const exec = execArgs({
    containerCwd: "/repo/.claude/worktrees/dev-5",
    hash: "abc",
    command: ["npm", "run", "check"],
  });
  assert.deepEqual(exec.slice(0, 3), ["exec", "-w", "/repo/.claude/worktrees/dev-5"]);
  assert.ok(exec.includes("/nm/abc"));
  assert.deepEqual(exec.slice(-3), ["npm", "run", "check"]);
});

test("gate reads every build version from its source file", () => {
  const args = buildArgs({
    toolchains: JSON.parse(readFileSync(`${root}/distribution/toolchains.json`, "utf8")),
    rustToolchain: readFileSync(`${root}/rust-toolchain.toml`, "utf8"),
    packageJson: JSON.parse(readFileSync(`${root}/package.json`, "utf8")),
  });
  const line = args.join(" ");
  for (const k of [
    "NODE_VERSION",
    "PYTHON_VERSION=3.12.14",
    "RUST_VERSION",
    "PLAYWRIGHT_VERSION",
    "RUFF_VERSION",
    "HATCHLING_VERSION",
  ]) {
    assert.match(line, new RegExp(`--build-arg ${k}`));
  }
  assert.throws(
    () => buildArgs({ toolchains: {}, rustToolchain: "", packageJson: {} }),
    /could not be read/,
  );
});

test("gate writes log lines in the gates.sh format", () => {
  assert.equal(
    logLine("start", { sha: "abc", dirty: 0, time: "2026-12-07 10:00:00", cmd: "npm run check" }),
    "SHA abc dirty=0 start 2026-12-07 10:00:00 cmd: npm run check",
  );
  assert.equal(
    logLine("end", { sha: "abc", dirty: 1, time: "t", exit: 2 }),
    "SHA abc dirty=1 end t exit 2",
  );
});

test("gate without Docker says so and does not run the command locally", () => {
  const msg = dockerMissingMessage("error during connect");
  assert.match(msg, /Docker is not reachable, nothing was run/);
  assert.match(msg, /no local fallback/);
  assert.match(msg, /error during connect/);

  // A PATH without docker: the script must stop with exit 4 before running anything.
  const r = spawnSync(
    process.execPath,
    [script, "--", "node", "-e", "require('fs').writeFileSync('SHOULD_NOT_EXIST','x')"],
    {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: process.env.PATH.split(process.platform === "win32" ? ";" : ":")
          .filter((p) => /git/i.test(p))
          .join(process.platform === "win32" ? ";" : ":"),
      },
    },
  );
  assert.equal(r.status, 4, r.stderr);
  assert.match(r.stderr, /Docker is not reachable/);
});

test("gate exits 2 on a usage error", () => {
  const r = spawnSync(process.execPath, [script], { cwd: root, encoding: "utf8" });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage/);
});
