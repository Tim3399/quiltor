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
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildArgs,
  dockerMissingMessage,
  execArgs,
  lockHash,
  logLine,
  parseArgs,
  placeOrder,
  populateArgs,
  readLimits,
  runArgs,
  sortableTime,
  takePlace,
  toContainerPath,
} from "./gate.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const script = fileURLToPath(new URL("./gate.mjs", import.meta.url));

const limits = { cpus: 2, memory: "4g", maxRuns: 2 };
const winRoot = "C:\\r";
const w1 = "C:\\r\\.claude\\worktrees\\w1";

function mounts(args) {
  return args.flatMap((a, i) => (args[i - 1] === "--mount" ? [a] : []));
}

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
    { cpus: 2, memory: "4g", maxRuns: 2 },
  );
  assert.throws(() => readLimits('{"cpus":0,"memory":"4g","maxRuns":2}'), /cpus/);
  assert.throws(() => readLimits('{"cpus":2,"memory":"lots","maxRuns":2}'), /memory/);
  assert.throws(() => readLimits('{"cpus":2,"memory":"4g","maxRuns":0}'), /maxRuns/);
  assert.throws(() => readLimits('{"cpus":2,"memory":"4g"}'), /maxRuns/);
});

test("gate makes only the caller's worktree writable (F-496-2)", () => {
  const run = runArgs({ hostRoot: winRoot, workTreeHost: w1, limits, hash: "abc", pid: 42 });
  const m = mounts(run);
  assert.deepEqual(m, [
    "type=bind,source=c:/r,target=/repo,readonly",
    "type=bind,source=c:/r/.claude/worktrees/w1,target=/repo/.claude/worktrees/w1",
    "type=bind,source=c:/r/.git,target=/repo/.git,readonly",
    "type=bind,source=c:/r/.claude/worktrees/w1/.git,target=/repo/.claude/worktrees/w1/.git,readonly",
    "type=volume,source=quiltor-gates-nm,target=/repo/.claude/worktrees/w1/node_modules,volume-subpath=abc/node_modules",
  ]);
  // Every bind is read-only except the caller's own worktree.
  const writableBinds = m.filter((x) => x.startsWith("type=bind") && !x.endsWith(",readonly"));
  assert.deepEqual(writableBinds, [
    "type=bind,source=c:/r/.claude/worktrees/w1,target=/repo/.claude/worktrees/w1",
  ]);
  assert.ok(run.includes("--rm") && run.includes("--cpus=2") && run.includes("--memory=4g"));
  assert.ok(run.includes("quiltor.gates.run=1") && run.includes("quiltor.gates.pid=42"));
});

test("gate run from the main checkout writes the main tree but never .git", () => {
  const m = mounts(
    runArgs({ hostRoot: winRoot, workTreeHost: winRoot, limits, hash: "abc", pid: 1 }),
  );
  assert.deepEqual(m, [
    "type=bind,source=c:/r,target=/repo",
    "type=bind,source=c:/r/.git,target=/repo/.git,readonly",
    "type=volume,source=quiltor-gates-nm,target=/repo/node_modules,volume-subpath=abc/node_modules",
  ]);
});

test("gate mounts the repository's .git read-only and nothing of it writable", () => {
  for (const workTreeHost of [winRoot, w1]) {
    const m = mounts(runArgs({ hostRoot: winRoot, workTreeHost, limits, hash: "abc", pid: 1 }));
    assert.ok(m.includes("type=bind,source=c:/r/.git,target=/repo/.git,readonly"));
    for (const x of m.filter((x) => /target=[^,]*\/\.git(,|$)/.test(x))) {
      assert.match(x, /,readonly$/, x);
    }
  }
  const pop = mounts(populateArgs({ hostRoot: winRoot, limits, pid: 1 }));
  assert.deepEqual(pop, [
    "type=bind,source=c:/r,target=/repo,readonly",
    "type=volume,source=quiltor-gates-nm,target=/nm",
  ]);
});

test("gate gives the containers no extra rights", () => {
  const all = [
    ...runArgs({ hostRoot: winRoot, workTreeHost: w1, limits, hash: "abc", pid: 1 }),
    ...populateArgs({ hostRoot: winRoot, limits, pid: 1 }),
    ...execArgs({ id: "c1", containerCwd: "/repo", command: ["true"] }),
  ].join(" ");
  assert.doesNotMatch(
    all,
    /--cap-add|--privileged|unconfined|--security-opt|--device|docker\.sock/,
  );
});

