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
  POPULATE_SCRIPT,
  currentWorktrees,
  busyMessage,
  containerConfig,
  isIdle,
  nodeModulesTargets,
  populateArgs,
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

test("gate hashes the lock file", () => {
  const a = lockHash('{"lockfileVersion":3}');
  assert.match(a, /^[0-9a-f]{16}$/);
  assert.equal(lockHash('{"lockfileVersion":3}'), a);
  assert.notEqual(lockHash('{"lockfileVersion":3} '), a);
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

const limits = { cpus: 4, memory: "8g" };
const winRoot = "C:\\r";

test("gate mounts the node_modules volume over the checkout and every worktree that has its own", () => {
  const targets = nodeModulesTargets(winRoot, [
    "C:/r/.claude/worktrees/dev-5",
    "C:\\r\\.claude\\worktrees\\dev-1",
  ]);
  assert.deepEqual(targets, [
    "/repo/.claude/worktrees/dev-1/node_modules",
    "/repo/.claude/worktrees/dev-5/node_modules",
    "/repo/node_modules",
  ]);
  const run = runArgs({ hostRoot: winRoot, limits, hash: "abc", targets });
  assert.ok(
    run.includes("--cpus=4") && run.includes("--memory=8g") && run.includes("--memory-swap=8g"),
  );
  assert.ok(run.includes("type=bind,source=c:/r,target=/repo"));
  for (const t of targets) {
    assert.ok(
      run.includes(
        `type=volume,source=quiltor-gates-nm,target=${t},volume-subpath=abc/node_modules`,
      ),
      t,
    );
  }
  assert.ok(
    run.includes(`quiltor.gates.config=${containerConfig({ limits, hash: "abc", targets })}`),
  );
  assert.notEqual(
    containerConfig({ limits, hash: "abc", targets }),
    containerConfig({ limits, hash: "abe", targets }),
  );
  assert.notEqual(
    containerConfig({ limits, hash: "abc", targets }),
    containerConfig({ limits, hash: "abc", targets: targets.slice(1) }),
  );
});

test("gate mounts the repository's .git read-only and nothing of it writable", () => {
  const targets = nodeModulesTargets(winRoot, []);
  const run = runArgs({ hostRoot: winRoot, limits, hash: "abc", targets });
  assert.ok(run.includes("type=bind,source=c:/r/.git,target=/repo/.git,readonly"));
  const gitMounts = run.filter((a) => /target=\/repo\/\.git(\/|,|$)/.test(a));
  assert.ok(gitMounts.length > 0);
  for (const m of gitMounts) assert.match(m, /,readonly$/, m);
  // The checkout mount comes first, so the read-only .git lies on top of it.
  const checkout = run.indexOf("type=bind,source=c:/r,target=/repo");
  assert.ok(checkout >= 0 && checkout < run.indexOf(gitMounts[0]));
});

test("gate mounts node_modules only over current worktrees", () => {
  const porcelain = [
    "worktree C:/r",
    "HEAD 1",
    "branch refs/heads/main",
    "",
    "worktree C:/r/.claude/worktrees/dev-5",
    "HEAD 2",
    "branch refs/heads/dev/T-496",
    "",
    "worktree C:/r/.claude/worktrees/agent-old",
    "HEAD 3",
    "detached",
    "prunable gitdir file points to non-existent location",
    "",
    "worktree C:/r/.claude/worktrees/dev-1",
    "HEAD 4",
    "locked",
  ].join("\n");
  assert.deepEqual(currentWorktrees(porcelain), [
    "C:/r",
    "C:/r/.claude/worktrees/dev-5",
    "C:/r/.claude/worktrees/dev-1",
  ]);
});

test("gate gives the container no extra rights", () => {
  const targets = nodeModulesTargets(winRoot, []);
  const all = [
    ...runArgs({ hostRoot: winRoot, limits, hash: "abc", targets }),
    ...populateArgs({ hostRoot: winRoot, limits, hash: "abc", lockDir: "/repo" }),
    ...execArgs({ containerCwd: "/repo", command: ["true"] }),
  ].join(" ");
  assert.doesNotMatch(
    all,
    /--cap-add|--privileged|unconfined|--security-opt|--device|docker\.sock/,
  );
  assert.doesNotMatch(POPULATE_SCRIPT, /mount|unshare/);
});

test("gate fills the volume read-only from the caller's lock and execs in the caller's path", () => {
  const pop = populateArgs({
    hostRoot: winRoot,
    limits,
    hash: "abc",
    lockDir: "/repo/.claude/worktrees/dev-5",
  });
  assert.ok(pop.includes("--rm") && pop.includes("--cpus=4"));
  assert.ok(pop.includes("type=bind,source=c:/r,target=/repo,readonly"));
  const w = pop.indexOf("-w");
  assert.deepEqual(pop.slice(w, w + 2), ["-w", "/repo/.claude/worktrees/dev-5"]);
  assert.deepEqual(pop.slice(-2), ["populate", "abc"]);
  const exec = execArgs({
    containerCwd: "/repo/.claude/worktrees/dev-5",
    command: ["npm", "run", "check"],
  });
  assert.deepEqual(exec, [
    "exec",
    "-w",
    "/repo/.claude/worktrees/dev-5",
    "-e",
    "PYTHONPATH=src",
    "quiltor-gates",
    "npm",
    "run",
    "check",
  ]);
});

test("gate gives the run no GIT_* variable; the image's git wrapper sets none either", () => {
  // F-496-1: a scratch repository built by a test (git init in a temp folder) must not
  // inherit the worktree's repository.
  const exec = execArgs({ containerCwd: "/repo/.claude/worktrees/dev-5", command: ["env"] });
  assert.doesNotMatch(exec.join(" "), /GIT_/);
  const wrapper = readFileSync(new URL("./gates-git.sh", import.meta.url), "utf8");
  const code = wrapper
    .split("\n")
    .filter((l) => !l.trimStart().startsWith("#"))
    .join("\n");
  assert.doesNotMatch(code, /export\s+GIT_|\bGIT_[A-Z_]+=|\benv\s+GIT_/);
  assert.match(code, /--git-dir="\/repo\/\.git\/worktrees\/\$name" --work-tree="\$d"/);
  const dockerfile = readFileSync(new URL("./gates.Dockerfile", import.meta.url), "utf8");
  assert.match(dockerfile, /COPY tools\/dev\/gates-git\.sh \/usr\/local\/bin\/git/);
});

test("gate replaces the container only when no check runs in it", () => {
  const head = "UID PID PPID C STIME TTY TIME CMD";
  const init = "root 1 0 0 10:00 ? 00:00:00 /sbin/docker-init -- sleep infinity";
  const sleep = "root 7 1 0 10:00 ? 00:00:00 sleep infinity";
  const run = "root 9 0 0 10:01 ? 00:00:03 node vitest";
  assert.equal(isIdle(`${head}\n${init}\n${sleep}\n`), true);
  assert.equal(isIdle(`${head}\n${init}\n${sleep}\n${run}\n`), false);
  assert.equal(isIdle(`${head}\n${run}\n`), false);
  assert.match(busyMessage(), /not replaced under them/);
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
    "PYTHON_VERSION=3.12.10",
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
        // Neither docker nor git: Docker is checked before anything else.
        PATH: "",
        Path: "",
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
