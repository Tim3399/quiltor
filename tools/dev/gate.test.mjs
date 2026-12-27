import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import {
  ask,
  BELIEVE_MINUTES,
  buildArgs,
  variantFor,
  callersPlaces,
  CLEAR_STALE_LOCK_SCRIPT,
  commandLabel,
  dockerMissingMessage,
  dockerUnreachable,
  EXIT_INVALID,
  EXIT_LOCK_HELD,
  EXIT_PLACE_LOST,
  EXIT_STOPPED,
  EXIT_TIME_LIMIT,
  execArgs,
  filledArgs,
  imageLine,
  holderAlive,
  hostAlive,
  INSPECT_FORMAT,
  inPlace,
  LOOK_SECONDS,
  lockHash,
  logLine,
  NO_VALUE,
  outcome,
  ownerFrom,
  ownerRunning,
  POPULATE_SCRIPT,
  parseArgs,
  parseInspect,
  placeName,
  placeOrder,
  placesFrom,
  planArgs,
  populateArgs,
  populateUntilDone,
  processStart,
  RECORD_FILE,
  RECORD_SCRIPT,
  RUN_LABEL,
  readLimits,
  realIo,
  rememberingAlive,
  runArgs,
  runGate,
  START_UNREADABLE,
  sortableTime,
  stopHint,
  takePlace,
  toContainerPath,
  waitingMessage,
  worktreeLabel,
} from "./gate.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const script = fileURLToPath(new URL("./gate.mjs", import.meta.url));

const limits = { cpus: 2, memory: "4g", maxRuns: 2 };
// The process tests start the real gate.mjs, which reads the real file: how many places there are
// is its business, a test only fills all of them or all but one.
const limitsFile = readFileSync(new URL("./gates.limits.json", import.meta.url), "utf8");
const places = readLimits(limitsFile).maxRuns;
const winRoot = "C:\\r";
const w1 = "C:\\r\\.claude\\worktrees\\w1";

// The process tests wait for a state: a line, a file, an exit. This only ends a hung run, so it is
// far longer than any of them takes on a busy machine (T-670). What waits from outside for a
// process that has this bound itself gets twice as long, so that the inner one is reported.
const HUNG_MS = 60_000;

function mounts(args) {
  return args.flatMap((a, i) => (args[i - 1] === "--mount" ? [a] : []));
}