test("gate gives the run no GIT_* variable; the image's git wrapper sets none either", () => {
  // F-496-1: a scratch repository built by a test (git init in a temp folder) must not
  // inherit the worktree's repository.
  const exec = execArgs({ id: "c1", containerCwd: "/repo/.claude/worktrees/w1", command: ["env"] });
  assert.deepEqual(exec, [
    "exec",
    "-w",
    "/repo/.claude/worktrees/w1",
    "-e",
    "PYTHONPATH=src",
    "c1",
    "env",
  ]);
  assert.doesNotMatch(exec.join(" "), /GIT_/);
  const wrapper = readFileSync(new URL("./gates-git.sh", import.meta.url), "utf8");
  const code = wrapper
    .split("\n")
    .filter((l) => !l.trimStart().startsWith("#"))
    .join("\n");
  assert.doesNotMatch(code, /export\s+GIT_|\bGIT_[A-Z_]+=|\benv\s+GIT_/);
  // Calls that create or name a repository stay plain git (behaviour: the wrapper tests below).
  assert.match(code, /init \| clone\) plain/);
  assert.match(code, /--git-dir \| --git-dir=\* \| --work-tree \| --work-tree=\*\) plain/);
  const dockerfile = readFileSync(new URL("./gates.Dockerfile", import.meta.url), "utf8");
  assert.match(dockerfile, /COPY tools\/dev\/gates-git\.sh \/usr\/local\/bin\/git/);
});

// The git wrapper, run outside the image: a POSIX sh (Git for Windows brings one), a fake
// repository with .git/worktrees/w1, and a worktree whose .git file names a Windows path.
function wrapperWorld(t) {
  const sh =
    process.platform === "win32"
      ? join(
          spawnSync("git", ["--exec-path"], { encoding: "utf8" }).stdout.trim(),
          "../../../bin/sh.exe",
        )
      : "sh";
  const base = mkdtempSync(join(tmpdir(), "gates-git-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const repo = join(base, "repo").replace(/\\/g, "/");
  mkdirSync(join(repo, ".git", "worktrees", "w1"), { recursive: true });
  writeFileSync(join(repo, ".git", "config"), "[core]\n\tbare = false\n");
  const wt = join(base, "wt").replace(/\\/g, "/");
  mkdirSync(join(wt, "sub"), { recursive: true });
  writeFileSync(join(wt, ".git"), "gitdir: C:/Users/x/quiltor/.git/worktrees/w1\n");
  const scratch = join(base, "scratch").replace(/\\/g, "/");
  mkdirSync(scratch);
  const record = join(base, "args.txt");
  const fake = join(base, "fake-git").replace(/\\/g, "/");
  writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${record.replace(/\\/g, "/")}'\n`, {
    mode: 0o755,
  });
  const wrapper = fileURLToPath(new URL("./gates-git.sh", import.meta.url));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
  const run = (cwd, args, extra = {}) => {
    writeFileSync(record, "");
    const r = spawnSync(sh, [wrapper, ...args], {
      cwd,
      encoding: "utf8",
      env: { ...env, GATES_REAL_GIT: fake, GATES_REPO: repo, ...extra },
    });
    assert.equal(r.status, 0, r.stderr);
    return readFileSync(record, "utf8").trim();
  };
  return { sh, wrapper, env, repo, wt, scratch, run };
}

test("git wrapper: inside a worktree it names the worktree's repository", (t) => {
  const { run, repo, wt } = wrapperWorld(t);
  assert.match(
    run(join(wt, "sub"), ["ls-files"]),
    new RegExp(`--git-dir=${repo}/.git/worktrees/w1`),
  );
  // The target directory decides, not the cwd: -C into the worktree from outside.
  assert.match(run(repo, ["-C", wt, "status"]), /--git-dir=/);
});

test("git wrapper: init, clone, -C elsewhere and a caller's own GIT_DIR stay plain git", (t) => {
  const { run, wt, scratch } = wrapperWorld(t);
  for (const args of [
    ["-C", scratch, "init", "-q"],
    ["init", "-q", `${scratch}/y`],
    ["clone", "x", "y"],
    ["-C", scratch, "status"],
    ["--git-dir=/somewhere", "status"],
  ]) {
    const seen = run(wt, args);
    assert.equal(seen, args.join(" "), args.join(" "));
  }
  assert.equal(run(wt, ["status"], { GIT_DIR: "/mine" }), "status");
});

