// Runs one heavy check in a throwaway gate container (T-496, D-568, D-586).
//
//   node tools/dev/gate.mjs [--log <dir> <name>] -- <command ...>
//   node tools/dev/gate.mjs --print-build      prints the docker build command, runs nothing
//
// Every run gets its own container from the image "quiltor-gates" (`docker run --rm`). It runs
// only from a worktree (F-496-4). Only the caller's worktree is writable; the main checkout
// and its .git are read-only, and no other worktree is writable (F-496-2). At most `maxRuns` runs (tools/dev/gates.limits.json)
// run at once, each with `cpus` and `memory`, so all runs together stay under
// maxRuns × cpus and maxRuns × memory. A run over the limit waits for a free place; places are
// counted by a label and `docker ps`, and a container whose gate.mjs process (pid and start
// time, F-496-6) has died is
// removed by the next caller, so a crashed run does not hold a place.
//
// node_modules for Linux live in the volume quiltor-gates-nm, one directory per hash of
// package-lock.json (volume-subpath), mounted over the caller's node_modules. No link (rule
// 33), no extra capability: Docker's default isolation.
//
// If Docker is not running the script stops with exit 4. It never falls back to a local run.
// Documentation: tools/dev/GATES.md.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const IMAGE = "quiltor-gates";
export const NM_VOLUME = "quiltor-gates-nm";
export const CONTAINER_ROOT = "/repo";
export const RUN_LABEL = "quiltor.gates.run";
export const PID_LABEL = "quiltor.gates.pid";
export const STARTED_LABEL = "quiltor.gates.started";
// process start of a process that runs but whose start this one may not read (as T-493's
// PROCESS_START_UNREADABLE in src/quiltor/infrastructure/platform).
export const START_UNREADABLE = "unreadable";
// POPULATE_SCRIPT exits with this when another container holds the node_modules lock.
export const EXIT_LOCK_HELD = 75;
export const EXIT_USAGE = 2;
export const EXIT_INVALID = 3;
export const EXIT_NO_DOCKER = 4;

export function parseArgs(argv) {
  const sep = argv.indexOf("--");
  const head = sep === -1 ? argv : argv.slice(0, sep);
  const command = sep === -1 ? [] : argv.slice(sep + 1);
  const out = { log: null, printBuild: false, command };
  for (let i = 0; i < head.length; i++) {
    const a = head[i];
    if (a === "--log") {
      const dir = head[i + 1];
      const name = head[i + 2];
      if (!dir || !name || dir.startsWith("--") || name.startsWith("--")) {
        throw new Error("--log needs <dir> <name>");
      }
      out.log = { dir, name };
      i += 2;
    } else if (a === "--print-build") {
      out.printBuild = true;
    } else {
      throw new Error(`unknown option ${a}`);
    }
  }
  if (!out.printBuild && command.length === 0) {
    throw new Error("usage: node tools/dev/gate.mjs [--log <dir> <name>] -- <command ...>");
  }
  return out;
}

export function lockHash(lockText) {
  return createHash("sha256").update(lockText).digest("hex").slice(0, 16);
}

// Normalises a Windows or POSIX path to forward slashes without a trailing one; drive letters
// compare case-insensitively.
function norm(p) {
  let s = p.replace(/\\/g, "/").replace(/\/+$/, "");
  if (/^[a-zA-Z]:/.test(s)) s = s[0].toLowerCase() + s.slice(1);
  return s;
}

export function toContainerPath(hostRoot, hostPath) {
  const root = norm(hostRoot);
  const p = norm(hostPath);
  const isWin = /^[a-z]:/.test(root);
  const a = isWin ? root.toLowerCase() : root;
  const b = isWin ? p.toLowerCase() : p;
  if (b === a) return CONTAINER_ROOT;
  if (!b.startsWith(`${a}/`)) {
    throw new Error(
      `${hostPath} is not inside the mounted checkout ${hostRoot}; only the main checkout and its worktrees under it can be checked in the container`,
    );
  }
  return `${CONTAINER_ROOT}/${p.slice(root.length + 1)}`;
}