test("gate parses the command after -- and an optional log", () => {
  assert.deepEqual(parseArgs(["--", "npx", "vitest", "run", "a.test.ts"]), {
    log: null,
    maxMinutes: null,
    printBuild: false,
    amd64: false,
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
  const rootWin = "C:\\work\\git\\quiltor\\quiltor";
  assert.equal(toContainerPath(rootWin, rootWin), "/repo");
  assert.equal(
    toContainerPath(rootWin, "c:/work/git/quiltor/quiltor/.claude/worktrees/dev-5"),
    "/repo/.claude/worktrees/dev-5",
  );
  assert.equal(toContainerPath("C:/x/repo/", "C:\\X\\Repo\\tests\\python"), "/repo/tests/python");
  assert.equal(toContainerPath("/srv/u/q", "/srv/u/q/tools"), "/repo/tools");
  assert.throws(
    () => toContainerPath(rootWin, "C:/work/git/quiltor/quiltor-kb"),
    /not inside the mounted checkout/,
  );
  assert.throws(() => toContainerPath("/srv/u/q", "/srv/u/Q/tools"), /not inside/);
});

test("gate reads the limits file and refuses nonsense", () => {
  // How many runs go at once is the file's business (T-670); what one run may take is held here.
  const { maxRuns, ...perRun } = readLimits(limitsFile);
  assert.ok(maxRuns >= 1);
  assert.deepEqual(perRun, { cpus: 2, memory: "4g", maxMinutes: 45 });
  assert.throws(() => readLimits('{"cpus":0,"memory":"4g","maxRuns":2}'), /cpus/);
  assert.throws(() => readLimits('{"cpus":2,"memory":"lots","maxRuns":2}'), /memory/);
  assert.throws(() => readLimits('{"cpus":2,"memory":"4g","maxRuns":0}'), /maxRuns/);
  assert.throws(() => readLimits('{"cpus":2,"memory":"4g"}'), /maxRuns/);
  for (const bad of ["", ',"maxMinutes":0', ',"maxMinutes":"45"']) {
    assert.throws(() => readLimits(`{"cpus":2,"memory":"4g","maxRuns":2${bad}}`), /maxMinutes/);
  }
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

test("gate refuses a run from the main checkout (F-496-4)", () => {
  // From the main checkout /repo would be the writable tree, and every other worktree with it.
  assert.throws(
    () => runArgs({ hostRoot: winRoot, workTreeHost: winRoot, limits, hash: "abc", pid: 1 }),
    /only from a worktree/,
  );
  assert.throws(
    () => runArgs({ hostRoot: winRoot, workTreeHost: "c:/r/", limits, hash: "abc", pid: 1 }),
    /only from a worktree/,
  );
});

test("gate takes the real names of the caller's folder and its checkouts", (t) => {
  // On the Windows runner the temp folder has a short name (RUNNER~1) that git spells out.
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "gate-places-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const repo = join(base, "repo");
  const wt = join(repo, ".claude", "worktrees", "w");
  mkdirSync(join(wt, "tools"), { recursive: true });
  mkdirSync(join(repo, ".git"));
  const other = join(base, "other-name");
  symlinkSync(repo, other, "junction");
  const git = (args) => (args.includes("--show-toplevel") ? wt : join(repo, ".git"));
  const places = callersPlaces(git, join(other, ".claude", "worktrees", "w", "tools"));
  assert.deepEqual(places, { cwd: join(wt, "tools"), top: wt, hostRoot: repo });
  assert.equal(toContainerPath(places.hostRoot, places.cwd), "/repo/.claude/worktrees/w/tools");
});

test("gate called in the main checkout stops before Docker is asked for a container", (t) => {
  // A scratch repository is a main checkout of its own: gate.mjs must refuse it with exit 2.
  const base = mkdtempSync(join(tmpdir(), "gate-main-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const env = withoutGit();
  spawnSync("git", ["init", "-q", base], { env });
  // The refusal comes before Docker is asked anything. Docker points nowhere here, so a broken
  // refusal can never start a real container: it ends with exit 4 instead of 2.
  const r = spawnSync(process.execPath, [script, "--", "true"], {
    cwd: base,
    encoding: "utf8",
    env: { ...env, DOCKER_HOST: "tcp://127.0.0.1:1" },
  });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /only from a worktree/);
});

test("gate mounts the repository's .git read-only and nothing of it writable", () => {
  for (const workTreeHost of [w1]) {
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
  const exec = execArgs({
    id: "c1",
    containerCwd: "/repo/.claude/worktrees/w1",
    command: ["env"],
    env: {},
  });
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

/** This process's environment without GIT_*: a scratch repository must not become the caller's. */
function withoutGit() {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
}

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
  writeFileSync(join(wt, ".git"), "gitdir: C:/work/quiltor/.git/worktrees/w1\n");
  const scratch = join(base, "scratch").replace(/\\/g, "/");
  mkdirSync(scratch);
  const record = join(base, "args.txt");
  const fake = join(base, "fake-git").replace(/\\/g, "/");
  writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${record.replace(/\\/g, "/")}'\n`, {
    mode: 0o755,
  });
  const wrapper = fileURLToPath(new URL("./gates-git.sh", import.meta.url));
  const env = withoutGit();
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

test("git wrapper: a worktree whose .git file names a missing POSIX gitdir is remapped too", (t) => {
  const { run, repo, wt } = wrapperWorld(t);
  const posix = join(wt, "..", "posix").replace(/\\/g, "/");
  mkdirSync(join(posix, "sub"), { recursive: true });
  writeFileSync(join(posix, ".git"), "gitdir: /no-such-host/quiltor/.git/worktrees/w1\n");
  assert.match(
    run(join(posix, "sub"), ["ls-files"]),
    new RegExp(`--git-dir=${repo}/.git/worktrees/w1 --work-tree=.*/posix ls-files`),
  );
  // Unknown name: plain git. Existing POSIX gitdir: no remap.
  writeFileSync(join(posix, ".git"), "gitdir: /no-such-host/quiltor/.git/worktrees/nope\n");
  assert.equal(run(posix, ["status"]), "status");
  writeFileSync(join(posix, ".git"), `gitdir: ${repo}/.git/worktrees/w1\n`);
  assert.equal(run(posix, ["status"]), "status");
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
    timeout: HUNG_MS,
    env: { ...env, GATES_REAL_GIT: wrapper.replace(/\\/g, "/"), GATES_REPO: repo },
  });
  assert.equal(r.status, 2, r.stderr || String(r.error));
  assert.match(r.stderr, /is this wrapper/);
});

// A fake Docker for takePlace: containers with a creation time and the pid that holds them.
// `time` is the clock in milliseconds; every sleep advances it by `tick`.
function fakeDocker({ running, alive = () => true, onSleep = () => {}, tick = 2000 }) {
  const state = { containers: [...running], sleeps: 0, said: [], removed: [], held: [], time: 0 };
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
        // A run that never stops waiting fails its test instead of hanging the file.
        if (state.sleeps > 1000) assert.fail("still waiting after 1000 looks");
        state.time += tick;
        onSleep(state);
      },
      say: (t) => state.said.push(t),
      now: () => state.time,
      hold: (id) => state.held.push(id),
      release(id) {
        this.remove(id);
      },
      gone: (id) => !state.containers.some((c) => c.id === id),
    },
  };
}

test("gate: a third run waits until one of two finishes (D-586)", async () => {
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
  const id = await takePlace({ max: 2, docker });
  admittedWhile = state.containers.map((c) => c.id);
  assert.equal(state.sleeps, 2, "the third run waited");
  assert.ok(!admittedWhile.includes("a"), "it went only after a place was free");
  assert.equal(admittedWhile.filter((c) => c !== id).length, 1);
  assert.match(state.said[0], /waiting/);
  assert.equal(state.said.length, 1, "it says so once");
});

test("gate: a run with a free place goes at once", async () => {
  const { state, docker } = fakeDocker({ running: [{ id: "a", created: "t001", pid: "1" }] });
  await takePlace({ max: 2, docker });
  assert.equal(state.sleeps, 0);
});

test("gate: a place held by a dead gate process is freed, not waited for", async () => {
  const { state, docker } = fakeDocker({
    running: [
      { id: "a", created: "t001", pid: "dead" },
      { id: "b", created: "t002", pid: "2" },
    ],
    alive: (entry) => entry.pid !== "dead",
  });
  await takePlace({ max: 2, docker });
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

// A fake host for holderAlive: `procs` maps a pid to its start; a missing pid is gone.
function fakeSys(procs, { eperm = [] } = {}) {
  return {
    kill(pid) {
      if (eperm.includes(pid)) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      if (!(pid in procs)) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
    },
    processStart: (pid) => (pid in procs ? procs[pid] : null),
  };
}

test("gate: a holder whose pid now belongs to a later process counts as dead (F-496-6)", () => {
  const sys = fakeSys({ 30132: "133900000000000001" });
  assert.equal(holderAlive({ pid: "30132", started: "133900000000000001" }, sys), true);
  // Same pid, other start: Windows gave the dead holder's pid to a new process.
  assert.equal(holderAlive({ pid: "30132", started: "133899999999999999" }, sys), false);
  assert.equal(holderAlive({ pid: "777", started: "1" }, sys), false, "gone");
});

test("gate: a place with a missing or unreadable label is alive and foreign (F-496-8)", () => {
  // Nothing about such a place is known for certain, so it must never be removed as dead.
  const sys = fakeSys({ 30132: "133900000000000001" });
  for (const started of [undefined, "", NO_VALUE, START_UNREADABLE]) {
    assert.equal(holderAlive({ pid: "30132", started }, sys), true, String(started));
  }
  for (const pid of [undefined, "", NO_VALUE, "x"]) {
    assert.equal(holderAlive({ pid, started: "1" }, sys), true, String(pid));
  }
});

test("gate: both containers carry this process's pid and start as labels (F-496-8)", () => {
  const seen = [];
  const plan = planArgs({
    hostRoot: winRoot,
    workTreeHost: w1,
    limits,
    hash: "abc",
    pid: 4242,
    processStart: (pid) => {
      seen.push(pid);
      return "133900000000000777";
    },
  });
  assert.deepEqual(seen, [4242]);
  for (const args of [plan.populate, plan.run]) {
    assert.ok(args.includes("quiltor.gates.pid=4242"), args.join(" "));
    assert.ok(args.includes("quiltor.gates.started=133900000000000777"), args.join(" "));
  }
  // A start nobody can compare with is refused: others would take the run for dead.
  for (const bad of [null, START_UNREADABLE]) {
    assert.throws(
      () =>
        planArgs({
          hostRoot: winRoot,
          workTreeHost: w1,
          limits,
          hash: "abc",
          pid: 1,
          processStart: () => bad,
        }),
      /cannot be read/,
    );
  }
});

test("gate reads pid and start back from docker inspect (F-496-8)", () => {
  assert.match(INSPECT_FORMAT, /quiltor\.gates\.pid.*quiltor\.gates\.started/);
  const places = parseInspect(
    "aaa|2026-12-07T18:00:05.1Z|4242|133900000000000777|/quiltor-gates-1765130405000-aaa|dev-4|npm run check\n" +
      "bbb|2026-12-07T18:00:06Z|17|Mon Dec  7 18:00:06 2026|/elegant_lumiere|dev-6|npx tsc -b\n" +
      `ccc|2026-12-07T18:00:07Z|${NO_VALUE}|${NO_VALUE}|/x|${NO_VALUE}|${NO_VALUE}\n`,
  );
  assert.deepEqual(places, [
    {
      id: "aaa",
      created: "2026-12-07T18:00:05.100000000Z",
      pid: "4242",
      started: "133900000000000777",
      heldSince: 1765130405000,
      worktree: "dev-4",
      command: "npm run check",
    },
    {
      id: "bbb",
      created: "2026-12-07T18:00:06.000000000Z",
      pid: "17",
      started: "Mon Dec  7 18:00:06 2026",
      heldSince: null,
      worktree: "dev-6",
      command: "npx tsc -b",
    },
    {
      id: "ccc",
      created: "2026-12-07T18:00:07.000000000Z",
      pid: NO_VALUE,
      started: NO_VALUE,
      heldSince: null,
      worktree: NO_VALUE,
      command: NO_VALUE,
    },
  ]);
  // End to end with a live holder: what main writes, inspect gives back, and the holder lives.
  const sys = fakeSys({ 4242: "133900000000000777" });
  assert.equal(holderAlive(places[0], sys), true);
});

test("gate: a failed start query counts as unreadable, never as gone (F-496-8)", () => {
  const win = (r) => ({ platform: "win32", run: () => r });
  assert.equal(
    processStart(1, win({ status: 0, stdout: "133900000000000001\r\n" })),
    "133900000000000001",
  );
  assert.equal(processStart(1, win({ status: 0, stdout: "gone\n" })), null);
  assert.equal(processStart(1, win({ status: 1, stdout: "gone\n" })), START_UNREADABLE);
  assert.equal(
    processStart(1, win({ status: null, error: new Error("ENOENT"), stdout: "" })),
    START_UNREADABLE,
  );
  assert.equal(processStart(1, win({ status: 0, stdout: "" })), START_UNREADABLE);
});

test("gate: a ps that was cut off or not started is no proof of death (F-621s1-4)", () => {
  const mac = (r) => ({ platform: "darwin", run: () => ({ stdout: "", ...r }) });
  const start = "Mon Dec  7 18:00:06 2026";
  assert.equal(processStart(1, mac({ status: 0, stdout: `${start}\n` })), start);
  assert.equal(processStart(1, mac({ status: 1 })), null);
  assert.equal(processStart(1, mac({ status: null, signal: "SIGINT" })), START_UNREADABLE);
  assert.equal(processStart(1, mac({ status: null, error: new Error("x") })), START_UNREADABLE);
});

test("gate reads the lock owner and docker ps without mistaking a failure for death (F-496-8)", () => {
  assert.equal(ownerFrom({ status: 0, stdout: "2f205fd8c911\n" }), "2f205fd8c911");
  assert.equal(ownerFrom({ status: 0, stdout: "" }), "", "a lock without owner");
  assert.equal(ownerFrom({ status: 1, stdout: "" }), null, "no lock");
  const ps = { status: 0, stdout: "2f205fd8c911aaaa\nffff0000\n" };
  assert.equal(ownerRunning("2f205fd8c911", ps), true);
  assert.equal(ownerRunning("dead00000001", ps), false);
  assert.equal(ownerRunning("dead00000001", { status: 1, stdout: "" }), true, "ps failed");
  assert.equal(ownerRunning("dead00000001", { status: null, error: new Error("x") }), true);
});

test("gate: a lock that vanished meanwhile is tried again, never cleared as null (F-496-8)", async () => {
  let looks = 0;
  const { state, io } = fakePopulate({
    script: [EXIT_LOCK_HELD, 0],
    owner: () => (looks++ === 0 ? null : "x"),
    running: () => {
      throw new Error("running() must not be asked about a vanished lock");
    },
  });
  io.clear = (o) => {
    throw new Error(`clear(${o})`);
  };
  assert.equal((await populateUntilDone(io)).status, 0);
  assert.equal(state.runs, 2);
});

test("gate: each foreign place is looked at once per round (F-496-9)", async () => {
  const calls = [];
  const { state, docker } = fakeDocker({
    running: [
      { id: "a", created: "t001", pid: "1" },
      { id: "b", created: "t002", pid: "2" },
      { id: "d", created: "t003", pid: "dead" },
    ],
    alive: (e) => {
      calls.push(e.id);
      return e.pid !== "dead";
    },
    onSleep(s) {
      if (s.sleeps === 1) s.containers = s.containers.filter((c) => c.id !== "a");
    },
  });
  const me = await takePlace({ max: 2, docker });
  // Round 1: a, b, d (d removed); round 2: b. The own place is never asked about.
  assert.deepEqual(calls, ["a", "b", "d", "b"]);
  assert.ok(!calls.includes(me));
  assert.deepEqual(state.removed, ["d"]);
});

test("gate: a holder this user may not signal or read still counts as alive (F-496-7)", () => {
  // Another user's or an elevated shell's run must never be removed as dead.
  assert.equal(holderAlive({ pid: "4", started: "s" }, fakeSys({}, { eperm: [4] })), true);
  const unreadable = fakeSys({ 5: START_UNREADABLE });
  assert.equal(holderAlive({ pid: "5", started: "s" }, unreadable), true);
});

test("gate reads this host's process starts: stable for a live pid, null for a gone one", () => {
  const mine = processStart(process.pid);
  assert.ok(mine && mine !== START_UNREADABLE, String(mine));
  assert.equal(processStart(process.pid), mine);
  const child = spawnSync(process.execPath, ["-e", "console.log(process.pid)"], {
    encoding: "utf8",
  });
  assert.equal(processStart(Number(child.stdout.trim())), null, "the child has exited");
});

// A fake populate step: `script` lists what each POPULATE_SCRIPT run returns.
function fakePopulate({ script, owner, running }) {
  const state = { runs: 0, cleared: [], sleeps: 0, said: [] };
  const io = {
    run: () => ({ status: script[Math.min(state.runs++, script.length - 1)] }),
    owner: () => owner(state),
    running,
    clear: (o) => state.cleared.push(o),
    sleep: () => state.sleeps++,
    say: (t) => state.said.push(t),
    expired: () => false,
  };
  return { state, io };
}

test("gate: a node_modules lock of a container that no longer runs is removed (F-496-5)", async () => {
  const { state, io } = fakePopulate({
    script: [EXIT_LOCK_HELD, 0],
    owner: () => "deadbeef0001",
    running: () => false,
  });
  assert.equal((await populateUntilDone(io)).status, 0);
  assert.deepEqual(state.cleared, ["deadbeef0001"]);
  assert.equal(state.sleeps, 0);
  // A lock without an owner (the mkdir lock before F-496-5) is cleared too.
  const old = fakePopulate({ script: [EXIT_LOCK_HELD, 0], owner: () => "", running: () => true });
  await populateUntilDone(old.io);
  assert.deepEqual(old.state.cleared, [""]);
});

test("gate: a node_modules lock of a running container is waited for, not removed", async () => {
  const { state, io } = fakePopulate({
    script: [EXIT_LOCK_HELD, EXIT_LOCK_HELD, EXIT_LOCK_HELD, 0],
    owner: () => "alive0000001",
    running: (o) => o === "alive0000001",
  });
  assert.equal((await populateUntilDone(io)).status, 0);
  assert.deepEqual(state.cleared, []);
  assert.equal(state.sleeps, 3);
  assert.equal(state.said.length, 1);
});

// POPULATE_SCRIPT itself in a POSIX sh, with the volume in a temp folder and an npm that
// records its call.
function populateWorld(t, npmBody = "mkdir -p node_modules && echo ci > node_modules/.npm-ran") {
  const sh =
    process.platform === "win32"
      ? join(
          spawnSync("git", ["--exec-path"], { encoding: "utf8" }).stdout.trim(),
          "../../../bin/sh.exe",
        )
      : "sh";
  const base = mkdtempSync(join(tmpdir(), "gates-nm-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const nm = join(base, "nm").replace(/\\/g, "/");
  const src = join(base, "src");
  const bin = join(base, "bin");
  mkdirSync(nm);
  mkdirSync(src);
  mkdirSync(bin);
  writeFileSync(join(src, "package.json"), "{}");
  writeFileSync(join(src, "package-lock.json"), "{}");
  writeFileSync(join(bin, "npm"), `#!/bin/sh\n${npmBody}\n`, {
    mode: 0o755,
  });
  const env = { ...process.env, GATES_NM: nm, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  const run = (host) =>
    spawnSync(sh, ["-c", POPULATE_SCRIPT, "populate", "h1"], {
      cwd: src,
      encoding: "utf8",
      env: { ...env, HOSTNAME: host },
    });
  const clear = (owner) =>
    spawnSync(sh, ["-c", CLEAR_STALE_LOCK_SCRIPT, "gate", "h1", owner], { encoding: "utf8", env });
  return { nm, run, clear, bin };
}

test("gate: POPULATE_SCRIPT names its owner, waits on a held lock and redoes a half fill", (t) => {
  const { nm, run, clear } = populateWorld(t);
  // A killed first fill: its lock with owner, a directory without .complete.
  mkdirSync(`${nm}/h1.lock`);
  writeFileSync(`${nm}/h1.lock/owner`, "dead00000001\n");
  mkdirSync(`${nm}/h1/node_modules`, { recursive: true });
  writeFileSync(`${nm}/h1/node_modules/half`, "");
  const held = run("next00000002");
  assert.equal(held.status, EXIT_LOCK_HELD, held.stderr);
  assert.equal(readFileSync(`${nm}/h1.lock/owner`, "utf8").trim(), "dead00000001");
  // Clearing for another owner leaves the lock alone.
  clear("other0000003");
  assert.ok(existsSync(`${nm}/h1.lock`));
  clear("dead00000001");
  assert.ok(!existsSync(`${nm}/h1.lock`));
  const done = run("next00000002");
  assert.equal(done.status, 0, done.stderr);
  assert.ok(existsSync(`${nm}/h1/.complete`));
  assert.ok(existsSync(`${nm}/h1/node_modules/.npm-ran`));
  assert.ok(!existsSync(`${nm}/h1/node_modules/half`), "the half fill was thrown away");
  assert.ok(!existsSync(`${nm}/h1.lock`), "the lock is released");
  assert.deepEqual(readdirSync(nm).sort(), ["h1"]);
});

test("gate: a fill releases only its own lock, not one another run took over (F-496-11)", (t) => {
  // While this fill runs, its lock is cleared as stale and taken by another run (owner
  // other0000009). When this fill ends, its trap must leave that run's lock alone.
  const { nm, run } = populateWorld(
    t,
    'rm -rf "$GATES_NM/h1.lock" && mkdir "$GATES_NM/h1.lock" && echo other0000009 > "$GATES_NM/h1.lock/owner"; exit 1',
  );
  const r = run("mine00000001");
  assert.notEqual(r.status, 0, "the stand-in npm fails, the fill ends early");
  assert.equal(readFileSync(`${nm}/h1.lock/owner`, "utf8").trim(), "other0000009");
  // And the own lock is still released on the same path.
  const own = populateWorld(t, "exit 1");
  own.run("mine00000001");
  assert.ok(!existsSync(`${own.nm}/h1.lock`));
});

test("gate: a fill whose directory was moved into a held lock that is then removed gives up", (t) => {
  // The race: mv moves the prepared directory into the held lock, the holder removes that lock
  // with our directory inside, and the lock is gone. A negative "is our directory inside?" check
  // would pass and the run would fill without a lock. A stand-in mv stages exactly that.
  const { nm, run, bin } = populateWorld(t);
  writeFileSync(join(bin, "mv"), '#!/bin/sh\n/bin/mv "$@"\nrm -rf "$2"\n', { mode: 0o755 });
  mkdirSync(`${nm}/h1.lock`);
  writeFileSync(`${nm}/h1.lock/owner`, "holder000001\n");
  const r = run("mine00000001");
  assert.equal(r.status, EXIT_LOCK_HELD, r.stderr);
  assert.ok(!existsSync(`${nm}/h1/.complete`), "no fill without the lock");
  assert.ok(!existsSync(`${nm}/h1`), "nothing was filled");
  assert.ok(!existsSync(`${nm}/h1.lock.mine00000001`), "the own temp directory is cleaned up");
});

test("gate reads every build version from its source file", () => {
  const args = buildArgs({
    toolchains: JSON.parse(readFileSync(`${root}/distribution/toolchains.json`, "utf8")),
    rustToolchain: readFileSync(`${root}/rust-toolchain.toml`, "utf8"),
    packageJson: JSON.parse(readFileSync(`${root}/package.json`, "utf8")),
    baseImages: JSON.parse(
      readFileSync(`${root}/distribution/containers/base-images.json`, "utf8"),
    ),
  });
  const line = args.join(" ");
  assert.match(line, /^build -f \S+ -t quiltor-gates --build-arg /, "the default tag");
  assert.match(line, /--build-arg UBUNTU_IMAGE=ubuntu:24\.04@sha256:[0-9a-f]{64} /);
  assert.match(line, /--build-arg NODE_IMAGE=node:[\d.]+-bookworm-slim@sha256:[0-9a-f]{64} /);
  assert.doesNotMatch(line, /--platform/);
  for (const k of [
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

test("gate prints no build line with a base image that is not pinned as expected", () => {
  const read = (f) => readFileSync(`${root}/${f}`, "utf8");
  const digest = `@sha256:${"a".repeat(64)}`;
  const build = (baseImages, node = "22.23.2") =>
    buildArgs({
      toolchains: {
        ...JSON.parse(read("distribution/toolchains.json")),
        releaseToolchains: { node, python: "3.12.10" },
      },
      rustToolchain: read("rust-toolchain.toml"),
      packageJson: JSON.parse(read("package.json")),
      baseImages,
    });
  const ubuntu = `ubuntu:24.04${digest}`;
  const nodeImage = `node:22.23.2-bookworm-slim${digest}`;
  const images = (u, n) => ({ webRuntime: { reference: u }, nodeBuild: { reference: n } });
  assert.ok(build(images(ubuntu, nodeImage)).includes(`NODE_IMAGE=${nodeImage}`));
  for (const bad of [
    undefined,
    "ubuntu:24.04",
    `ubuntu:22.04${digest}`,
    `debian:24.04${digest}`,
    `evil/ubuntu:24.04${digest}`,
    `ubuntu:24.04@sha256:${"a".repeat(63)}`,
    `${ubuntu}; id`,
    `${ubuntu}@x`,
  ]) {
    assert.throws(() => build(images(bad, nodeImage)), /UBUNTU_IMAGE could not be read/, bad);
  }
  assert.throws(() => build(undefined), /UBUNTU_IMAGE could not be read/);
  for (const bad of [
    undefined,
    "node:22.23.2-bookworm-slim",
    `node:22.23.2-bookworm${digest}`,
    `node:22.23.2-alpine${digest}`,
    `${nodeImage} --push`,
  ]) {
    assert.throws(() => build(images(ubuntu, bad)), /NODE_IMAGE could not be read/, bad);
  }
  // The pinned image and toolchains.json must name the same Node.
  assert.throws(
    () => build(images(ubuntu, nodeImage), "22.23.3"),
    /base-images\.json pins Node 22\.23\.2, .*toolchains\.json names 22\.23\.3/,
  );
  // Both files agree, but on something that is no version: the line is pasted into a shell.
  for (const odd of ["22.23.2 $(id)", "22.23.2; touch /tmp/x; echo ", undefined, ""]) {
    assert.throws(
      () => build(images(ubuntu, `node:${odd}-bookworm-slim${digest}`), odd ?? null),
      /NODE_IMAGE \(its version\) could not be read/,
      `version ${odd}`,
    );
  }
});

test("gate --amd64 builds and runs a separate linux/amd64 image with its own node_modules", () => {
  assert.equal(parseArgs(["--amd64", "--", "true"]).amd64, true);
  const read = (f) => readFileSync(`${root}/${f}`, "utf8");
  const build = buildArgs({
    toolchains: JSON.parse(read("distribution/toolchains.json")),
    rustToolchain: read("rust-toolchain.toml"),
    packageJson: JSON.parse(read("package.json")),
    baseImages: JSON.parse(read("distribution/containers/base-images.json")),
    amd64: true,
  }).join(" ");
  assert.match(build, /^build --platform linux\/amd64 .*-t quiltor-gates:amd64 /);
  const plan = planArgs({
    hostRoot: "/h/repo",
    workTreeHost: "/h/repo/.claude/worktrees/w1",
    limits: { cpus: 2, memory: "4g", maxRuns: 2 },
    hash: variantFor(true).nmKey("abc"),
    pid: 7,
    processStart: () => "1",
    env: {},
    amd64: true,
  });
  for (const args of [plan.run, plan.populate]) {
    assert.match(args.join(" "), /--platform linux\/amd64 .*quiltor-gates:amd64 sleep infinity$/);
  }
  assert.match(plan.run.join(" "), /volume-subpath=abc-amd64\/node_modules/);
  assert.equal(variantFor(false).nmKey("abc"), "abc");
});

test("gate writes log lines in the gates.sh format", () => {
  assert.equal(
    logLine("start", {
      sha: "abc",
      dirty: 0,
      time: "2026-12-07 10:00:00",
      pid: 7,
      cmd: "npm run check",
    }),
    `SHA abc dirty=0 start 2026-12-07 10:00:00 ${stopHint(7)} cmd: npm run check`,
  );
  assert.equal(
    logLine("end", { sha: "abc", dirty: 1, time: "t", exit: 2 }),
    "SHA abc dirty=1 end t exit 2",
  );
});

test("gate: the image line names the image of the container, and says what it could not learn", async () => {
  const ok = (stdout) => ({ status: 0, stdout });
  const asked = [];
  const platformOf = (id) => {
    asked.push(id);
    return ok("linux/amd64\n");
  };
  assert.equal(
    await imageLine("quiltor-gates:amd64", ok("sha256:abc\n"), platformOf),
    "image quiltor-gates:amd64 sha256:abc linux/amd64",
  );
  assert.deepEqual(asked, ["sha256:abc"], "the platform is that of the id, not of the tag");
  assert.equal(
    await imageLine("quiltor-gates", { status: 1, stdout: "" }, () =>
      assert.fail("no id to ask for"),
    ),
    "image quiltor-gates id unknown platform unknown",
  );
  assert.equal(
    await imageLine("quiltor-gates", ok("sha256:abc"), () => ({ status: null, error: {} })),
    "image quiltor-gates sha256:abc platform unknown",
  );
});

// ---- the time limit and the waiting message (T-511) ----

const timeout = { status: null, error: Object.assign(new Error("x"), { code: "ETIMEDOUT" }) };
const MIN = 60_000;

test("gate parses --max-minutes and refuses a limit that is none", () => {
  assert.equal(parseArgs(["--max-minutes", "90", "--", "x"]).maxMinutes, 90);
  for (const bad of ["0", "-1", "soon", "Infinity", "--log"]) {
    assert.throws(() => parseArgs(["--max-minutes", bad, "--", "x"]), /--max-minutes needs/, bad);
  }
});

test("gate: the time limit counts from the place, not from the waiting", async () => {
  const { state, docker } = fakeDocker({
    running: [{ id: "a", created: "t001", pid: "1" }],
    tick: 30 * MIN,
    onSleep(s) {
      if (s.sleeps === 4) s.containers = s.containers.filter((c) => c.id !== "a");
    },
  });
  const seen = await inPlace({
    max: 1,
    minutes: 45,
    docker,
    work(_id, clock) {
      const first = [clock.left(), clock.expired()];
      state.time += 50 * MIN;
      // 0 would mean "no limit" to the timer of a docker call.
      return [...first, clock.left(), clock.expired()];
    },
  });
  assert.equal(state.sleeps, 4, "it waited two hours first");
  assert.deepEqual(seen, [45 * MIN, false, 1, true]);
});

test("gate: a run over the time limit removes its own container and no other", async () => {
  const { state, docker } = fakeDocker({ running: [{ id: "a", created: "t001", pid: "1" }] });
  let mine;
  const r = await inPlace({
    max: 2,
    minutes: 45,
    docker,
    work(id) {
      mine = id;
      return timeout;
    },
  });
  assert.deepEqual(state.held, [mine]);
  assert.deepEqual(state.removed, [mine]);
  assert.deepEqual(
    state.containers.map((c) => c.id),
    ["a"],
  );
  assert.equal(outcome(r, 45).code, EXIT_TIME_LIMIT);
  // The place is given back when the work throws, too.
  await assert.rejects(
    () =>
      inPlace({
        max: 2,
        minutes: 45,
        docker,
        work() {
          throw new Error("boom");
        },
      }),
    /boom/,
  );
  assert.deepEqual(
    state.containers.map((c) => c.id),
    ["a"],
  );
});

test("gate: a stopped run cannot be taken for a result", () => {
  // Not an exit code gate.mjs or Python's unittest (5: no test ran) uses.
  assert.ok(![0, 1, 2, 3, 4, 5, EXIT_LOCK_HELD, 124, 130, 137].includes(EXIT_TIME_LIMIT));
  const { code, note } = outcome(timeout, 45);
  assert.equal(
    logLine("end", { sha: "abc", dirty: 0, time: "t", exit: code, note }),
    `SHA abc dirty=0 end t exit ${EXIT_TIME_LIMIT} -- stopped after 45 min, this is NOT a result`,
  );
  // Anything else is the command's own end.
  assert.deepEqual(outcome({ status: 0 }, 45), { code: 0, note: null });
  assert.deepEqual(outcome({ status: 7 }, 45), { code: 7, note: null });
});

test("gate: filling node_modules ends with the time limit as well", async () => {
  let looks = 0;
  const { state, io } = fakePopulate({
    script: [EXIT_LOCK_HELD],
    owner: () => "alive0000001",
    running: () => true,
  });
  io.expired = () => looks++ === 3;
  assert.equal(outcome(await populateUntilDone(io), 45).code, EXIT_TIME_LIMIT);
  assert.equal(state.sleeps, 3);
  assert.deepEqual(state.cleared, []);
});

test("gate: a waiting run names who holds the places, again every 10 minutes", async () => {
  const start = Date.parse("2026-12-07T18:00:00Z");
  const { state, docker } = fakeDocker({
    running: [
      {
        id: "a",
        created: "2026-12-07T17:00:00Z",
        pid: "11",
        heldSince: start - 3 * MIN,
        worktree: "dev-1",
        command: "npm run check",
      },
      // Admitted by a gate.mjs without these labels: only its container's start is known.
      { id: "b", created: "2026-12-07T17:30:00Z", pid: "22", heldSince: null, worktree: NO_VALUE },
    ],
    tick: MIN,
    onSleep(s) {
      if (s.sleeps === 20) s.containers = s.containers.filter((c) => c.id !== "a");
    },
  });
  state.time = start;
  docker.start = () => {
    state.containers.push({ id: "me", created: "2026-12-07T18:00:00Z", pid: "33" });
    return "me";
  };
  await takePlace({ max: 2, docker });
  assert.equal(state.said.length, 2, "after 0 and 10 minutes; it goes at 20");
  assert.match(state.said[0], /2 run\(s\) ahead/);
  assert.match(state.said[0], /dev-1, pid 11, since .*\(3 min\): npm run check/);
  assert.match(state.said[0], /unknown, pid 22, queued since .*\(30 min\): unknown/);
  assert.match(state.said[1], /\(13 min\)/);
});

test("gate: the waiting message lists the holders, not the runs that wait as well", () => {
  const entry = (id) => ({ id, created: "x", pid: id, heldSince: 0, worktree: id, command: "c" });
  const text = waitingMessage({
    order: ["h1", "h2", "w1", "me"].map(entry),
    id: "me",
    max: 2,
    now: 0,
  });
  assert.match(text, /3 run\(s\) ahead, 2 place\(s\)/);
  assert.match(text, /h1, pid h1[\s\S]*h2, pid h2/);
  assert.doesNotMatch(text, /w1/);
});

test("gate: no value of an environment variable gets into a label", () => {
  const env = { TOKEN: "s3cr3tvalue", SHORT: "abc", EMPTY: "" };
  const label = (...c) => commandLabel(c, env);
  assert.equal(label("npm", "run", "check"), "npm run check");
  assert.equal(
    label("npx", "vitest", "run", "packages/client/src/a.test.ts"),
    "npx vitest run packages/client/src/a.test.ts",
  );
  assert.equal(label("env", "TOKEN=typed", "npm"), "env ... npm");
  assert.equal(label("bash", "-c", "TOKEN='typed' npm test"), "bash -c ...");
  assert.equal(label("x", "--token", "s3cr3tvalue"), "x --token ...");
  assert.equal(label("x", "https://u:s3cr3tvalue@host/"), "x ...");
  assert.equal(label("x", "abc"), "x ...");
  // The shell splits a value at white space: -u tim:secret from CURL_ARGS="-u tim:secret".
  assert.equal(
    commandLabel(["curl", "-u", "tim:secret", "pw"], { CURL_ARGS: "-u tim:secret", P: "pw " }),
    "curl ... ... ...",
  );
  assert.equal(label(...Array(60).fill("word")).length, 120);
  // Through to the arguments of both containers.
  const plan = planArgs({
    hostRoot: winRoot,
    workTreeHost: w1,
    limits,
    hash: "abc",
    pid: 1,
    processStart: () => "5",
    command: ["x", "--token", "s3cr3tvalue"],
    env,
  });
  assert.ok(plan.run.includes("quiltor.gates.command=x --token ..."));
  for (const args of [plan.run, plan.populate]) {
    assert.ok(args.includes("quiltor.gates.worktree=w1"), args.join(" "));
    assert.doesNotMatch(args.join(" "), /s3cr3tvalue/);
  }
  // "|" separates the fields of INSPECT_FORMAT.
  assert.equal(worktreeLabel("/r", "/r/.claude/worktrees/a|b"), "a_b");
});

test("gate: the place's start is read back from the container's name", () => {
  const id = "f".repeat(64);
  const line = `${id}|2026-12-07T18:00:05Z|1|5|/${placeName(id, 1765130405123)}|dev-4|x`;
  assert.equal(parseInspect(line)[0].heldSince, 1765130405123);
});

test("gate: without an answer from Docker a place stays taken and nothing is removed (F-496-8)", async () => {
  const line = (id, pid) => `${id}|2026-12-07T18:00:05Z|${pid}|5|/n|w|c\n`;
  const ps = { status: 0, stdout: "aaa\nbbb\n" };
  const never = () => assert.fail("inspect must not be asked");
  assert.equal(await placesFrom(timeout, never), null);
  assert.equal(await placesFrom({ status: 1, stdout: "" }, never), null);
  assert.deepEqual(await placesFrom({ status: 0, stdout: "" }, never), []);
  // An inspect that was cut off: pid 30132 became 301, which would look dead.
  const cut = await placesFrom(ps, () => ({ ...timeout, stdout: "aaa|2026-12-07T18:00:05Z|301" }));
  assert.deepEqual(
    cut.map((e) => [e.id, e.pid, e.unknown]),
    [
      ["aaa", undefined, true],
      ["bbb", undefined, true],
    ],
  );
  assert.ok(cut.every((e) => holderAlive(e, fakeSys({}))));
  // A container that ended between the two calls is missing from a complete answer.
  const partly = await placesFrom(ps, () => ({ status: 1, stdout: line("bbb", 7) }));
  assert.deepEqual(
    partly.map((e) => [e.id, e.unknown ?? false]),
    [
      ["aaa", true],
      ["bbb", false],
    ],
  );
});

test("gate: a run takes no place while Docker is silent or its own place is unknown", async () => {
  const answers = [null, null, "unknown", "known"];
  const { state, docker } = fakeDocker({ running: [{ id: "a", created: "t001", pid: "dead" }] });
  docker.alive = () => assert.fail("nothing is known about a");
  docker.list = () => {
    const now = answers[Math.min(state.sleeps, answers.length - 1)];
    if (now === null) return null;
    return now === "known"
      ? [{ id: "c100", created: "t100", pid: "me" }]
      : [{ id: "c100", created: "", unknown: true }];
  };
  assert.equal(await takePlace({ max: 2, docker }), "c100");
  assert.equal(state.sleeps, 3);
  assert.deepEqual(state.removed, []);
  assert.match(state.said[0], /Docker does not say/);
});

test("gate without Docker says so and does not run the command locally", (t) => {
  const msg = dockerMissingMessage("error during connect");
  assert.match(msg, /Docker is not reachable, nothing was run/);
  assert.match(msg, /no local fallback/);
  assert.match(msg, /error during connect/);

  // Called from a worktree, never from the checkout the test runs in: from a main checkout
  // (a normal clone, CI) gate.mjs refuses with exit 2 before Docker is asked (F-496-4, F-496-10).
  // So the caller is a worktree of a scratch repository, under its .claude/worktrees.
  const base = mkdtempSync(join(tmpdir(), "gate-nodocker-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const env = withoutGit();
  const repo = join(base, "repo");
  const wt = join(repo, ".claude", "worktrees", "w");
  const git = (cwd, ...args) => {
    const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      cwd,
      encoding: "utf8",
      env,
    });
    assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  };
  mkdirSync(repo);
  git(repo, "init", "-q");
  git(repo, "commit", "-q", "--allow-empty", "-m", "scratch");
  git(repo, "worktree", "add", "-q", wt);

  // Docker unreachable: the script must stop with exit 4 before running anything.
  const r = spawnSync(
    process.execPath,
    [script, "--", "node", "-e", "require('fs').writeFileSync('SHOULD_NOT_EXIST','x')"],
    {
      cwd: wt,
      encoding: "utf8",
      env: { ...env, DOCKER_HOST: "tcp://127.0.0.1:1" },
    },
  );
  assert.equal(r.status, 4, r.stderr);
  assert.match(r.stderr, /Docker is not reachable/);
  assert.ok(!existsSync(join(wt, "SHOULD_NOT_EXIST")));
});

test("gate takes an empty server version for an unreachable Docker", () => {
  assert.equal(dockerUnreachable({ status: 0, stdout: "29.1.0\n", stderr: "" }), null);
  assert.match(
    dockerUnreachable({ status: 0, stdout: "\n", stderr: "Cannot connect" }),
    /Cannot connect/,
  );
  assert.equal(dockerUnreachable({ status: 0, stdout: "", stderr: "" }), "no server version");
  assert.match(
    dockerUnreachable({ status: 1, stdout: "", stderr: "error during connect" }),
    /connect/,
  );
  assert.match(dockerUnreachable({ error: new Error("spawn docker ENOENT") }), /ENOENT/);
  assert.match(dockerUnreachable(timeout), /no answer within 5 min/);
});

test("gate exits 2 on a usage error", () => {
  const r = spawnSync(process.execPath, [script], { cwd: root, encoding: "utf8" });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage/);
});

test("gate asks Docker with a limit of 5 minutes", () => {
  const seen = [];
  ask(["info"], (...call) => seen.push(call));
  assert.deepEqual(seen, [["docker", ["info"], { timeout: 5 * MIN, killSignal: "SIGKILL" }]]);
});

test("gate: a run whose own container is gone ends instead of waiting forever (F-511-2)", async () => {
  const { state, docker } = fakeDocker({
    running: [{ id: "a", created: "t001", pid: "1" }],
    onSleep(s) {
      if (s.sleeps > 9) assert.fail("still waiting");
      if (s.sleeps === 2) s.containers = s.containers.filter((c) => c.id === "a");
    },
  });
  const r = await inPlace({
    max: 1,
    minutes: 45,
    docker,
    work: () => assert.fail("no place, no work"),
  });
  const { code, note } = outcome(r, 45);
  assert.equal(code, EXIT_PLACE_LOST);
  assert.match(note, /container is gone.*did not run.*NOT a result/);
  assert.deepEqual([state.held, state.removed], [[], []], "nothing held, removed or restarted");
  assert.deepEqual(
    state.containers.map((c) => c.id),
    ["a"],
  );
  assert.ok(![0, 1, 2, 3, 4, 5, EXIT_LOCK_HELD, EXIT_TIME_LIMIT, 130, 137].includes(code));
});

// runGate with everything around it injected (F-511-3). `results` are the two long docker calls
// (npm ci, the command), `trees` what each `git status --porcelain` prints.
async function gateRun(
  t,
  { args = [], results = [{ status: 0 }, { status: 0 }], trees = [""], lost, filled = false },
) {
  const dir = mkdtempSync(join(tmpdir(), "gate-flow-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const seen = { calls: [], out: [], err: [], places: [] };
  let looks = 0;
  const io = {
    git: (a) => (a[0] === "status" ? trees[Math.min(looks++, trees.length - 1)] : "abcdef0123"),
    docker(a, options) {
      const at = a.indexOf(RECORD_SCRIPT);
      assert.deepEqual(
        a.slice(at - 2, at + 3),
        ["sh", "-c", RECORD_SCRIPT, "record", RECORD_FILE],
        "both long calls record their exit code",
      );
      seen.calls.push({ command: a.at(-1), args: a, options });
      // A file descriptor only with --log; without it the command writes to the terminal.
      const out = options.stdio[1];
      if (typeof out === "number") writeFileSync(out, "output without newline");
      const { vanish, said: _said, ...result } = results[seen.calls.length - 1];
      // Docker restarts or someone runs `docker rm`: the own container goes under the command.
      if (vanish) seen.places.at(-1).state.containers = [];
      return result;
    },
    // What the command itself recorded: `said`, by default what the docker call ended with; null
    // for no record. A container that is gone says nothing.
    ask(a) {
      assert.deepEqual([a[0], ...a.slice(2)], ["exec", "cat", RECORD_FILE], "nothing else to ask");
      const { status, vanish, said = status } = results[seen.calls.length - 1];
      return vanish || said === null
        ? { status: 1, stdout: "" }
        : { status: 0, stdout: `${said}\n` };
    },
    image: (_id, tag) => `image ${tag}`,
    filled: () => filled,
    onStop: () => {},
    place(startArgs) {
      const { state, docker } = fakeDocker({ running: [] });
      seen.places.push({ startArgs, state });
      if (lost) docker.list = () => [];
      return docker;
    },
    out: (text) => seen.out.push(text),
    err: (text) => seen.err.push(text),
  };
  const opts = parseArgs(args.map((a) => (a === "DIR" ? dir : a)).concat("--", "the-command"));
  const code = await runGate(
    {
      opts,
      limits: { ...limits, maxMinutes: 45 },
      plan: { populate: ["populate"], run: ["run"] },
      hash: "h1",
      containerCwd: "/repo/w",
      workTree: "/repo/w",
    },
    io,
  );
  const log = existsSync(join(dir, "n-abcdef01.log"))
    ? readFileSync(join(dir, "n-abcdef01.log"), "utf8").trimEnd().split("\n")
    : null;
  return { code, log, ...seen };
}

test("gate: npm ci and the command both run under the limit, --max-minutes included", async (t) => {
  for (const [args, minutes] of [
    [[], 45],
    [["--max-minutes", "90"], 90],
  ]) {
    const { calls, code } = await gateRun(t, { args });
    assert.equal(code, 0);
    assert.deepEqual(
      calls.map((c) => [c.command, c.options.timeout, c.options.killSignal]),
      [
        ["h1", minutes * MIN, "SIGKILL"],
        ["the-command", minutes * MIN, "SIGKILL"],
      ],
    );
  }
});

test("gate: a command's own exit code goes through, and a changed tree makes the log invalid", async (t) => {
  const results = [{ status: 0 }, { status: 7 }];
  assert.equal((await gateRun(t, { results })).code, 7);
  const clean = await gateRun(t, { args: ["--log", "DIR", "n"], results });
  assert.equal(clean.code, 7);
  assert.match(clean.log.at(-1), /^SHA abcdef0123 dirty=0 end .* exit 7$/);
  assert.equal(clean.log.at(-2), "output without newline");
  assert.equal(clean.log[1], "image quiltor-gates", "right after the start line");
  assert.deepEqual(clean.err, []);
  const dirty = await gateRun(t, { args: ["--log", "DIR", "n"], trees: ["", " M a"] });
  assert.equal(dirty.code, EXIT_INVALID);
  assert.match(dirty.out.at(-1), /INVALID.*0 -> 1/);
});

test("gate: a stopped run says so in the output and the log and names what it left (F-511-1)", async (t) => {
  for (const args of [[], ["--log", "DIR", "n"]]) {
    const r = await gateRun(t, {
      args,
      results: [{ status: 0 }, timeout],
      trees: ["?? mine", " M tools/x.json\n?? mine"],
    });
    assert.equal(r.code, EXIT_TIME_LIMIT);
    const said = r.err.join("\n");
    assert.match(said, /stopped after 45 min, this is NOT a result/);
    assert.match(said, /Nothing was restored; changed files now:\n {3}M tools\/x\.json\n/);
    assert.match(said, /\?\? mine {3}\(listed before the run, too\)$/);
    if (args.length) assert.match(r.log.at(-1), /exit 97 -- stopped after 45 min.*NOT a result$/);
    // Own containers only, and no second try.
    assert.equal(r.calls.length, 2);
    assert.ok(r.places.every((p) => p.state.removed.length === 1));
  }
  const left = (await gateRun(t, { results: [{ status: 0 }, timeout] })).err.join("\n");
  assert.match(left, /the worktree has no changed files/);
});

test("gate: a limit or a failure while node_modules are filled keeps the command from running", async (t) => {
  const args = ["--log", "DIR", "n"];
  const slow = await gateRun(t, { args, results: [timeout] });
  assert.equal(slow.code, EXIT_TIME_LIMIT);
  assert.match(slow.log.at(-1), /NOT a result$/);
  const red = await gateRun(t, { args, results: [{ status: 1 }] });
  assert.equal(red.code, 1);
  assert.match(red.log.at(-1), /exit 1 -- npm ci .*the command did not run$/);
  const lost = await gateRun(t, { args, lost: true });
  assert.equal(lost.code, EXIT_PLACE_LOST);
  assert.match(lost.log.at(-1), /exit 98 -- .*NOT a result$/);
  for (const r of [slow, red, lost]) {
    assert.ok(!r.calls.some((c) => c.command === "the-command"));
  }
});

test("gate: a container that goes away under the command is no result and names what is left (F-511-5)", async (t) => {
  for (const args of [[], ["--log", "DIR", "n"]]) {
    const r = await gateRun(t, {
      args,
      results: [{ status: 0 }, { status: 137, vanish: true }],
      trees: ["", " M tools/dev/gates.limits.json"],
    });
    assert.equal(r.code, EXIT_PLACE_LOST);
    const said = r.err.join("\n");
    assert.match(said, /went away while the command ran .*NOT a result/);
    assert.match(said, /changed files now:\n {3}M tools\/dev\/gates\.limits\.json$/);
    if (args.length) assert.match(r.log.at(-1), /exit 98 -- .*went away.*NOT a result$/);
  }
  // The command's own 137 while its container is still there stays its result.
  const own = await gateRun(t, {
    args: ["--log", "DIR", "n"],
    results: [{ status: 0 }, { status: 137 }],
  });
  assert.equal(own.code, 137);
  assert.match(own.log.at(-1), /exit 137$/);
  assert.deepEqual(own.err, []);
});

test("gate: complete node_modules take no place of their own (N1)", async (t) => {
  const once = await gateRun(t, { filled: true });
  assert.equal(once.code, 0);
  assert.deepEqual(
    once.calls.map((c) => c.command),
    ["the-command"],
  );
  assert.deepEqual(
    once.places.map((p) => p.startArgs),
    [["run"]],
  );
  const twice = await gateRun(t, { filled: false });
  assert.deepEqual(
    twice.calls.map((c) => c.command),
    ["h1", "the-command"],
  );
  assert.deepEqual(
    twice.places.map((p) => p.startArgs),
    [["populate"], ["run"]],
  );
});

test("gate asks for complete node_modules read-only, offline and without a place (N1)", () => {
  const a = filledArgs("h1", "img");
  assert.deepEqual(a.slice(0, 2), ["run", "--rm"]);
  assert.ok(a.includes("--pull=never"));
  assert.ok(!a.includes("-d"), "it answers by its exit code, so it runs in the foreground");
  assert.ok(a.includes("type=volume,source=quiltor-gates-nm,target=/nm,readonly"));
  assert.deepEqual(a.slice(a.indexOf("--network"), a.indexOf("--network") + 2), [
    "--network",
    "none",
  ]);
  assert.ok(!a.some((x) => x.includes(RUN_LABEL)), "it holds no place");
  assert.deepEqual(a.slice(a.indexOf("img")), ["img", "test", "-e", "/nm/h1/.complete"]);
});

test("gate: both places of a run share the one remembering look at holders (D-624)", () => {
  const a = realIo.place(["run", "a"]);
  const b = realIo.place(["run", "b"]);
  assert.equal(a.alive, hostAlive);
  assert.equal(b.alive, hostAlive);
});

test("gate: a remembered holder vouches only for itself, not for another start under its pid (D-624)", () => {
  const sys = countingSys({ 11: "s11" });
  const alive = rememberingAlive(sys, () => 0);
  assert.equal(alive({ pid: "11", started: "s11" }), true);
  // A dead run whose pid the live one got: judged by a fresh look, not by the memory.
  assert.equal(alive({ pid: "11", started: "earlier" }), false);
  assert.equal(sys.read.length, 2);
});

// A host that counts what costs a PowerShell on Windows; `procs` as for fakeSys.
function countingSys(procs, options) {
  const sys = fakeSys(procs, options);
  const read = [];
  return {
    read,
    kill: sys.kill,
    processStart(pid) {
      read.push(pid);
      return sys.processStart(pid);
    },
  };
}

test("gate: a waiting run reads a living holder's start every 5 minutes, not at every look (D-624)", async () => {
  assert.ok(LOOK_SECONDS >= 10, "every look costs two docker calls");
  const sys = countingSys({ 11: "s11", 22: "s22" });
  const looks = (20 * 60) / LOOK_SECONDS;
  const { state, docker } = fakeDocker({
    running: [
      { id: "a", created: "t001", pid: "11", started: "s11" },
      { id: "b", created: "t002", pid: "22", started: "s22" },
    ],
    tick: LOOK_SECONDS * 1000,
    onSleep(s) {
      if (s.sleeps === looks) s.containers = s.containers.filter((c) => c.id !== "a");
    },
  });
  docker.alive = rememberingAlive(sys, docker.now);
  await takePlace({ max: 2, docker });
  assert.equal(state.sleeps, looks, "it waited 20 minutes");
  // At 0, 5, 10 and 15 minutes; at 20 a has ended and only b is read again.
  assert.equal(sys.read.filter((pid) => pid === 11).length, 4);
  assert.equal(sys.read.filter((pid) => pid === 22).length, 5);
  assert.deepEqual(state.removed, []);
});

test("gate: a reused pid holds no place for good, and only a fresh look finds a holder dead (D-624)", () => {
  let time = 0;
  const procs = { 11: "s11" };
  const sys = countingSys(procs);
  const alive = rememberingAlive(sys, () => time);
  const holder = { pid: "11", started: "s11" };
  assert.equal(alive(holder), true);
  // Windows gives the pid to another process: believed for a while, not for good.
  procs[11] = "later";
  time = BELIEVE_MINUTES * MIN - 1;
  assert.equal(alive(holder), true);
  time = BELIEVE_MINUTES * MIN;
  assert.equal(alive(holder), false);
  assert.equal(sys.read.length, 2, "the verdict came from a fresh start time");
  // "Dead" is not remembered: every such verdict is read again.
  assert.equal(alive(holder), false);
  assert.equal(sys.read.length, 3);
  // Another holder with the same pid is not taken for the first one.
  assert.equal(alive({ pid: "11", started: "later" }), true);
  // A pid that is gone is noticed at once.
  delete procs[11];
  assert.equal(alive({ pid: "11", started: "later" }), false);
});

test("gate: what cannot be signalled or read stays alive when remembered, too (F-496-7, F-496-8)", () => {
  let time = 0;
  const foreign = rememberingAlive(countingSys({}, { eperm: [4] }), () => time);
  const unreadable = rememberingAlive(countingSys({ 5: START_UNREADABLE }), () => time);
  const unlabelled = rememberingAlive(countingSys({}), () => time);
  for (time of [0, 1000, 2 * BELIEVE_MINUTES * MIN]) {
    assert.equal(foreign({ pid: "4", started: "s" }), true);
    assert.equal(unreadable({ pid: "5", started: "s" }), true);
    assert.equal(unlabelled({ pid: NO_VALUE, started: NO_VALUE }), true);
    assert.equal(unlabelled({ id: "x", created: "", pid: undefined, unknown: true }), true);
  }
});

// A `docker` that keeps its containers in a folder, for gate.mjs started as a process of its
// own. `docker exec` runs what it is given, FAKE_COMMAND as "the-command". Node does not start a script as a program on
// Windows without a shell, so this runs on Linux and macOS (CI and the gate container).
const FAKE_DOCKER = `#!/usr/bin/env node
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const dir = process.env.FAKE_DOCKER_DIR;
const a = process.argv.slice(2);
const file = (id) => path.join(dir, id + ".json");
const all = () => fs.readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")));
const label = (c, k) => { const l = c.args.find((x) => x.startsWith(k + "=")); return l ? l.slice(k.length + 1) : "<no value>"; };
const RECORD = "${RECORD_FILE.replaceAll("/", "_")}";
const name = (c) => { const f = path.join(dir, c.id + ".name"); return fs.existsSync(f) ? fs.readFileSync(f, "utf8") : c.name; };
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
// Holds the call until the test or the command has got that far.
const waitFor = (there) => { for (const end = Date.now() + ${HUNG_MS}; !there() && fs.existsSync(dir) && Date.now() < end; ) sleep(10); };
const waitForFile = (f) => { if (f) waitFor(() => fs.existsSync(f)); };
fs.appendFileSync(path.join(dir, "calls.log"), a.join(" ") + "\\n");
if (a[0] === "info") { console.log("29.0.0"); process.exit(0); }
if (a[0] === "run" && a[1] === "--rm") process.exit(process.env.FAKE_FILLED === "no" ? 1 : 0);
if (a[0] === "run") {
  const id = require("node:crypto").randomBytes(32).toString("hex");
  fs.writeFileSync(file(id), JSON.stringify({ id, args: a, name: "/start", created: new Date().toISOString() }));
  // The container is there before its id is told.
  waitForFile(process.env.FAKE_START_AFTER);
  console.log(id);
  process.exit(0);
}
if (a[0] === "ps") { console.log(all().map((c) => c.id).join("\\n")); process.exit(0); }
if (a[0] === "inspect" && a[2] === "{{.Image}}") { console.log("id-of-" + JSON.parse(fs.readFileSync(file(a[3]), "utf8")).args.at(-3)); process.exit(0); }
if (a[0] === "image") { console.log("platform-of-" + a.at(-1)); process.exit(0); }
if (a[0] === "inspect" && a[2] === "{{.State.Running}}") {
  if (process.env.FAKE_DAEMON === "down") { console.error("Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?"); process.exit(1); }
  if (!fs.existsSync(file(a[3]))) process.exit(1);
  console.log("true");
  process.exit(0);
}
if (a[0] === "inspect") {
  for (const c of all().filter((c) => a.slice(3).includes(c.id))) {
    console.log([c.id, c.created, label(c, "quiltor.gates.pid"), label(c, "quiltor.gates.started"), name(c), label(c, "quiltor.gates.worktree"), label(c, "quiltor.gates.command")].join("|"));
  }
  process.exit(0);
}
// Beside the entry, not in it: written back, it would bring a container removed meanwhile to life.
if (a[0] === "rename") { fs.writeFileSync(path.join(dir, a[1] + ".name"), "/" + a[2]); process.exit(0); }
if (a[0] === "rm") {
  // Only the removal of a container that is there takes its time.
  if (!fs.existsSync(file(a.at(-1)))) process.exit(0);
  waitForFile(process.env.FAKE_RM_AFTER);
  fs.rmSync(file(a.at(-1)));
  // As in Docker, the command has ended when the removal is confirmed: its last act is its record.
  const last = path.join(dir, a.at(-1));
  waitFor(() => !fs.existsSync(last + ".busy") || fs.existsSync(last + RECORD));
  waitForFile(process.env.FAKE_RM_ANSWER_AFTER);
  if (process.env.FAKE_RM_SAYS) { console.error(process.env.FAKE_RM_SAYS); process.exit(1); }
  process.exit(0);
}
if (a[0] === "exec") {
  const at = a.findIndex((x) => /^[0-9a-f]{64}$/.test(x));
  const id = a[at];
  // The container's /tmp, kept beside its entry.
  const inside = (p) => (p.startsWith("/tmp/") ? path.join(dir, id + p.replaceAll("/", "_")) : p);
  const command = a.slice(at + 1).map(inside);
  if (command[0] === "sh" && command.includes("record")) fs.writeFileSync(path.join(dir, id + ".busy"), "");
  // What is run is what was asked for, in a session of its own as in a container.
  const child = require("node:child_process").spawn(command[0], command.slice(1), {
    detached: true,
    stdio: "inherit",
    env: { ...process.env, GATES_NM: path.join(dir, "nm"), HOSTNAME: id.slice(0, 12), FAKE_CONTAINER: file(id) },
  });
  // FAKE_CLIENT: the client ends with this code, whatever the command does. As the real one does
  // when a signal reaches it alone: the command goes on.
  const client = command[0] === "cat" ? undefined : process.env.FAKE_CLIENT;
  child.on("error", () => process.exit(127));
  child.on("exit", (code, signal) => process.exit(Number(client ?? code ?? 128 + os.constants.signals[signal])));
  // A command that goes on is left once it has spoken.
  if (client !== undefined && process.env.FAKE_EXEC === "sleep") {
    setInterval(() => fs.existsSync(file(id) + ".said") && process.exit(Number(client)), 10);
  }
  return;
}
process.exit(1);
`;

// The command in the fake container. FAKE_EXEC is its exit code, or "sleep": then it runs until
// its container is removed, as in Docker.
const FAKE_COMMAND = `#!/usr/bin/env node
const fs = require("node:fs");
console.log("output of the command");
const own = process.env.FAKE_CONTAINER;
fs.writeFileSync(own + ".said", "");
if (process.env.FAKE_EXEC !== "sleep") process.exit(Number(process.env.FAKE_EXEC));
for (const end = Date.now() + ${HUNG_MS}; fs.existsSync(own) && Date.now() < end; ) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
process.exit(fs.existsSync(own) ? 0 : 137);
`;

// macOS has no setsid program; the gate's image has one.
function provideSetsid(bin) {
  if (process.platform !== "darwin") return;
  writeFileSync(
    join(bin, "setsid"),
    '#!/usr/bin/perl\nuse POSIX;\nshift if $ARGV[0] eq "--";\nPOSIX::setsid();\nexec { $ARGV[0] } @ARGV;\nexit 127;\n',
    { mode: 0o755 },
  );
}

function scratchWorktree(t, prefix) {
  const base = mkdtempSync(join(tmpdir(), prefix));
  // The retries are for a failed test only, whose command may still run. Each waits 100 ms longer
  // than the one before: 35 of them are about HUNG_MS.
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 35, retryDelay: 100 }));
  const env = withoutGit();
  const repo = join(base, "repo");
  const wt = join(repo, ".claude", "worktrees", "w");
  const git = (cwd, ...args) => {
    const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      cwd,
      encoding: "utf8",
      env,
    });
    assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  };
  mkdirSync(repo);
  git(repo, "init", "-q");
  writeFileSync(join(repo, "package.json"), "{}");
  writeFileSync(join(repo, "package-lock.json"), "{}");
  writeFileSync(join(repo, ".gitignore"), "logs/\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "scratch");
  git(repo, "worktree", "add", "-q", wt);
  const bin = join(base, "bin");
  const state = join(base, "docker");
  mkdirSync(bin);
  mkdirSync(state);
  writeFileSync(join(bin, "docker"), FAKE_DOCKER, { mode: 0o755 });
  writeFileSync(join(bin, "the-command"), FAKE_COMMAND, { mode: 0o755 });
  writeFileSync(join(bin, "npm"), "#!/bin/sh\nmkdir -p node_modules\n", { mode: 0o755 });
  provideSetsid(bin);
  return { base, wt, bin, state, env };
}

// The env of a gate.mjs whose time limit of up to 1.2 s does not run out by the clock: it does when
// the command in a container that is still there has spoken. A busy machine cannot stop the run
// before that. The log is not asked: whether the output reaches it is the test's own question.
function expireOnOutput(base, state) {
  return preload(
    base,
    "expire.cjs",
    `const fs = require("node:fs");
const { join } = require("node:path");
const { setTimeout } = globalThis;
const state = ${JSON.stringify(state)};
const spoke = () => fs.readdirSync(state).some((f) =>
  f.endsWith(".json.said") && fs.existsSync(join(state, f.slice(0, -".said".length))));
globalThis.setTimeout = (fn, ms, ...rest) => {
  if (!(ms <= 0.02 * 60_000)) return setTimeout(fn, ms, ...rest);
  const waiting = setInterval(() => {
    if (!spoke()) return;
    clearInterval(waiting);
    fn(...rest);
  }, 10);
  return waiting;
};
`,
  );
}

// The env that loads `code` into gate.mjs, and into no other node process of the run.
function preload(base, name, code) {
  const file = join(base, name);
  writeFileSync(
    file,
    `if (process.argv[1] === ${JSON.stringify(script)}) {\n${code}require("node:module").syncBuiltinESMExports();\n}\n`,
  );
  return { NODE_OPTIONS: `--require ${file}` };
}

test("gate as a process: the exit code goes out, the limit and the log reach docker (F-511-6)", {
  skip: process.platform === "win32" && "a script is no program for node on Windows",
}, (t) => {
  const { base, wt, bin, state, env } = scratchWorktree(t, "gate-process-");
  const gate = (exec, args = [], extra = {}) =>
    spawnSync(process.execPath, [script, ...args, "--", "the-command"], {
      cwd: wt,
      encoding: "utf8",
      timeout: 2 * HUNG_MS,
      env: {
        ...env,
        PATH: `${bin}${path.delimiter}${env.PATH}`,
        FAKE_DOCKER_DIR: state,
        FAKE_EXEC: exec,
        ...extra,
      },
    });
  const red = gate("7");
  assert.equal(red.status, 7, red.stderr);
  // Complete node_modules: one container, the command's, and it is gone afterwards.
  const calls = readFileSync(join(state, "calls.log"), "utf8");
  assert.equal(calls.match(/^run -d/gm)?.length, 1, calls);
  assert.deepEqual(
    readdirSync(state).filter((f) => f.endsWith(".json")),
    [],
  );
  assert.equal(gate("0").status, 0);
  const logs = join(base, "repo", "logs");
  const slow = gate(
    "sleep",
    ["--log", logs, "n", "--max-minutes", "0.02"],
    expireOnOutput(base, state),
  );
  assert.equal(slow.status, 97, slow.stderr);
  const log = readFileSync(join(logs, readdirSync(logs)[0]), "utf8");
  assert.match(log, /output of the command/);
  assert.match(log, /exit 97 -- stopped after 0\.02 min, this is NOT a result/);
});

// The way from the command line to docker, for both images: the builders alone do not show that
// main() hands them the flag (F-542s3-1).
test("gate as a process: a plain and an --amd64 run ask, fill, run and log their own image", {
  skip: process.platform === "win32" && "a script is no program for node on Windows",
}, (t) => {
  for (const { flag, image, key, platform } of [
    { flag: [], image: "quiltor-gates", key: "[0-9a-f]{16}", platform: "" },
    {
      flag: ["--amd64"],
      image: "quiltor-gates:amd64",
      key: "[0-9a-f]{16}-amd64",
      platform: "--platform linux/amd64 ",
    },
  ]) {
    const { base, wt, bin, state, env } = scratchWorktree(t, "gate-image-");
    const logs = join(base, "repo", "logs");
    const r = spawnSync(
      process.execPath,
      [script, ...flag, "--log", logs, "n", "--", "the-command"],
      {
        cwd: wt,
        encoding: "utf8",
        timeout: 2 * HUNG_MS,
        env: {
          ...env,
          PATH: `${bin}${path.delimiter}${env.PATH}`,
          FAKE_DOCKER_DIR: state,
          FAKE_EXEC: "0",
          FAKE_FILLED: "no",
        },
      },
    );
    assert.equal(r.status, 0, r.stderr);
    const calls = readFileSync(join(state, "calls.log"), "utf8").split("\n");
    const runs = calls.filter((c) => c.startsWith("run "));
    assert.equal(runs.length, 3, "asks, fills, runs");
    const [asks, fills, runsIt] = runs;
    for (const c of runs) {
      assert.match(c, / --pull=never /);
      assert.equal(c.includes("--platform"), platform !== "", c);
      assert.ok(c.includes(platform), c);
    }
    assert.match(asks, new RegExp(` ${image} test -e /nm/${key}/\\.complete$`));
    assert.match(fills, new RegExp(`,target=/nm ${image} sleep infinity$`));
    assert.match(
      runsIt,
      new RegExp(`,volume-subpath=${key}/node_modules ${image} sleep infinity$`),
    );
    assert.ok(
      calls.some((c) => new RegExp(`^fi populate ${key}$`).test(c)),
      "fills the directory it runs with",
    );
    const log = readFileSync(join(logs, readdirSync(logs)[0]), "utf8").split("\n");
    assert.match(log[0], /^SHA .* start .* cmd: the-command$/);
    assert.equal(log[1], `image ${image} id-of-${image} platform-of-id-of-${image}`);
    assert.equal(log[2], "output of the command");
    assert.ok(
      calls.includes(`image inspect -f {{.Os}}/{{.Architecture}} id-of-${image}`),
      "asks the platform of the image behind the container",
    );
    const printed = spawnSync(process.execPath, [script, "--print-build", ...flag], {
      encoding: "utf8",
    });
    assert.match(
      printed.stdout,
      new RegExp(
        `^docker build ${platform}-f tools/dev/gates\\.Dockerfile -t ${image} --build-arg `,
      ),
    );
  }
});

test("gate as a process: a daemon that cannot be reached after the command means 98 (F-511-7)", {
  skip: process.platform === "win32" && "a script is no program for node on Windows",
}, (t) => {
  const { wt, bin, state, env } = scratchWorktree(t, "gate-daemon-");
  const r = spawnSync(process.execPath, [script, "--", "the-command"], {
    cwd: wt,
    encoding: "utf8",
    timeout: 2 * HUNG_MS,
    env: {
      ...env,
      PATH: `${bin}${path.delimiter}${env.PATH}`,
      FAKE_DOCKER_DIR: state,
      FAKE_EXEC: "7",
      FAKE_DAEMON: "down",
    },
  });
  assert.equal(r.status, 98, r.stderr);
  assert.match(
    readFileSync(join(state, "calls.log"), "utf8"),
    /^inspect -f \{\{\.State\.Running\}\}/m,
  );
});

// ---- signals (T-621) ----

// A gate.mjs of its own with the fake docker. `until(text)` waits for its output, `finished()` for
// its end, `stop(signal)` sends the signal and waits for the end. As a terminal does, it goes to the whole process
// group, docker calls included; with `alone` to gate.mjs only. `prepare(world)` may add programs.
function startGate(t, { args = [], holders = 0, prepare = () => {}, ...fake }) {
  const world = scratchWorktree(t, "gate-signal-");
  const { wt, bin, state, env } = world;
  prepare(world);
  // Places held by a process that lives: this one.
  const held = Array.from({ length: holders }, (_, i) => String(i).repeat(64));
  for (const id of held) {
    const labels = [
      `quiltor.gates.pid=${process.pid}`,
      `quiltor.gates.started=${processStart(process.pid)}`,
    ];
    writeFileSync(
      join(state, `${id}.json`),
      JSON.stringify({ id, args: labels, name: "/held", created: "2026-12-07T18:00:05Z" }),
    );
  }
  const child = spawn(process.execPath, [script, ...args, "--", "the-command"], {
    cwd: wt,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...env,
      PATH: `${bin}${path.delimiter}${env.PATH}`,
      FAKE_DOCKER_DIR: state,
      FAKE_EXEC: "sleep",
      ...fake,
    },
  });
  t.after(() => {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch (e) {
      // macOS answers EPERM for a group whose processes have all ended but are not collected yet.
      const gone = ["ESRCH", ...(process.platform === "darwin" ? ["EPERM"] : [])];
      if (!gone.includes(e.code)) throw e;
    }
  });
  let said = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8").on("data", (text) => (said += text));
  }
  // Not "close": a docker call that outlives gate.mjs would hold the pipes open. What gate.mjs
  // wrote is in them at its exit, and two turns of the event loop read it.
  const ended = new Promise((resolve) =>
    child.on("exit", (code) => setImmediate(() => setImmediate(resolve, { code }))),
  );
  const calls = () => {
    const file = join(state, "calls.log");
    return existsSync(file) ? readFileSync(file, "utf8") : "";
  };
  return {
    ...world,
    held,
    calls,
    said: () => said,
    containers: () =>
      readdirSync(state)
        .filter((f) => f.endsWith(".json"))
        .map((f) => f.slice(0, -5)),
    async until(text, where = () => said) {
      for (const end = Date.now() + HUNG_MS; Date.now() < end; await delay(20)) {
        if (where().includes(text)) return;
      }
      assert.fail(`no "${text}" within ${HUNG_MS / 1000} s: ${said}`);
    },
    pid: child.pid,
    signal: (signal, alone = false) => process.kill(alone ? child.pid : -child.pid, signal),
    finished() {
      const hung = { code: `still running after ${HUNG_MS / 1000} s` };
      return Promise.race([ended, delay(HUNG_MS, hung, { ref: false })]);
    },
    stop(signal, alone) {
      this.signal(signal, alone);
      return this.finished();
    },
  };
}

for (const [signal, alone] of [
  ["SIGTERM", true],
  ["SIGTERM", false],
  ["SIGINT", false],
  ["SIGHUP", false],
]) {
  const name = `${signal}${alone ? " to it alone" : ""}`;
  test(`gate as a process: a waiting run ends on ${name} and leaves the queue (T-621)`, {
    skip: process.platform === "win32" && "a script is no program for node on Windows",
  }, async (t) => {
    const run = startGate(t, { holders: places });
    await run.until("gate: waiting;");
    assert.equal(run.containers().length, places + 1, "it queues with a container of its own");
    assert.equal((await run.stop(signal, alone)).code, EXIT_STOPPED, run.said());
    assert.deepEqual(run.containers(), run.held, "its entry is gone, the holders keep theirs");
    assert.doesNotMatch(run.calls(), /^exec /m, "the command never ran");
  });

  test(`gate as a process: ${name} under the command removes the container (T-621)`, {
    skip: process.platform === "win32" && "a script is no program for node on Windows",
  }, async (t) => {
    const run = startGate(t, { holders: places - 1 });
    await run.until("output of the command");
    assert.equal(run.containers().length, places);
    assert.equal((await run.stop(signal, alone)).code, EXIT_STOPPED, run.said());
    assert.deepEqual(run.containers(), run.held);
  });
}

test("gate as a process: a signal while docker run is under way waits for its container (T-621)", {
  skip: process.platform === "win32" && "a script is no program for node on Windows",
}, async (t) => {
  const run = startGate(t, {
    prepare: ({ base, env }) => (env.FAKE_START_AFTER = join(base, "tell-id")),
  });
  await run.until(".json", () => readdirSync(run.state).join());
  run.signal("SIGINT");
  // `docker run` answers only after gate.mjs has taken the signal.
  await run.until("stops when Docker has removed the container");
  writeFileSync(join(run.base, "tell-id"), "");
  assert.equal((await run.finished()).code, EXIT_STOPPED, run.said());
  assert.match(run.calls(), /^rm -f [0-9a-f]{64}$/m);
  assert.deepEqual(run.containers(), []);
});

// The first `docker rm`, the stop handler's, answers only when the docker call of the command has
// ended in gate.mjs and no other docker call is under way. A run that goes on after its command has
// one until it exits, so it never gets that far.
function answerRemovalLast({ base, env }) {
  const settled = join(base, "settled");
  env.FAKE_RM_ANSWER_AFTER = settled;
  Object.assign(
    env,
    preload(
      base,
      "settled.cjs",
      `const children = require("node:child_process");
const { spawn } = children;
const busy = new Set();
let removal = null;
const look = () =>
  busy.size === 0 ? require("node:fs").writeFileSync(${JSON.stringify(settled)}, "") : setTimeout(look, 5);
children.spawn = (cmd, args, options) => {
  const child = spawn(cmd, args, options);
  if (cmd !== "docker") return child;
  if (args[0] === "rm" && !removal) return (removal = child);
  busy.add(child);
  child.on("close", () => {
    busy.delete(child);
    if (args[0] === "exec" && args.includes("record")) setImmediate(look);
  });
  return child;
};
`,
    ),
  );
}

test("gate as a process: a command that ends with its container does not end the run first (T-621)", {
  skip: process.platform === "win32" && "a script is no program for node on Windows",
}, async (t) => {
  // `docker rm` answers when gate.mjs has nothing more to do about the command that ended: without
  // care that is a lost place.
  const run = startGate(t, { prepare: answerRemovalLast });
  await run.until("output of the command");
  assert.equal((await run.stop("SIGTERM")).code, EXIT_STOPPED, run.said());
  assert.doesNotMatch(run.said(), /went away/);
});

test("gate as a process: a run stopped by a signal says in its log that it is no result (T-621)", {
  skip: process.platform === "win32" && "a script is no program for node on Windows",
}, async (t) => {
  const logs = mkdtempSync(join(tmpdir(), "gate-signal-logs-"));
  t.after(() => rmSync(logs, { recursive: true, force: true }));
  const log = () =>
    readdirSync(logs)
      .map((f) => readFileSync(join(logs, f), "utf8"))
      .join("");
  const up = startGate(t, { args: ["--log", logs, "up"] });
  await up.until("output of the command", log);
  writeFileSync(join(up.wt, "left"), "");
  await up.stop("SIGTERM");
  assert.match(log(), / exit 130 -- stopped by SIGTERM, this is NOT a result\n$/);
  assert.match(up.said(), /changed files now:\n {2}\?\? left/);
  rmSync(logs, { recursive: true, force: true });
  const waiting = startGate(t, { args: ["--log", logs, "waiting"], holders: places });
  await waiting.until("gate: waiting;");
  await waiting.stop("SIGTERM");
  assert.doesNotMatch(waiting.said(), /changed files/, "its command changed nothing");
  assert.match(
    log(),
    / exit 130 -- stopped by SIGTERM, the command did not run, .*NOT a result\n$/,
  );
});

// The removal waits for `release()`; `taken(n)` waits until gate.mjs has received n signals.
function heldRemoval(t) {
  const run = startGate(t, {
    prepare({ base, env }) {
      env.FAKE_RM_AFTER = join(base, "remove");
      const seen = join(base, "signals");
      Object.assign(
        env,
        preload(
          base,
          "signals.cjs",
          `process.on("SIGINT", () => require("node:fs").appendFileSync(${JSON.stringify(seen)}, "got\\n"));\n`,
        ),
      );
    },
  });
  const seen = join(run.base, "signals");
  return Object.assign(run, {
    taken: (n) =>
      run.until("got\n".repeat(n), () => (existsSync(seen) ? readFileSync(seen, "utf8") : "")),
    release: () => writeFileSync(join(run.base, "remove"), ""),
  });
}

test("gate as a process: a second signal does not cut off the removal of the container (T-621)", {
  skip: process.platform === "win32" && "a script is no program for node on Windows",
}, async (t) => {
  const run = heldRemoval(t);
  await run.until("output of the command");
  run.signal("SIGINT");
  await run.taken(1);
  run.signal("SIGINT");
  await run.taken(2);
  run.release();
  assert.equal((await run.finished()).code, EXIT_STOPPED, run.said());
  assert.deepEqual(run.containers(), []);
  const told = run.said().match(/SIGINT; stops when Docker has removed the container/g);
  assert.equal(told?.length, 1, run.said());
});

test("gate as a process: a second signal does not reach a docker rm that runs (F-621s1-2)", {
  skip: process.platform === "win32" && "a script is no program for node on Windows",
}, async (t) => {
  const run = heldRemoval(t);
  await run.until("output of the command");
  run.signal("SIGINT");
  // The line of its own: the command's recorder holds an `rm -f` too.
  await run.until("\nrm -f ", run.calls);
  run.signal("SIGINT");
  await run.taken(2);
  run.release();
  assert.equal((await run.finished()).code, EXIT_STOPPED, run.said());
  assert.deepEqual(run.containers(), []);
  // Cut off, it would be asked again.
  assert.equal(run.calls().match(/^rm -f/gm)?.length, 1, run.calls());
});

// `docker rm` is a member of gate.mjs's process group until it has made its own. This holds that
// moment open for the first `cuts` removals and sends the second signal, to the group, within it.
function cutRemovals({ base, env }, cuts) {
  const hold = join(base, "hold-rm.cjs");
  writeFileSync(
    hold,
    `const children = require("node:child_process");
const { spawn } = children;
let cuts = ${cuts};
children.spawn = (cmd, args, options) => {
  if (cmd !== "docker" || args[0] !== "rm" || cuts-- <= 0) return spawn(cmd, args, options);
  const child = spawn("sleep", ["${HUNG_MS / 1000}"], { ...options, detached: false });
  process.kill(0, "SIGINT");
  return child;
};
require("node:module").syncBuiltinESMExports();
`,
  );
  env.NODE_OPTIONS = `--require ${hold}`;
}

test("gate as a process: a signal that hits docker rm before it has its own group leaves no container (F-621s6-1)", {
  skip: process.platform === "win32" && "a script is no program for node on Windows",
}, async (t) => {
  for (const cuts of [1, 3]) {
    const run = startGate(t, { prepare: (world) => cutRemovals(world, cuts) });
    await run.until("output of the command");
    assert.equal((await run.stop("SIGINT")).code, EXIT_STOPPED, run.said());
    assert.deepEqual(run.containers(), [], `${cuts} removals cut off`);
    assert.doesNotMatch(run.said(), /did not confirm/);
  }
  // Something that ends every docker call does not hold gate.mjs for good, and it says so.
  const never = startGate(t, { prepare: (world) => cutRemovals(world, 1000) });
  await never.until("output of the command");
  assert.equal((await never.stop("SIGINT")).code, EXIT_STOPPED, never.said());
  assert.match(never.said(), /did not confirm the removal of this run's container [0-9a-f]{64}/);
});

// Each `docker rm` is ended by a signal after two minutes, on a clock of the test's own.
// `limits.log` gets the time limits gate.mjs sets, in minutes.
function slowCutRemovals({ base, env }) {
  const hold = join(base, "slow-rm.cjs");
  writeFileSync(
    hold,
    `const children = require("node:child_process");
const { spawn } = children;
const { now } = Date;
const { setTimeout } = globalThis;
let later = 0;
let removing = false;
Date.now = () => (removing ? later : now());
globalThis.setTimeout = (fn, ms, ...rest) => {
  if (removing) require("node:fs").appendFileSync(${JSON.stringify(join(base, "limits.log"))}, ms / 60_000 + " ");
  return setTimeout(fn, ms, ...rest);
};
children.spawn = (cmd, args, options) => {
  if (cmd !== "docker" || args[0] !== "rm") return spawn(cmd, args, options);
  later = Date.now() + 2 * 60_000;
  return spawn("sh", ["-c", "kill -TERM $$"], options);
};
process.prependListener("SIGINT", () => {
  later = now();
  removing = true;
});
require("node:module").syncBuiltinESMExports();
`,
  );
  env.NODE_OPTIONS = `--require ${hold}`;
}

test("gate as a process: all tries of a cut docker rm share the 5 minutes of one question (F-621s7-2)", {
  skip: process.platform === "win32" && "a script is no program for node on Windows",
}, async (t) => {
  const run = startGate(t, { prepare: slowCutRemovals });
  await run.until("output of the command");
  assert.equal((await run.stop("SIGINT")).code, EXIT_STOPPED, run.said());
  assert.equal(readFileSync(join(run.base, "limits.log"), "utf8"), "5 3 1 ");
  assert.match(run.said(), /did not confirm the removal of this run's container [0-9a-f]{64}/);
});

test("gate as a process: a removal that Docker does not confirm is said, a container that is gone is not (F-621s7-3)", {
  skip: process.platform === "win32" && "a script is no program for node on Windows",
}, async (t) => {
  for (const [says, told] of [
    ["Cannot connect to the Docker daemon at unix:///var/run/docker.sock.", true],
    ["Error response from daemon: No such container: x", false],
  ]) {
    const stopped = startGate(t, { FAKE_RM_SAYS: says });
    await stopped.until("output of the command");
    assert.equal((await stopped.stop("SIGINT")).code, EXIT_STOPPED, stopped.said());
    const done = startGate(t, { FAKE_RM_SAYS: says, FAKE_EXEC: "0" });
    assert.equal((await done.finished()).code, 0, done.said());
    for (const run of [stopped, done]) {
      assert.equal(/did not confirm the removal/.test(run.said()), told, `${says}: ${run.said()}`);
    }
  }
});

// A `git` in front of the real one. Once `cut` is there, the questions whose numbers it lists send
// a further SIGINT to the process group while they run, themselves included.
function cutGit({ base, bin, env }) {
  const cut = join(base, "cut");
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh
if [ -e '${cut}' ]; then
  echo "$1" >> '${cut}.asked'
  n=$(($(wc -l < '${cut}.asked')))
  case " $(cat '${cut}') " in *" $n "* | *" all "*) kill -INT 0; sleep ${HUNG_MS / 1000} ;; esac
fi
PATH='${env.PATH}' exec git "$@"
`,
    { mode: 0o755 },
  );
}

// Stops a run named `name` with SIGINT, its git cut as `cut` says, and a changed file `left`.
async function stopWithCutGit(t, name, cut) {
  const logs = mkdtempSync(join(tmpdir(), "gate-signal-logs-"));
  t.after(() => rmSync(logs, { recursive: true, force: true }));
  const run = startGate(t, { args: ["--log", logs, name], prepare: cutGit });
  const log = () =>
    readdirSync(logs)
      .map((f) => readFileSync(join(logs, f), "utf8"))
      .join("");
  await run.until("output of the command", log);
  writeFileSync(join(run.wt, "left"), "");
  writeFileSync(join(run.base, "cut"), cut);
  assert.equal((await run.stop("SIGINT")).code, EXIT_STOPPED, run.said());
  const asked = readFileSync(join(run.base, "cut.asked"), "utf8").trim().split("\n");
  return { said: run.said(), log: log(), asked };
}

test("gate as a process: a signal while the stopped run asks git keeps the end line and the changed files (F-621s7-1)", {
  skip: process.platform === "win32" && "a script is no program for node on Windows",
}, async (t) => {
  // The list of changed files, the commit and the state of the tree for the end line, each cut.
  const { said, log, asked } = await stopWithCutGit(t, "each", "1 3 5");
  assert.deepEqual(asked, ["status", "status", "rev-parse", "rev-parse", "status", "status"]);
  assert.match(said, /changed files now:\n {2}\?\? left/);
  assert.match(log, / dirty=1 end .* exit 130 -- stopped by SIGINT, this is NOT a result\n$/);
});

test("gate as a process: signals that end every git do not hold the stopped run, and it names them (F-621s8-1)", {
  skip: process.platform === "win32" && "a script is no program for node on Windows",
}, async (t) => {
  const { said, asked } = await stopWithCutGit(t, "never", "all");
  assert.equal(asked.length, 20);
  assert.match(said, /^gate: git status --porcelain failed: interrupted by repeated signals$/m);
});

// macOS has no /proc, so gate.mjs asks `ps` there, a child in its own process group.
test("gate as a process: a signal that cuts off ps leaves the holder's container (F-621s1-4)", {
  skip: process.platform === "win32" && "a script is no program for node on Windows",
}, async (t) => {
  for (const signal of ["SIGINT", "SIGTERM"]) {
    const run = startGate(t, {
      holders: 1,
      prepare({ base, bin, env }) {
        const noProc = join(base, "no-proc.cjs");
        writeFileSync(
          noProc,
          `const fs = require("node:fs");
const { readFileSync, existsSync } = fs;
const hidden = (p) => String(p).startsWith("/proc/");
fs.readFileSync = (p, ...rest) => {
  if (hidden(p)) throw Object.assign(new Error("hidden"), { code: "ENOENT" });
  return readFileSync(p, ...rest);
};
fs.existsSync = (p) => !hidden(p) && existsSync(p);
require("node:module").syncBuiltinESMExports();
`,
        );
        env.NODE_OPTIONS = `--require ${noProc}`;
        writeFileSync(
          join(bin, "ps"),
          // One process, as the real ps is: a `sleep` the shell starts just after the signal would
          // outlive it and hold the answer open.
          `#!/bin/sh
case "$*" in
  *" ${process.pid}") echo look >> "$FAKE_DOCKER_DIR/calls.log"; exec sleep ${HUNG_MS / 1000} ;;
  *) echo mine ;;
esac
`,
          { mode: 0o755 },
        );
      },
    });
    await run.until("look", run.calls);
    assert.equal((await run.stop(signal)).code, EXIT_STOPPED, run.said());
    assert.deepEqual(run.containers(), run.held, `${signal}: the holder lives`);
  }
});

test("gate as a process: it names its own pid on stderr and in the log (F-621s3-2)", {
  skip: process.platform === "win32" && "a script is no program for node on Windows",
}, async (t) => {
  const logs = mkdtempSync(join(tmpdir(), "gate-pid-"));
  t.after(() => rmSync(logs, { recursive: true, force: true }));
  const run = startGate(t, { args: ["--log", logs, "n"], holders: places });
  await run.until("gate: waiting;");
  const hint = `pid ${run.pid} (stop with: kill ${run.pid})`;
  assert.ok(run.said().startsWith(`gate: ${hint}\n`), run.said());
  const log = readFileSync(join(logs, readdirSync(logs)[0]), "utf8");
  assert.ok(log.includes(` ${hint} cmd: the-command\n`), log);
});

// ---- a docker call that ends before its command (T-621, seen in a run of T-622) ----

// One whole gate.mjs with the fake docker and a log; the exit code and the log's last line.
function gateLogged(t, command, fake) {
  const logs = mkdtempSync(join(tmpdir(), "gate-cut-"));
  t.after(() => rmSync(logs, { recursive: true, force: true }));
  const { wt, bin, state, env } = scratchWorktree(t, "gate-cut-tree-");
  const r = spawnSync(process.execPath, [script, "--log", logs, "n", "--", ...command], {
    cwd: wt,
    encoding: "utf8",
    timeout: 2 * HUNG_MS,
    env: {
      ...env,
      PATH: `${bin}${path.delimiter}${env.PATH}`,
      FAKE_DOCKER_DIR: state,
      ...fake,
    },
  });
  const log = readFileSync(join(logs, readdirSync(logs)[0]), "utf8").trimEnd();
  return { code: r.status, log, end: log.split("\n").at(-1), stderr: r.stderr };
}

const NO_RESULT = / exit 98 -- the docker call of the command ended.* NOT a result$/;

test("gate as a process: a docker exec cut off under its command is no result (T-621)", {
  skip: process.platform === "win32" && "a script is no program for node on Windows",
}, (t) => {
  // The real client ends with 0 on SIGTERM and SIGINT, with 1 on SIGHUP.
  for (const FAKE_CLIENT of ["0", "1"]) {
    const r = gateLogged(t, ["the-command"], { FAKE_EXEC: "sleep", FAKE_CLIENT });
    assert.match(r.end, NO_RESULT);
    assert.equal(r.code, EXIT_PLACE_LOST, r.stderr);
  }
});

test("gate as a process: a command that says 7 beside a docker exec with 0 is no result (T-621)", {
  skip: process.platform === "win32" && "a script is no program for node on Windows",
}, (t) => {
  const r = gateLogged(t, ["the-command"], { FAKE_EXEC: "7", FAKE_CLIENT: "0" });
  assert.match(r.end, NO_RESULT);
  assert.equal(r.code, EXIT_PLACE_LOST, r.stderr);
});

test("gate as a process: a command that signals its own process group keeps its code (F-621s4-1)", {
  skip: process.platform === "win32" && "a script is no program for node on Windows",
}, (t) => {
  for (const code of [0, 5]) {
    const group = `trap : TERM; echo before; kill -TERM 0; echo after; exit ${code}`;
    const r = gateLogged(t, ["sh", "-c", group], {});
    assert.match(r.log, /\nbefore\nafter\n/);
    assert.match(r.end, new RegExp(` exit ${code}$`));
    assert.equal(r.code, code, r.stderr);
  }
  // Without the trap the command ends by its own signal, and that is its code.
  assert.equal(gateLogged(t, ["sh", "-c", "kill -TERM 0"], {}).code, 143);
});

test("gate: only a record that names the docker call's code confirms it (T-621)", async (t) => {
  const args = ["--log", "DIR", "n"];
  for (const [status, said] of [
    [0, null],
    [1, null],
    [0, 7],
    [7, 0],
  ]) {
    const r = await gateRun(t, { args, results: [{ status: 0 }, { status, said }] });
    assert.equal(r.code, EXIT_PLACE_LOST, `docker ${status}, command ${said}`);
    assert.match(r.log.at(-1), NO_RESULT);
    // A fill that is not confirmed keeps the command from running.
    const fill = await gateRun(t, { results: [{ status, said }, { status: 0 }] });
    assert.equal(fill.code, EXIT_PLACE_LOST, `fill: docker ${status}, command ${said}`);
    assert.equal(fill.calls.length, 1);
  }
});

test("gate: a command records its own exit code, and none while it runs (T-621)", {
  skip: process.platform === "win32" && "needs a POSIX sh",
}, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gate-record-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  provideSetsid(dir);
  const file = join(dir, "exit");
  writeFileSync(file, "0\n");
  const record = (...command) =>
    spawnSync("sh", ["-c", RECORD_SCRIPT, "record", file, ...command], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}` },
    });
  // The old code is gone while the command runs; its words arrive as they are.
  const r = record("sh", "-c", 'test -e "$1" && echo stale; echo "$2"; exit 7', "x", file, "a  b*");
  assert.equal(r.stdout, "a  b*\n");
  assert.equal(r.status, 7);
  assert.equal(readFileSync(file, "utf8"), "7\n");
  assert.equal(record("no-such-program-here").status, 127);
});