test("git wrapper: git -C <tmp> init from inside a worktree leaves both repositories clean", (t) => {
  const { sh, wrapper, env, repo, wt, scratch } = wrapperWorld(t);
  const before = readFileSync(join(repo, ".git", "config"), "utf8");
  for (const args of [
    ["-C", scratch, "init", "-q"],
    ["init", "-q", `${scratch}/second`],
  ]) {
    const r = spawnSync(sh, [wrapper, ...args], {
      cwd: wt,
      encoding: "utf8",
      // In the gate image "git" on PATH is this wrapper itself; name the real one.
      env: {
        ...env,
        GATES_REAL_GIT: existsSync("/usr/bin/git") ? "/usr/bin/git" : "git",
        GATES_REPO: repo,
      },
    });
    assert.equal(r.status, 0, r.stderr);
  }
  for (const made of [scratch, `${scratch}/second`]) {
    const config = readFileSync(join(made, ".git", "config"), "utf8");
    assert.doesNotMatch(config, /worktree\s*=/, made);
  }
  assert.equal(readFileSync(join(repo, ".git", "config"), "utf8"), before);
  assert.deepEqual(readdirSync(join(repo, ".git", "worktrees", "w1")), []);
});

test("git wrapper: a real git that is the wrapper itself is refused, not looped", (t) => {
  const { sh, wrapper, env, repo, scratch } = wrapperWorld(t);
  const r = spawnSync(sh, [wrapper, "-C", scratch, "status"], {
    encoding: "utf8",
    timeout: 20_000,
    env: { ...env, GATES_REAL_GIT: wrapper.replace(/\\/g, "/"), GATES_REPO: repo },
  });
  assert.equal(r.status, 2, r.stderr || String(r.error));
  assert.match(r.stderr, /is this wrapper/);
});

// A fake Docker for takePlace: containers with a creation time and the pid that holds them.
function fakeDocker({ running, alive = () => true, onSleep = () => {} }) {
  const state = { containers: [...running], sleeps: 0, said: [], removed: [] };
  let clock = 100;
  return {
    state,
    docker: {
      start() {
        const id = `c${clock}`;
        state.containers.push({ id, created: `t${clock++}`, pid: "me" });
        return id;
      },
      list: () => state.containers.map((c) => ({ ...c })),
      remove(id) {
        state.removed.push(id);
        state.containers = state.containers.filter((c) => c.id !== id);
      },
      alive,
      sleep() {
        state.sleeps++;
        onSleep(state);
      },
      say: (t) => state.said.push(t),
    },
  };
}

test("gate: a third run waits until one of two finishes (D-586)", () => {
  const two = [
    { id: "a", created: "t001", pid: "1" },
    { id: "b", created: "t002", pid: "2" },
  ];
  let admittedWhile = null;
  const { state, docker } = fakeDocker({
    running: two,
    onSleep(s) {
      // Run a finishes after the third run has looked twice.
      if (s.sleeps === 2) s.containers = s.containers.filter((c) => c.id !== "a");
    },
  });
  const id = takePlace({ max: 2, docker });
  admittedWhile = state.containers.map((c) => c.id);
  assert.equal(state.sleeps, 2, "the third run waited");
  assert.ok(!admittedWhile.includes("a"), "it went only after a place was free");
  assert.equal(admittedWhile.filter((c) => c !== id).length, 1);
  assert.match(state.said[0], /waiting/);
  assert.equal(state.said.length, 1, "it says so once");
});

test("gate: a run with a free place goes at once", () => {
  const { state, docker } = fakeDocker({ running: [{ id: "a", created: "t001", pid: "1" }] });
  takePlace({ max: 2, docker });
  assert.equal(state.sleeps, 0);
});

test("gate: a place held by a dead gate process is freed, not waited for", () => {
  const { state, docker } = fakeDocker({
    running: [
      { id: "a", created: "t001", pid: "dead" },
      { id: "b", created: "t002", pid: "2" },
    ],
    alive: (pid) => pid !== "dead",
  });
  takePlace({ max: 2, docker });
  assert.equal(state.sleeps, 0);
  assert.deepEqual(state.removed, ["a"]);
});

test("gate: two runs that start together cannot both take the last place", () => {
  // Both see each other: the older one is ranked first, so only one is admitted.
  const order = placeOrder([
    { id: "y", created: "t005", pid: "2" },
    { id: "x", created: "t005", pid: "1" },
    { id: "a", created: "t001", pid: "3" },
  ]);
  assert.deepEqual(
    order.map((e) => e.id),
    ["a", "x", "y"],
  );
  assert.equal(sortableTime("2026-12-07T18:00:05.1Z"), "2026-12-07T18:00:05.100000000Z");
  assert.ok(sortableTime("2026-12-07T18:00:05.1Z") < sortableTime("2026-12-07T18:00:05.12Z"));
  assert.equal(sortableTime("2026-12-07T18:00:05Z"), "2026-12-07T18:00:05.000000000Z");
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
      // Neither docker nor git: Docker is checked before anything else.
      env: { ...process.env, PATH: "", Path: "" },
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