export function readLimits(text) {
  const limits = JSON.parse(text);
  if (!(typeof limits.cpus === "number" && limits.cpus > 0)) {
    throw new Error("gates.limits.json: cpus must be a positive number");
  }
  if (!(typeof limits.memory === "string" && /^\d+[kmg]$/i.test(limits.memory))) {
    throw new Error('gates.limits.json: memory must look like "4g"');
  }
  if (!(Number.isInteger(limits.maxRuns) && limits.maxRuns >= 1)) {
    throw new Error("gates.limits.json: maxRuns must be a whole number of at least 1");
  }
  return limits;
}

export function dockerMissingMessage(detail) {
  return [
    "gate: Docker is not reachable, nothing was run.",
    "Start Docker Desktop and run the same command again. There is no local fallback (D-568):",
    "heavy checks run only in a gate container. Windows-bound checks are listed in",
    "tools/dev/GATES.md.",
    detail ? `docker said: ${detail.trim()}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

function limitArgs(limits) {
  return [`--cpus=${limits.cpus}`, `--memory=${limits.memory}`, `--memory-swap=${limits.memory}`];
}

function placeArgs(pid, started) {
  return [
    "--label",
    `${RUN_LABEL}=1`,
    "--label",
    `${PID_LABEL}=${pid}`,
    "--label",
    `${STARTED_LABEL}=${started}`,
  ];
}

export const MAIN_CHECKOUT_MESSAGE =
  "gate: runs only from a worktree under .claude/worktrees, not from the main checkout " +
  "(F-496-4): from there every other worktree would be writable. Run it from your worktree.";

// The run container. Plain: no added capability, no privileged mode, default AppArmor and
// seccomp. The caller is always a worktree; a run from the main checkout is refused
// (F-496-4). Mounts, in order (a later mount lies on top of an earlier one):
//   1. the main checkout at /repo, read-only;
//   2. the caller's worktree at its container path, writable;
//   3. the repository's .git at /repo/.git, read-only (D-582);
//   4. the caller's own .git file, read-only;
//   5. node_modules of this lock hash over the caller's node_modules.
// It sleeps until gate.mjs runs the command in it with `docker exec` and removes it.
export function runArgs({ hostRoot, workTreeHost, limits, hash, pid, started, image = IMAGE }) {
  const root = norm(hostRoot);
  const own = norm(workTreeHost);
  const target = toContainerPath(hostRoot, workTreeHost);
  if (target === CONTAINER_ROOT) throw new Error(MAIN_CHECKOUT_MESSAGE);
  return [
    "run",
    "-d",
    "--rm",
    "--init",
    ...placeArgs(pid, started),
    ...limitArgs(limits),
    "--shm-size=1g",
    "--mount",
    `type=bind,source=${root},target=${CONTAINER_ROOT},readonly`,
    "--mount",
    `type=bind,source=${own},target=${target}`,
    "--mount",
    `type=bind,source=${root}/.git,target=${CONTAINER_ROOT}/.git,readonly`,
    "--mount",
    `type=bind,source=${own}/.git,target=${target}/.git,readonly`,
    "--mount",
    `type=volume,source=${NM_VOLUME},target=${target}/node_modules,volume-subpath=${hash}/node_modules`,
    image,
    "sleep",
    "infinity",
  ];
}

// Fills /nm/<hash>/node_modules once. Runs in its own place-holding container with the
// checkout read-only. The lock is a directory /nm/<hash>.lock holding a file `owner` with the
// container's hostname (its short id). It comes into being complete, by renaming a prepared
// directory, so a lock never lacks its owner. A run that finds the lock held exits with
// EXIT_LOCK_HELD; gate.mjs then asks Docker whether the owner still runs and removes the lock
// of a dead one (F-496-5: `docker rm -f` kills without running the EXIT trap). A half-filled
// directory has no .complete and is filled again from scratch.
export const POPULATE_SCRIPT = [
  "set -e",
  'nm=$GATES_NM; [ -n "$nm" ] || nm=/nm; d="$nm/$1"',
  't="$d.lock.$HOSTNAME"',
  'rm -rf "$t"; mkdir -p "$t"; echo "$HOSTNAME" > "$t/owner"',
  `if ! mv -T "$t" "$d.lock" 2>/dev/null; then rm -rf "$t"; exit ${EXIT_LOCK_HELD}; fi`,
  // Release only the own lock: a lock cleared and taken by another run stays its lock.
  'trap \'[ "$(cat "$d.lock/owner" 2>/dev/null)" = "$HOSTNAME" ] && rm -rf "$d.lock"\' EXIT',
  'if [ ! -e "$d/.complete" ]; then',
  '  rm -rf "$d"; mkdir -p "$d"',
  '  cp package.json package-lock.json "$d/"',
  '  cd "$d" && npm ci --no-audit --no-fund && touch .complete',
  "fi",
].join("\n");

// Removes the lock only if `owner` still names the dead container it was judged by.
export const CLEAR_STALE_LOCK_SCRIPT = [
  'nm=$GATES_NM; [ -n "$nm" ] || nm=/nm; l="$nm/$1.lock"',
  'if [ "$(cat "$l/owner" 2>/dev/null)" = "$2" ]; then rm -rf "$l"; fi',
].join("\n");

// Runs the populate step until it gets the lock. `io` is injected for the tests:
//   run()            → { status } of one POPULATE_SCRIPT run
//   owner()          → hostname written in the lock; "" for a lock without one (the mkdir
//                      lock before F-496-5); null when the lock has gone meanwhile
//   running(owner)   → whether a running container has that hostname (short id)
//   clear(owner)     → CLEAR_STALE_LOCK_SCRIPT for that owner
//   sleep(), say(text)
export function populateUntilDone(io) {
  let told = false;
  for (;;) {
    const r = io.run();
    if (r.status !== EXIT_LOCK_HELD) return r;
    const owner = io.owner();
    if (owner === null) continue;
    if (owner === "" || !io.running(owner)) {
      io.say(`gate: removing the node_modules lock of ${owner}, which no longer runs.`);
      io.clear(owner);
      continue;
    }
    if (!told) {
      io.say(`gate: ${owner || "another run"} fills node_modules; waiting.`);
      told = true;
    }
    io.sleep();
  }
}

export function populateArgs({ hostRoot, limits, pid, started, image = IMAGE }) {
  return [
    "run",
    "-d",
    "--rm",
    "--init",
    ...placeArgs(pid, started),
    ...limitArgs(limits),
    "--mount",
    `type=bind,source=${norm(hostRoot)},target=${CONTAINER_ROOT},readonly`,
    "--mount",
    `type=volume,source=${NM_VOLUME},target=/nm`,
    image,
    "sleep",
    "infinity",
  ];
}

// The run's environment carries no GIT_* variable (F-496-1): a test that builds its own
// scratch repository would otherwise point git at the worktree's repository (D-582). Git
// inside a worktree finds its repository through the wrapper tools/dev/gates-git.sh in the
// image, which passes the paths as arguments instead.
export function execArgs({ id, containerCwd, command }) {
  return ["exec", "-w", containerCwd, "-e", "PYTHONPATH=src", id, ...command];
}

// Docker prints creation times as RFC 3339 with up to nine fraction digits and drops trailing
// zeros ("…:05.1Z", "…:05.12Z"); padded to nine digits they sort as text.
export function sortableTime(created) {
  const m = /^(.*T\d\d:\d\d:\d\d)(?:\.(\d+))?(Z|[+-]\d\d:\d\d)$/.exec(created);
  if (!m) return created;
  return `${m[1]}.${(m[2] ?? "").padEnd(9, "0")}${m[3]}`;
}

// Which place-holding containers count, oldest first. `entries` come from `docker ps` with
// the run label: { id, created, pid }. Ties on the creation time go by id, so every caller
// sees the same order.
export function placeOrder(entries) {
  return [...entries].sort((a, b) =>
    a.created === b.created
      ? a.id < b.id
        ? -1
        : a.id > b.id
          ? 1
          : 0
      : a.created < b.created
        ? -1
        : 1,
  );
}

// Waits for a place. `docker` is injected so the waiting can be tested without Docker:
//   list()       → [{ id, created, pid, started }] of all containers with the run label
//   start()      → id of this run's new place-holding container
//   remove(id)   → removes a container
//   alive(entry) → whether the gate.mjs process that holds a place still runs (holderAlive)
//   sleep()      → waits before the next look
//   say(text)    → tells the caller once that it waits
// The own container is started first and then ranked, so two callers that start at the same
// moment cannot both take the last place: the older one wins, the younger one waits.
export function takePlace({ max, docker }) {
  const id = docker.start();
  let told = false;
  for (;;) {
    const entries = docker.list();
    // One look per foreign place and round (F-496-9): each look may start a PowerShell.
    const live = entries.filter((e) => e.id === id || docker.alive(e));
    for (const e of entries) {
      if (!live.includes(e)) docker.remove(e.id);
    }
    const order = placeOrder(live);
    const rank = order.findIndex((e) => e.id === id);
    if (rank !== -1 && rank < max) return id;
    if (!told) {
      docker.say(`gate: ${order.length - 1} run(s) ahead hold the ${max} place(s); waiting.`);
      told = true;
    }
    docker.sleep();
  }
}

// Whether the gate.mjs that holds a place still runs. A pid alone is not enough: Windows
// hands a pid out again within seconds (F-496-6), so the process now holding the pid must also
// have started when the holder did. `sys` is injected for the tests:
//   kill(pid, 0)        → throws ESRCH when there is no such process, EPERM when there is one
//                         this user may not signal
//   processStart(pid)   → start of the process, null when it is gone, START_UNREADABLE when it
//                         runs but its start cannot be read here
// A process we may not signal or read still runs (F-496-7): it belongs to another user or an
// elevated shell, and its run must not be removed as dead.
// A place whose pid or start label is missing or unreadable is alive and foreign (F-496-8):
// a run removes only what it knows for certain to be dead.
export function holderAlive({ pid, started }, sys) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return true;
  if (!started || started === NO_VALUE || started === START_UNREADABLE) return true;
  try {
    sys.kill(n, 0);
  } catch (e) {
    return e.code === "EPERM";
  }
  const now = sys.processStart(n);
  if (now === null) return false;
  if (now === START_UNREADABLE) return true;
  return now === started;
}

// What `docker inspect` prints for a label a container does not carry.
export const NO_VALUE = "<no value>";
export const INSPECT_FORMAT = `{{.Id}}|{{.Created}}|{{index .Config.Labels "${PID_LABEL}"}}|{{index .Config.Labels "${STARTED_LABEL}"}}`;

// The places in `docker inspect -f INSPECT_FORMAT` output. Fields are split at "|", which none
// of them contains (a start from `ps -o lstart=` has spaces).
export function parseInspect(stdout) {
  return stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const [id, created, pid, started] = l.split("|");
      return { id, created: sortableTime(created ?? ""), pid, started };
    });
}

// The owner named in the node_modules lock, from `cat owner || test -d lock`: "" for a lock
// without an owner, null when there is no lock (any more).
export function ownerFrom(result) {
  return result.status === 0 ? (result.stdout ?? "").trim() : null;
}

// Whether the lock's owner still runs, from `docker ps -q --no-trunc`. A failed `docker ps` is
// no proof of death: the owner counts as running.
export function ownerRunning(owner, psResult) {
  if (psResult.error || psResult.status !== 0) return true;
  return (psResult.stdout ?? "").split(/\s+/).some((x) => x !== "" && x.startsWith(owner));
}

// The container arguments of one call: both containers carry this process's pid and start.
export function planArgs({ hostRoot, workTreeHost, limits, hash, pid, processStart: start }) {
  const started = start(pid);
  if (!started || started === START_UNREADABLE) {
    throw new Error(
      "gate: the start of this process cannot be read, so other runs could not tell whether it still runs; nothing was run.",
    );
  }
  return {
    populate: populateArgs({ hostRoot, limits, pid, started }),
    run: runArgs({ hostRoot, workTreeHost, limits, hash, pid, started }),
  };
}

export function buildArgs({ toolchains, rustToolchain, packageJson, pythonVersion }) {
  const rust = /channel\s*=\s*"([^"]+)"/.exec(rustToolchain)?.[1];
  const playwright = packageJson.devDependencies?.["@playwright/test"];
  const values = {
    NODE_VERSION: toolchains.releaseToolchains?.node,
    PYTHON_VERSION: pythonVersion ?? toolchains.releaseToolchains?.python,
    RUST_VERSION: rust,
    PLAYWRIGHT_VERSION: playwright,
    RUFF_VERSION: toolchains.pythonBuildTools?.ruff,
    HATCHLING_VERSION: toolchains.pythonBuildTools?.hatchling,
  };
  for (const [k, v] of Object.entries(values)) {
    if (!v || !/^[\w.]+$/.test(v))
      throw new Error(`build arg ${k} could not be read from its source (${v})`);
  }
  return [
    "build",
    "-f",
    "tools/dev/gates.Dockerfile",
    "-t",
    IMAGE,
    ...Object.entries(values).flatMap(([k, v]) => ["--build-arg", `${k}=${v}`]),
    ".",
  ];
}

export function logLine(kind, { sha, dirty, time, cmd, exit }) {
  return kind === "start"
    ? `SHA ${sha} dirty=${dirty} start ${time} cmd: ${cmd}`
    : `SHA ${sha} dirty=${dirty} end ${time} exit ${exit}`;
}

// ---- side effects below ----

function sh(cmd, args, opts = {}) {
  return spawnSync(cmd, args, { encoding: "utf8", ...opts });
}

function git(args, cwd) {
  const r = sh("git", args, { cwd });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

function now() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

// Some Docker CLIs answer `info --format` with exit 0 and an empty server version when the
// daemon cannot be reached (seen on the Linux CI runner): no version means no Docker.
export function dockerUnreachable(info) {
  if (info.error) return info.error.message;
  if (info.status !== 0 || !String(info.stdout ?? "").trim()) {
    return info.stderr || "no server version";
  }
  return null;
}

function requireDocker() {
  const detail = dockerUnreachable(sh("docker", ["info", "--format", "{{.ServerVersion}}"]));
  if (detail !== null) {
    console.error(dockerMissingMessage(detail));
    process.exit(EXIT_NO_DOCKER);
  }
}

// The start of a process, as process_start in src/quiltor/infrastructure/platform/adapters
// (T-493) reads it: the creation time on Windows, field 22 of /proc/<pid>/stat on Linux,
// `ps -o lstart=` elsewhere. null when the process is gone.
// `host` is injected for the tests: { platform, run(cmd, args) → spawnSync result }.
export function processStart(pid, host = { platform: process.platform, run: sh }) {
  if (host.platform === "win32") {
    const r = host.run("powershell", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `try { $p = Get-Process -Id ${pid} -ErrorAction Stop } catch { 'gone'; exit 0 }; ` +
        `try { $p.StartTime.ToFileTimeUtc() } catch { '${START_UNREADABLE}' }`,
    ]);
    const out = r.status === 0 ? (r.stdout ?? "").trim() : "";
    if (out === "gone") return null;
    // A failed query is no proof of death: keep the place rather than remove a live run.
    return /^\d+$/.test(out) ? out : START_UNREADABLE;
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat
      .slice(stat.lastIndexOf(")") + 1)
      .trim()
      .split(/\s+/)[19];
  } catch (e) {
    if (e.code === "ENOENT" && existsSync("/proc/self/stat")) return null;
  }
  const out = (host.run("ps", ["-o", "lstart=", "-p", String(pid)]).stdout ?? "").trim();
  return out || null;
}

const hostSys = {
  kill: (pid, sig) => process.kill(pid, sig),
  processStart: (pid) => processStart(pid),
};

function realDocker(startArgs) {
  return {
    start() {
      const r = sh("docker", startArgs);
      if (r.status !== 0) {
        console.error(
          `gate: could not start a gate container; is the image built? See tools/dev/GATES.md.\n${r.stderr}`,
        );
        process.exit(r.status ?? 1);
      }
      return r.stdout.trim();
    },
    list() {
      const ids = sh("docker", ["ps", "-q", "--no-trunc", "--filter", `label=${RUN_LABEL}`])
        .stdout.split(/\s+/)
        .filter(Boolean);
      if (ids.length === 0) return [];
      return parseInspect(sh("docker", ["inspect", "-f", INSPECT_FORMAT, ...ids]).stdout ?? "");
    },
    remove(id) {
      sh("docker", ["rm", "-f", id]);
    },
    alive: (entry) => holderAlive(entry, hostSys),
    sleep() {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
    },
    say(text) {
      console.error(text);
    },
  };
}

let held = null;
function release() {
  if (held) sh("docker", ["rm", "-f", held]);
  held = null;
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    release();
    process.exit(130);
  });
}

function inPlace(startArgs, max, fn) {
  held = takePlace({ max, docker: realDocker(startArgs) });
  try {
    return fn(held);
  } finally {
    release();
  }
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`gate: ${e.message}`);
    process.exit(EXIT_USAGE);
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  if (opts.printBuild) {
    const repo = path.resolve(here, "../..");
    const args = buildArgs({
      toolchains: JSON.parse(readFileSync(path.join(repo, "distribution/toolchains.json"), "utf8")),
      rustToolchain: readFileSync(path.join(repo, "rust-toolchain.toml"), "utf8"),
      packageJson: JSON.parse(readFileSync(path.join(repo, "package.json"), "utf8")),
      pythonVersion: process.env.QUILTOR_GATES_PYTHON || undefined,
    });
    console.log(`docker ${args.join(" ")}`);
    return;
  }
  const cwd = process.cwd();
  const top = git(["rev-parse", "--show-toplevel"], cwd);
  const hostRoot = path.dirname(
    path.resolve(git(["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd)),
  );
  const containerCwd = toContainerPath(hostRoot, cwd);
  const workTree = toContainerPath(hostRoot, top);
  // Refused before Docker is asked anything (F-496-4).
  if (workTree === CONTAINER_ROOT) {
    console.error(MAIN_CHECKOUT_MESSAGE);
    process.exit(EXIT_USAGE);
  }
  requireDocker();
  const limits = readLimits(readFileSync(path.join(here, "gates.limits.json"), "utf8"));
  const hash = lockHash(readFileSync(path.join(top, "package-lock.json")));
  const pid = process.pid;
  let plan;
  try {
    plan = planArgs({ hostRoot, workTreeHost: top, limits, hash, pid, processStart });
  } catch (e) {
    console.error(e.message);
    process.exit(EXIT_USAGE);
  }

  const populated = inPlace(plan.populate, limits.maxRuns, (id) => {
    const inBox = (script, ...args) =>
      sh("docker", ["exec", "-w", workTree, id, "sh", "-c", script, "gate", ...args]);
    return populateUntilDone({
      run: () =>
        sh("docker", ["exec", "-w", workTree, id, "sh", "-c", POPULATE_SCRIPT, "populate", hash], {
          stdio: "inherit",
        }),
      owner: () =>
        ownerFrom(inBox(`cat "/nm/$1.lock/owner" 2>/dev/null || test -d "/nm/$1.lock"`, hash)),
      running: (owner) => ownerRunning(owner, sh("docker", ["ps", "-q", "--no-trunc"])),
      clear: (owner) => inBox(CLEAR_STALE_LOCK_SCRIPT, hash, owner),
      sleep: () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000),
      say: (text) => console.error(text),
    });
  });
  if (populated.status !== 0) {
    console.error("gate: npm ci in the node_modules volume failed; see the output above.");
    process.exit(populated.status ?? 1);
  }

  const dirtyCount = () => git(["status", "--porcelain"], cwd).split("\n").filter(Boolean).length;
  const sha = git(["rev-parse", "HEAD"], cwd);
  const dirty = dirtyCount();
  let logFile = null;
  if (opts.log) {
    mkdirSync(opts.log.dir, { recursive: true });
    logFile = path.join(opts.log.dir, `${opts.log.name}-${sha.slice(0, 8)}.log`);
    writeFileSync(
      logFile,
      `${logLine("start", { sha, dirty, time: now(), cmd: opts.command.join(" ") })}\n`,
    );
  }
  const code = inPlace(plan.run, limits.maxRuns, (id) => {
    const args = execArgs({ id, containerCwd, command: opts.command });
    if (logFile) {
      const r = sh("docker", args, { maxBuffer: 1 << 30 });
      appendFileSync(logFile, (r.stdout ?? "") + (r.stderr ?? ""));
      return r.status ?? 1;
    }
    return sh("docker", args, { stdio: "inherit" }).status ?? 1;
  });
  if (!logFile) process.exit(code);
  const end = git(["rev-parse", "HEAD"], cwd);
  const dirty2 = dirtyCount();
  appendFileSync(
    logFile,
    `${logLine("end", { sha: end, dirty: dirty2, time: now(), exit: code })}\n`,
  );
  console.log(`${opts.log.name} exit ${code} ${logFile}`);
  if (end !== sha || dirty !== 0 || dirty2 !== 0) {
    console.log(`INVALID: tree not clean or commit changed (dirty ${dirty} -> ${dirty2})`);
    process.exit(EXIT_INVALID);
  }
  process.exit(code);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