test("gate: the pid's hint names a way that lets gate.mjs clean up (F-621s4-3)", () => {
  assert.equal(stopHint(7, "linux"), "pid 7 (stop with: kill 7)");
  assert.equal(stopHint(7, "darwin"), "pid 7 (stop with: kill 7)");
  assert.equal(stopHint(7, "win32"), "pid 7 (stop with: Ctrl+C)");
});

test("run-check as a process ends with 1 when a link is red (F-511-6)", {
  skip: process.platform === "win32" && "a script is no program for node on Windows",
}, (t) => {
  const { bin, env } = scratchWorktree(t, "run-check-process-");
  writeFileSync(join(bin, "npm"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  writeFileSync(join(bin, "rustup"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const r = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("./run-check.mjs", import.meta.url))],
    {
      encoding: "utf8",
      timeout: 2 * HUNG_MS,
      env: { ...env, PATH: `${bin}${path.delimiter}${env.PATH}` },
    },
  );
  assert.equal(r.status, 1, r.stdout + r.stderr);
});

test("gate gives Playwright one worker per CPU of its quota, unless a value is set", () => {
  // D-GATE-GAL-1: four workers on a two-CPU quota pushed gallery chunks past their timeout.
  const workers = (args) => args.filter((arg) => arg.startsWith("PLAYWRIGHT_WORKERS="));
  const run = { id: "c1", containerCwd: "/repo", command: ["true"] };
  assert.deepEqual(workers(execArgs({ ...run, cpus: 2, env: {} })), ["PLAYWRIGHT_WORKERS=2"]);
  assert.deepEqual(workers(execArgs({ ...run, cpus: 1.5, env: {} })), ["PLAYWRIGHT_WORKERS=1"]);
  // A value set by the caller or the CI stays as it is.
  assert.deepEqual(workers(execArgs({ ...run, cpus: 2, env: { PLAYWRIGHT_WORKERS: "3" } })), [
    "PLAYWRIGHT_WORKERS=3",
  ]);
  const exec = execArgs({ ...run, cpus: 2, env: {} });
  assert.ok(exec.indexOf("PLAYWRIGHT_WORKERS=2") < exec.indexOf("c1"), "an option of exec");
});

test("gate: the command runs with the workers of the CPU quota (D-GATE-GAL-1)", async (t) => {
  const { calls } = await gateRun(t, {});
  const expected = process.env.PLAYWRIGHT_WORKERS?.trim() || String(limits.cpus);
  assert.ok(
    calls.at(-1).args.includes(`PLAYWRIGHT_WORKERS=${expected}`),
    calls.at(-1).args.join(" "),
  );
});
