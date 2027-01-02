// Runs one heavy check in a throwaway gate container (T-496, D-568, D-586).
//
//   node tools/dev/gate.mjs [--log <dir> <name>] [--max-minutes <n>] [--amd64] -- <command ...>
//   node tools/dev/gate.mjs --print-build [--amd64]   prints the docker build command, runs nothing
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
// A run may hold its place for `maxMinutes` (--max-minutes for one run). After that gate.mjs
// removes its own container and stops with EXIT_TIME_LIMIT: no result (T-511).
//
// Everything that may take long (waiting, docker calls) is awaited, never blocked on: a signal
// handler runs only on the event loop, so a blocked gate.mjs could be ended by SIGKILL alone and
// left its container behind (T-621).
//
// node_modules for Linux live in the volume quiltor-gates-nm, one directory per hash of
// package-lock.json (volume-subpath), mounted over the caller's node_modules. No link (rule
// 33), no extra capability: Docker's default isolation.
//
// --amd64 uses the linux/amd64 build of the image, the architecture of the CI runners, also on an
// arm64 host (there emulated); it has its own tag and its own node_modules.
//
// If Docker is not running the script stops with exit 4. It never falls back to a local run.
// Documentation: tools/dev/GATES.md.

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

export const IMAGE = "quiltor-gates";
export const AMD64_PLATFORM = "linux/amd64";
export const NM_VOLUME = "quiltor-gates-nm";
export const CONTAINER_ROOT = "/repo";
export const RUN_LABEL = "quiltor.gates.run";
export const PID_LABEL = "quiltor.gates.pid";
export const STARTED_LABEL = "quiltor.gates.started";
export const WORKTREE_LABEL = "quiltor.gates.worktree";
export const COMMAND_LABEL = "quiltor.gates.command";
// process start of a process that runs but whose start this one may not read (as T-493's
// PROCESS_START_UNREADABLE in src/quiltor/infrastructure/platform).
export const START_UNREADABLE = "unreadable";
// POPULATE_SCRIPT exits with this when another container holds the node_modules lock.
export const EXIT_LOCK_HELD = 75;
export const EXIT_USAGE = 2;
export const EXIT_INVALID = 3;
export const EXIT_NO_DOCKER = 4;
// The time limit ended the run. Not 5: Python's unittest exits with 5 when it ran no test, and
// the command's own exit code is passed through.
export const EXIT_TIME_LIMIT = 97;
// The run's own container is gone before the command could start (F-511-2), or the docker call of
// the command ended before the command did.
export const EXIT_PLACE_LOST = 98;
// SIGINT, SIGTERM or SIGHUP ended gate.mjs itself.
export const EXIT_STOPPED = 130;
// How long Docker may take to answer a question; a `docker info` once hung for 16 minutes.
export const DOCKER_ANSWER_MINUTES = 5;
// How often a waiting run names the runs that hold the places.
export const TELL_AGAIN_MINUTES = 10;
// How often a waiting run looks for a free place. Every look costs two docker calls.
export const LOOK_SECONDS = 10;
// How long a holder found alive is believed without reading its start time again. Every run
// looks at every other one, so eight runs at one minute still meant 20 PowerShells in 30 s.
export const BELIEVE_MINUTES = 5;
const MINUTE = 60_000;

// The image and the node_modules directory of a run. Native bindings (esbuild, rollup) differ
// by architecture, so the amd64 build never shares the directory of the host's own.
export function variantFor(amd64) {
  return amd64
    ? { image: `${IMAGE}:amd64`, platform: AMD64_PLATFORM, nmKey: (hash) => `${hash}-amd64` }
    : { image: IMAGE, platform: null, nmKey: (hash) => hash };
}

function platformArgs(platform) {
  return platform ? ["--platform", platform] : [];
}

// The gate's images exist only locally: a missing one is an error, never a question to a registry.
const NO_PULL = "--pull=never";

export function parseArgs(argv) {
  const sep = argv.indexOf("--");
  const head = sep === -1 ? argv : argv.slice(0, sep);
  const command = sep === -1 ? [] : argv.slice(sep + 1);
  const out = { log: null, maxMinutes: null, printBuild: false, amd64: false, command };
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
    } else if (a === "--max-minutes") {
      const n = Number(head[i + 1]);
      if (!(Number.isFinite(n) && n > 0)) {
        throw new Error("--max-minutes needs a positive number of minutes");
      }
      out.maxMinutes = n;
      i += 1;
    } else if (a === "--amd64") {
      out.amd64 = true;
    } else if (a === "--print-build") {
      out.printBuild = true;
    } else {
      throw new Error(`unknown option ${a}`);
    }
  }
  if (!out.printBuild && command.length === 0) {
    throw new Error(
      "usage: node tools/dev/gate.mjs [--log <dir> <name>] [--max-minutes <n>] [--amd64] -- <command ...>",
    );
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

// The caller's folder, its checkout and the main checkout, each by its real name: git spells a
// folder out where the caller may have come by a short Windows name (RUNNER~1) or a link, and
// toContainerPath compares the texts.
export function callersPlaces(git, cwd) {
  const real = (p) => realpathSync.native(p);
  const common = git(["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd);
  return {
    cwd: real(cwd),
    top: real(git(["rev-parse", "--show-toplevel"], cwd)),
    hostRoot: path.dirname(real(common)),
  };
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
  if (!(Number.isFinite(limits.maxMinutes) && limits.maxMinutes > 0)) {
    throw new Error("gates.limits.json: maxMinutes must be a positive number");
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

const PLAIN_WORD = /^[\w@.,:/\\+-]+$/;

// The command as other runs see it while they wait. Only plain words are shown; a word with
// "=", a quote or a space (`TOKEN=…`, a `bash -c` script) becomes "...", and so does a word
// the shell filled in from an environment variable: no such value may end up in a label.
export function commandLabel(command, env = process.env) {
  // The shell splits an unquoted value at white space, so its parts count as values, too.
  const values = Object.values(env)
    .flatMap((v) => [v, ...v.split(/\s+/)])
    .filter(Boolean);
  const secret = (w) => values.some((v) => w === v || (v.length >= 6 && w.includes(v)));
  const text = command.map((w) => (PLAIN_WORD.test(w) && !secret(w) ? w : "...")).join(" ");
  return text.length > 120 ? `${text.slice(0, 117)}...` : text;
}

// The worktree as other runs see it: its name below .claude/worktrees.
export function worktreeLabel(hostRoot, workTreeHost) {
  return toContainerPath(hostRoot, workTreeHost)
    .replace(`${CONTAINER_ROOT}/`, "")
    .replace(".claude/worktrees/", "")
    .replace(/[^\w@.,:/+-]/g, "_");
}

function placeArgs({ pid, started, worktree, command }) {
  return [
    "--label",
    `${WORKTREE_LABEL}=${worktree}`,
    "--label",
    `${COMMAND_LABEL}=${command}`,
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
export function runArgs({
  hostRoot,
  workTreeHost,
  limits,
  hash,
  pid,
  started,
  command = "",
  image = IMAGE,
  platform = null,
}) {
  const root = norm(hostRoot);
  const own = norm(workTreeHost);
  const target = toContainerPath(hostRoot, workTreeHost);
  if (target === CONTAINER_ROOT) throw new Error(MAIN_CHECKOUT_MESSAGE);
  return [
    "run",
    "-d",
    "--rm",
    "--init",
    NO_PULL,
    ...placeArgs({ pid, started, worktree: worktreeLabel(hostRoot, workTreeHost), command }),
    ...limitArgs(limits),
    "--shm-size=1g",
    ...platformArgs(platform),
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
  // No `mv -T` (GNU only): onto a held lock a plain mv moves $t inside it. The lock is ours
  // only if our `owner` sits directly in it and $t is not inside it; the holder may already
  // have removed the lock again, so absence of $t inside proves nothing.
  `if ! mv "$t" "$d.lock" 2>/dev/null || [ "$(cat "$d.lock/owner" 2>/dev/null)" != "$HOSTNAME" ] || [ -e "$d.lock/\${t##*/}" ]; then rm -rf "$t" "$d.lock/\${t##*/}"; exit ${EXIT_LOCK_HELD}; fi`,
  // Release only the own lock: a lock cleared and taken by another run stays its lock.
  'trap \'[ "$(cat "$d.lock/owner" 2>/dev/null)" = "$HOSTNAME" ] && rm -rf "$d.lock"\' EXIT',
  'if [ ! -e "$d/.complete" ]; then',
  '  rm -rf "$d"; mkdir -p "$d"',
  '  cp package.json package-lock.json "$d/"',
  '  cd "$d" && npm ci --no-audit --no-fund && touch .complete',
  "fi",
].join("\n");

// Asks whether /nm/<hash> is filled, in a container that holds no place: it only reads the
// volume and ends at once (N1). .complete is written last and a fill never deletes a directory
// that has it, so a "yes" cannot be overtaken by a refill; anything else means filling as before.
export function filledArgs(hash, image = IMAGE, platform = null) {
  return [
    "run",
    "--rm",
    NO_PULL,
    "--network",
    "none",
    ...platformArgs(platform),
    "--mount",
    `type=volume,source=${NM_VOLUME},target=/nm,readonly`,
    image,
    "test",
    "-e",
    `/nm/${hash}/.complete`,
  ];
}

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
//   expired()        → whether the time limit of the place has passed (T-511)
// run, owner, running, clear and sleep may return promises.
export async function populateUntilDone(io) {
  let told = false;
  for (;;) {
    if (io.expired()) return { status: null, error: { code: "ETIMEDOUT" } };
    const r = await io.run();
    if (r.status !== EXIT_LOCK_HELD) return r;
    const owner = await io.owner();
    if (owner === null) continue;
    if (owner === "" || !(await io.running(owner))) {
      io.say(`gate: removing the node_modules lock of ${owner}, which no longer runs.`);
      await io.clear(owner);
      continue;
    }
    if (!told) {
      io.say(`gate: ${owner || "another run"} fills node_modules; waiting.`);
      told = true;
    }
    await io.sleep();
  }
}

export function populateArgs({
  hostRoot,
  workTreeHost = hostRoot,
  limits,
  pid,
  started,
  command = "",
  image = IMAGE,
  platform = null,
}) {
  return [
    "run",
    "-d",
    "--rm",
    "--init",
    NO_PULL,
    ...placeArgs({
      pid,
      started,
      worktree: worktreeLabel(hostRoot, workTreeHost),
      command: `(fills node_modules for) ${command}`,
    }),
    ...limitArgs(limits),
    ...platformArgs(platform),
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
//
// D-GATE-GAL-1: Playwright starts as many workers as its config names unless
// PLAYWRIGHT_WORKERS says otherwise, and a container sees every CPU of the host while its quota
// allows `cpus`. Four Chromium workers on two CPUs took 2.6 times as long per gallery chunk and
// ran out of the 45 s test timeout. The run gets one worker per CPU of its quota; a value the
// caller already set, the CI's included, is passed on unchanged.
export function execArgs({ id, containerCwd, command, cpus, env = process.env }) {
  const set = env.PLAYWRIGHT_WORKERS?.trim();
  const workers = set || (cpus ? String(Math.max(1, Math.floor(cpus))) : "");
  return [
    "exec",
    "-w",
    containerCwd,
    "-e",
    "PYTHONPATH=src",
    ...(workers ? ["-e", `PLAYWRIGHT_WORKERS=${workers}`] : []),
    id,
    ...command,
  ];
}

// Where a command leaves its exit code in its container, and the script that does it. A
// `docker exec` that a signal cuts off ends with 0 while the command still runs, so its own exit
// code alone would make a cut run read as a green one (T-621). The command gets a session of its own
// (setsid, part of the image's util-linux): one that signals its process group, as `kill 0` does
// to end the servers it started, must not end the script that records its code (F-621s4-1).
export const RECORD_FILE = "/tmp/.quiltor-gate-exit";
export const RECORD_SCRIPT =
  'f=$1; shift; rm -f "$f"; setsid -- "$@"; s=$?; echo "$s" > "$f"; exit "$s"';

function recorded(command) {
  return ["sh", "-c", RECORD_SCRIPT, "record", RECORD_FILE, ...command];
}

// The result `r` of a recorded command's `docker exec`, if the command itself says the same.
async function confirmed(r, id, io) {
  if (r.error) return r;
  const said = await io.ask(["exec", id, "cat", RECORD_FILE]);
  if (said.status === 0 && said.stdout.trim() === String(r.status)) return r;
  return { status: null, error: { code: CALL_CUT } };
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

// Who holds the places while the run `id` waits. The first `max` in order hold them.
export function waitingMessage({ order, id, max, now }) {
  const shown = (v) => (!v || v === NO_VALUE ? "unknown" : v);
  const lines = order
    .slice(0, max)
    .filter((e) => e.id !== id)
    .map((e) => {
      if (e.unknown) return `  container ${e.id.slice(0, 12)}: Docker gives no details`;
      // Without a mark only the start of the container is known, and it may have waited itself.
      const at = e.heldSince ?? Date.parse(e.created);
      const word = e.heldSince === null ? "queued since" : "since";
      const since = Number.isNaN(at)
        ? "since unknown"
        : `${word} ${stamp(new Date(at))} (${Math.max(0, Math.floor((now - at) / MINUTE))} min)`;
      return `  ${shown(e.worktree)}, pid ${shown(e.pid)}, ${since}: ${shown(e.command)}`;
    });
  const rank = order.findIndex((e) => e.id === id);
  const ahead = rank === -1 ? "" : `${rank} run(s) ahead, `;
  return [`gate: waiting; ${ahead}${max} place(s) held by:`, ...lines].join("\n");
}

// Waits for a place. `docker` is injected so the waiting can be tested without Docker:
//   list()       → placesFrom() of all containers with the run label; null when Docker did not
//                  answer: then nothing is known, so nothing is removed and no place is taken
//   start()      → id of this run's new place-holding container
//   remove(id)   → removes a container
//   alive(entry) → whether the gate.mjs process that holds a place still runs (holderAlive)
//   sleep()      → waits before the next look
//   say(text)    → tells the caller who holds the places, at once and every TELL_AGAIN_MINUTES
//   now()        → milliseconds
// The own container is started first and then ranked, so two callers that start at the same
// moment cannot both take the last place: the older one wins, the younger one waits.
// null when Docker answers and the own container is not there (any more): a restart of Docker
// removes it, and waiting on would never end (F-511-2).
// start, list, remove and sleep may return promises.
export async function takePlace({ max, docker }) {
  const id = await docker.start();
  // Each message has its own clock, so a Docker that answers again is followed by the list.
  const told = {};
  const say = (kind, text) => {
    if (kind in told && docker.now() - told[kind] < TELL_AGAIN_MINUTES * MINUTE) return;
    told[kind] = docker.now();
    docker.say(text);
  };
  for (;;) {
    const entries = await docker.list();
    if (entries === null) {
      say("silent", "gate: Docker does not say which runs hold the places; waiting.");
      await docker.sleep();
      continue;
    }
    if (!entries.some((e) => e.id === id)) return null;
    // One look per foreign place and round (F-496-9): each look may start a PowerShell.
    const live = entries.filter((e) => e.id === id || docker.alive(e));
    for (const e of entries) {
      if (!live.includes(e)) await docker.remove(e.id);
    }
    const order = placeOrder(live);
    const rank = order.findIndex((e) => e.id === id);
    if (rank !== -1 && rank < max && !order[rank].unknown) return id;
    say("places", waitingMessage({ order, id, max, now: docker.now() }));
    await docker.sleep();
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

// holderAlive for a run that looks again and again (D-624): on Windows every start time costs a
// PowerShell, and six waiting runs kept starting them. A holder found alive is believed for
// BELIEVE_MINUTES as long as its pid is in use. Only "alive" is ever remembered. "Dead" always
// comes from a fresh look, so nothing is removed because of an old start time, and a pid that
// now belongs to another process holds its place for BELIEVE_MINUTES at most.
export function rememberingAlive(sys, now) {
  const seen = new Map();
  return (entry) => {
    const key = `${entry.pid}|${entry.started}`;
    if (now() - (seen.get(key) ?? -Infinity) < BELIEVE_MINUTES * MINUTE) {
      try {
        sys.kill(Number(entry.pid), 0);
        return true;
      } catch (e) {
        if (e.code === "EPERM") return true;
      }
    }
    const alive = holderAlive(entry, sys);
    if (alive) seen.set(key, now());
    else seen.delete(key);
    return alive;
  };
}

// What `docker inspect` prints for a label a container does not carry.
export const NO_VALUE = "<no value>";
export const INSPECT_FORMAT = [
  "{{.Id}}",
  "{{.Created}}",
  ...[PID_LABEL, STARTED_LABEL].map((l) => `{{index .Config.Labels "${l}"}}`),
  "{{.Name}}",
  ...[WORKTREE_LABEL, COMMAND_LABEL].map((l) => `{{index .Config.Labels "${l}"}}`),
].join("|");

// A run renames its container when it gets its place. Labels cannot change after the start, and
// the creation time includes the waiting.
export function placeName(id, now) {
  return `quiltor-gates-${now}-${id.slice(0, 12)}`;
}

// The places in `docker inspect -f INSPECT_FORMAT` output. Fields are split at "|", which none
// of them contains (a start from `ps -o lstart=` has spaces).
export function parseInspect(stdout) {
  return stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const [id, created, pid, started, name, worktree, command] = l.split("|");
      const held = /^\/?quiltor-gates-(\d+)-/.exec(name ?? "");
      return {
        id,
        created: sortableTime(created ?? ""),
        pid,
        started,
        heldSince: held ? Number(held[1]) : null,
        worktree,
        command,
      };
    });
}

// The places from `docker ps -q` and `docker inspect` (both results of
// `run`; `inspect` is asked with the ids). null when `docker ps` gave no answer. A container inspect says nothing
// about still counts as a taken place, first in line, for this look (F-496-8). The output of an
// inspect that was cut off is not read at all: half a pid would look like a dead holder.
export async function placesFrom(ps, inspect) {
  if (ps.error || ps.status !== 0) return null;
  const ids = (ps.stdout ?? "").split(/\s+/).filter(Boolean);
  if (ids.length === 0) return [];
  const r = await inspect(ids);
  const known = r.error || r.status === null ? [] : parseInspect(r.stdout ?? "");
  return ids.map(
    (id) => known.find((e) => e.id === id) ?? { id, created: "", pid: undefined, unknown: true },
  );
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
export function planArgs({
  hostRoot,
  workTreeHost,
  limits,
  hash,
  pid,
  processStart: start,
  command = [],
  env = process.env,
  amd64 = false,
}) {
  const started = start(pid);
  if (!started || started === START_UNREADABLE) {
    throw new Error(
      "gate: the start of this process cannot be read, so other runs could not tell whether it still runs; nothing was run.",
    );
  }
  const common = {
    hostRoot,
    workTreeHost,
    limits,
    pid,
    started,
    command: commandLabel(command, env),
    ...variantFor(amd64),
  };
  return { populate: populateArgs(common), run: runArgs({ ...common, hash }) };
}

export function buildArgs({
  toolchains,
  rustToolchain,
  packageJson,
  baseImages,
  pythonVersion,
  amd64 = false,
}) {
  const rust = /channel\s*=\s*"([^"]+)"/.exec(rustToolchain)?.[1];
  const playwright = packageJson.devDependencies?.["@playwright/test"];
  const node = toolchains.releaseToolchains?.node;
  const values = {
    PYTHON_VERSION: pythonVersion ?? toolchains.releaseToolchains?.python,
    RUST_VERSION: rust,
    PLAYWRIGHT_VERSION: playwright,
    RUFF_VERSION: toolchains.pythonBuildTools?.ruff,
    HATCHLING_VERSION: toolchains.pythonBuildTools?.hatchling,
  };
  // The line is printed to be pasted into a shell: no value may carry anything a shell reads. The
  // Node version is no build argument, but the expected name of its image is made from it.
  for (const [k, v] of [["NODE_IMAGE (its version)", node], ...Object.entries(values)]) {
    if (!v || !/^[\w.]+$/.test(v))
      throw new Error(`build arg ${k} could not be read from its source (${v})`);
  }
  // Name and tag as expected, pinned by digest. The node tag must carry the version
  // toolchains.json names, so the two files cannot drift apart unnoticed.
  const pinnedNode = /^node:([\w.]+)-bookworm-slim@/.exec(baseImages?.nodeBuild?.reference)?.[1];
  if (pinnedNode && pinnedNode !== node) {
    throw new Error(
      `build arg NODE_IMAGE: distribution/containers/base-images.json pins Node ${pinnedNode}, ` +
        `distribution/toolchains.json names ${node}; change both together`,
    );
  }
  const images = {
    UBUNTU_IMAGE: [baseImages?.webRuntime?.reference, "ubuntu:24.04"],
    NODE_IMAGE: [baseImages?.nodeBuild?.reference, `node:${node}-bookworm-slim`],
  };
  for (const [k, [reference, name]] of Object.entries(images)) {
    const [tag, digest, ...rest] = String(reference).split("@");
    if (tag !== name || !/^sha256:[0-9a-f]{64}$/.test(digest ?? "") || rest.length > 0)
      throw new Error(`build arg ${k} could not be read from its source (${reference})`);
  }
  const { image, platform } = variantFor(amd64);
  return [
    "build",
    ...platformArgs(platform),
    "-f",
    "tools/dev/gates.Dockerfile",
    "-t",
    image,
    ...Object.entries(images).flatMap(([k, [v]]) => ["--build-arg", `${k}=${v}`]),
    ...Object.entries(values).flatMap(([k, v]) => ["--build-arg", `${k}=${v}`]),
    ".",
  ];
}

const PLACE_LOST = "EPLACELOST";
const CALL_CUT = "ECALLCUT";

export function timedOut(r) {
  return r.error?.code === "ETIMEDOUT";
}

// Takes a place, does `work(id, clock)` in it and removes the own container, whatever happens.
// The time limit counts from here, not from the start of the waiting. `work` gives
// `clock.left()` to its docker call as timeout. `docker` as for takePlace, and:
//   hold(id)     → notes that the place is taken now
//   release(id)  → removes the own container
//   gone(id)     → whether the own container no longer exists; asked only after a command
//                  that failed, so that a 137 of Docker's own is not taken for the command's
export async function inPlace({ max, minutes, docker, work }) {
  const id = await takePlace({ max, docker });
  if (id === null) return { status: null, error: { code: PLACE_LOST } };
  const end = docker.now() + minutes * MINUTE;
  // A timer takes whole milliseconds, and 0 would mean no limit.
  const clock = {
    left: () => Math.max(1, Math.ceil(end - docker.now())),
    expired: () => docker.now() >= end,
  };
  try {
    await docker.hold(id);
    const r = await work(id, clock);
    // A container removed under a running command ends it like a kill (F-511-5).
    if (r.status !== 0 && !timedOut(r) && (await docker.gone(id))) {
      return { status: null, error: { code: PLACE_LOST, during: true } };
    }
    return r;
  } finally {
    await docker.release(id);
  }
}

// What the end of the command means: its own exit code, or no result at all.
export function outcome(r, minutes) {
  if (timedOut(r)) {
    return { code: EXIT_TIME_LIMIT, note: `stopped after ${minutes} min, this is NOT a result` };
  }
  if (r.error?.code === CALL_CUT) {
    return {
      code: EXIT_PLACE_LOST,
      note:
        "the docker call of the command ended, but the command did not say that it had, " +
        "this is NOT a result",
    };
  }
  if (r.error?.code === PLACE_LOST && r.error.during) {
    return {
      code: EXIT_PLACE_LOST,
      note:
        "this run's container went away while the command ran (did Docker restart?), " +
        "this is NOT a result",
    };
  }
  if (r.error?.code === PLACE_LOST) {
    return {
      code: EXIT_PLACE_LOST,
      note:
        "this run's container is gone (did Docker restart?), the command did not run, " +
        "this is NOT a result",
    };
  }
  return { code: r.status ?? 1, note: null };
}

// The pid of gate.mjs itself. A caller may hold another one: Volta's `node` is a launcher that
// starts the real one and does not pass a SIGTERM on (F-621s3-2). On Windows a kill gives
// gate.mjs no chance to remove its container, so the hint names what does.
export function stopHint(pid, platform = process.platform) {
  return `pid ${pid} (stop with: ${platform === "win32" ? "Ctrl+C" : `kill ${pid}`})`;
}

export function logLine(kind, { sha, dirty, time, pid, cmd, exit, note }) {
  return kind === "start"
    ? `SHA ${sha} dirty=${dirty} start ${time} ${stopHint(pid)} cmd: ${cmd}`
    : `SHA ${sha} dirty=${dirty} end ${time} exit ${exit}${note ? ` -- ${note}` : ""}`;
}

// The log's line on the image a run used, which the command alone does not tell: the tag asked
// for, then the id and platform of the image behind the run's own container. The tag may have
// been rebuilt while the run waited for its place, so the container is asked, not the tag.
//   containerImage   result of `docker inspect -f {{.Image}} <container>`
//   platformOf(id)   result of `docker image inspect -f {{.Os}}/{{.Architecture}} <id>`
export async function imageLine(tag, containerImage, platformOf) {
  const said = (r) => (r.status === 0 && String(r.stdout ?? "").trim()) || null;
  const id = said(containerImage);
  return `image ${tag} ${id ?? "id unknown"} ${(id && said(await platformOf(id))) ?? "platform unknown"}`;
}

// ---- side effects below ----

function sh(cmd, args, opts = {}) {
  return spawnSync(cmd, args, { encoding: "utf8", ...opts });
}

const MAX_TIMER = 2 ** 31 - 1;

// spawnSync without the blocking: the same result object, and `timeout` ends the process with
// `killSignal` and gives an ETIMEDOUT error. stdin is empty unless `stdio` says otherwise.
function run(cmd, args, { timeout, killSignal = "SIGTERM", ...options } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], ...options });
    } catch (error) {
      resolve({ status: null, stdout: "", stderr: "", error });
      return;
    }
    const text = { stdout: "", stderr: "" };
    let timer;
    const end = (status, error, signal = null) => {
      clearTimeout(timer);
      resolve({ status, signal, ...text, ...(error ? { error } : {}) });
    };
    for (const name of ["stdout", "stderr"]) {
      child[name]?.setEncoding("utf8").on("data", (part) => (text[name] += part));
    }
    child.on("error", (error) => end(null, error));
    child.on("close", (code, signal) => end(code, undefined, signal));
    if (timeout) {
      timer = setTimeout(
        () => {
          child.kill(killSignal);
          // A process the killed one started may hold the pipes open: do not wait for "close".
          child.stdout?.destroy();
          child.stderr?.destroy();
          end(null, Object.assign(new Error(`${cmd} timed out`), { code: "ETIMEDOUT" }));
        },
        Math.min(timeout, MAX_TIMER),
      );
    }
  });
}

// `run` in a process group of its own, so that Ctrl+C in a terminal does not cut off the start of
// the own container before its id is known, nor its removal. The child joins its own group itself,
// just after it was started: a signal before that ends it, but then docker has not run yet. Not on
// Windows, where that opens a console window.
function runApart(cmd, args, options) {
  return run(cmd, args, { ...options, detached: process.platform !== "win32" });
}

// Set by the first signal. From then on only the signal handler acts: what the run itself waits
// for never comes back, so it starts nothing more and cannot exit before the handler is done.
let stopping = false;
async function unlessStopping(promise) {
  const value = await promise;
  return stopping ? new Promise(() => {}) : value;
}

function dockerCall(cmd, args, options) {
  return unlessStopping(run(cmd, args, options));
}

function pause() {
  return unlessStopping(delay(LOOK_SECONDS * 1000));
}

// A question to Docker, or a small order: it answers in time or counts as unanswered.
export function ask(args, call = dockerCall, timeout = DOCKER_ANSWER_MINUTES * MINUTE) {
  return call("docker", args, { timeout, killSignal: "SIGKILL" });
}

// How often a call that a signal ended is made again. The number only keeps something that ends
// every call from holding gate.mjs for good.
const SIGNAL_TRIES = 20;

// A signal to the process group ends git as well. It is asked again, so that a further Ctrl+C does
// not cost a stopped run the end line of its log and the list of changed files (F-621s7-1). Unlike
// `docker rm` it can be cut as long as it runs, so a key held down can use the tries up (F-621s8-1).
function git(args, cwd) {
  let r;
  for (let i = 0; i < SIGNAL_TRIES; i++) {
    r = sh("git", args, { cwd });
    if (!r.signal) break;
  }
  if (r.status !== 0) {
    const why = r.signal ? "interrupted by repeated signals" : r.stderr;
    throw new Error(`git ${args.join(" ")} failed: ${why}`);
  }
  // Not trim(): the first line of `git status --porcelain` may start with a space.
  return r.stdout.trimEnd();
}

function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

// Some Docker CLIs answer `info --format` with exit 0 and an empty server version when the
// daemon cannot be reached (seen on the Linux CI runner): no version means no Docker.
export function dockerUnreachable(info) {
  if (timedOut(info)) return `no answer within ${DOCKER_ANSWER_MINUTES} min`;
  if (info.error) return info.error.message;
  if (info.status !== 0 || !String(info.stdout ?? "").trim()) {
    return info.stderr || "no server version";
  }
  return null;
}

async function requireDocker() {
  const detail = dockerUnreachable(await ask(["info", "--format", "{{.ServerVersion}}"]));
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
  if (host.platform !== "darwin") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      return stat
        .slice(stat.lastIndexOf(")") + 1)
        .trim()
        .split(/\s+/)[19];
    } catch (e) {
      if (e.code === "ENOENT" && existsSync("/proc/self/stat")) return null;
    }
  }
  const r = host.run("ps", ["-o", "lstart=", "-p", String(pid)]);
  // Cut off, by a Ctrl+C for instance, or not started: no proof of death either (F-621s1-4).
  if (r.error || r.signal || r.status === null) return START_UNREADABLE;
  return (r.stdout ?? "").trim() || null;
}

const hostSys = {
  kill: (pid, sig) => process.kill(pid, sig),
  processStart: (pid) => processStart(pid),
};

// One memory for both places of a run.
export const hostAlive = rememberingAlive(hostSys, () => Date.now());

function realDocker(startArgs) {
  return {
    async start() {
      ownRun = ask(startArgs, runApart);
      const r = await unlessStopping(ownRun);
      if (timedOut(r)) {
        // Its id is unknown, so it is not removed here. Once this process has ended, the next
        // gate run takes a container that did start for a dead run's and removes it.
        console.error(dockerMissingMessage("no answer to docker run"));
        process.exit(EXIT_NO_DOCKER);
      }
      if (r.status !== 0) {
        console.error(
          `gate: could not start a gate container; is the image built? See tools/dev/GATES.md.\n${r.stderr}`,
        );
        process.exit(r.status ?? 1);
      }
      const id = containerId(r);
      if (id === null) {
        console.error(
          `gate: docker run gave no container id but "${r.stdout.trim()}"; nothing was run.`,
        );
        process.exit(1);
      }
      return id;
    },
    async list() {
      return placesFrom(
        await ask(["ps", "-q", "--no-trunc", "--filter", `label=${RUN_LABEL}`]),
        (ids) => ask(["inspect", "-f", INSPECT_FORMAT, ...ids]),
      );
    },
    async remove(id) {
      await ask(["rm", "-f", id]);
    },
    async hold(id) {
      await ask(["rename", id, placeName(id, Date.now())]);
    },
    release: () => unlessStopping(removeOwn()),
    async gone(id) {
      const r = await ask(["inspect", "-f", "{{.State.Running}}", id]);
      // Only a clear "it runs" keeps the result. An error, a timeout or a daemon that is
      // restarting ("Cannot connect to the Docker daemon") counts as gone (F-511-7).
      return !(r.status === 0 && !timedOut(r) && String(r.stdout ?? "").trim() === "true");
    },
    now: () => Date.now(),
    alive: hostAlive,
    sleep: pause,
    say(text) {
      console.error(text);
    },
  };
}

// The id `docker run -d` printed. Everything later is done to it, removal included: it must be
// one container's.
function containerId(r) {
  const id = r.status === 0 ? r.stdout.trim() : "";
  return /^[0-9a-f]{64}$/.test(id) ? id : null;
}

// The `docker run` of this run's own container, waiting or at work, until it is removed.
let ownRun = null;
async function removeOwn() {
  const id = ownRun && containerId(await ownRun);
  if (id && !(await removed(id))) {
    console.error(`gate: Docker did not confirm the removal of this run's container ${id}.`);
  }
  ownRun = null;
}

// Removes the own container. A call that a signal to the process group ended has not asked Docker
// (see runApart), so it is made again: a second Ctrl+C cannot leave the container behind
// (F-621s6-1). All tries together have the time of one question, since a signal to `docker rm`
// itself may end a call that has waited for its answer (F-621s7-2).
async function removed(id) {
  const end = Date.now() + DOCKER_ANSWER_MINUTES * MINUTE;
  for (let i = 0; i < SIGNAL_TRIES; i++) {
    const left = end - Date.now();
    if (left <= 0) break;
    const r = await ask(["rm", "-f", id], runApart, left);
    if (!r.signal) return r.status === 0 || /No such container/i.test(r.stderr);
  }
  return false;
}

// What runGate wants done once the container of a run stopped by a signal is gone.
let whenStopped = () => {};
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, async () => {
    if (stopping) return;
    stopping = true;
    if (ownRun) console.error(`gate: ${signal}; stops when Docker has removed the container.`);
    try {
      await removeOwn();
      whenStopped(signal);
    } catch (e) {
      console.error(`gate: ${e.message}`);
    } finally {
      process.exit(EXIT_STOPPED);
    }
  });
}

// Ends the log's output with a newline, so that the end line stands on its own.
function endsWithNewline(file) {
  const fd = openSync(file, "r");
  try {
    const last = Buffer.alloc(1);
    const { size } = fstatSync(fd);
    return size === 0 || (readSync(fd, last, 0, 1, size - 1) === 1 && last[0] === 10);
  } finally {
    closeSync(fd);
  }
}

async function main() {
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
      baseImages: JSON.parse(
        readFileSync(path.join(repo, "distribution/containers/base-images.json"), "utf8"),
      ),
      pythonVersion: process.env.QUILTOR_GATES_PYTHON || undefined,
      amd64: opts.amd64,
    });
    console.log(`docker ${args.join(" ")}`);
    return;
  }
  const { cwd, top, hostRoot } = callersPlaces(git, process.cwd());
  const containerCwd = toContainerPath(hostRoot, cwd);
  const workTree = toContainerPath(hostRoot, top);
  // Refused before Docker is asked anything (F-496-4).
  if (workTree === CONTAINER_ROOT) {
    console.error(MAIN_CHECKOUT_MESSAGE);
    process.exit(EXIT_USAGE);
  }
  console.error(`gate: ${stopHint(process.pid)}`);
  await requireDocker();
  const limits = readLimits(readFileSync(path.join(here, "gates.limits.json"), "utf8"));
  const hash = variantFor(opts.amd64).nmKey(
    lockHash(readFileSync(path.join(top, "package-lock.json"))),
  );
  const pid = process.pid;
  let plan;
  try {
    plan = planArgs({
      hostRoot,
      workTreeHost: top,
      limits,
      hash,
      pid,
      processStart,
      command: opts.command,
      amd64: opts.amd64,
    });
  } catch (e) {
    console.error(e.message);
    process.exit(EXIT_USAGE);
  }

  process.exit(await runGate({ opts, limits, plan, hash, containerCwd, workTree }, realIo));
}

// The changed files after a stopped run. The limit kills the container, so a command that
// changes files for a while, as mutate.mjs does, cannot put them back (F-511-1).
export function leftBehind(before, after) {
  if (after.length === 0) return "gate: the worktree has no changed files.";
  return [
    "gate: the stopped command may have left changes behind. Nothing was restored; changed files now:",
    ...after.map((l) => `  ${l}${before.includes(l) ? "   (listed before the run, too)" : ""}`),
  ].join("\n");
}

// Fills node_modules, runs the command and ends the log; returns the exit code. `io` is
// injected for the tests (realIo below):
//   git(args)                git in the caller's folder, its output
//   docker(args, options)    one docker call that may take long, a result of `run`
//   ask(args)                a question to Docker, a result of `run`
//   place(startArgs)         the `docker` of inPlace for a container started with these
//   image(id, tag)           the log's line on the image of the container `id`
//   filled(hash, variant)    whether node_modules for this lock file are complete already
//   onStop(fn)               fn(signal) is called when a signal has ended the run
//   out(text), err(text)
// docker, ask, image and filled may return promises.
export async function runGate({ opts, limits, plan, hash, containerCwd, workTree }, io) {
  const minutes = opts.maxMinutes ?? limits.maxMinutes;
  const changed = () => io.git(["status", "--porcelain"]).split("\n").filter(Boolean);
  const sha = io.git(["rev-parse", "HEAD"]);
  const before = changed();
  const dirty = before.length;
  let logFile = null;
  if (opts.log) {
    mkdirSync(opts.log.dir, { recursive: true });
    logFile = path.join(opts.log.dir, `${opts.log.name}-${sha.slice(0, 8)}.log`);
    writeFileSync(
      logFile,
      `${logLine("start", { sha, dirty, time: stamp(), pid: process.pid, cmd: opts.command.join(" ") })}\n`,
    );
  }
  let commandStarted = false;
  // The end line of the log and the exit code. `note`: why the code is not the command's.
  const finish = ({ code, note }) => {
    if (note) io.err(`gate: ${note}.`);
    const cutOff =
      code === EXIT_TIME_LIMIT ||
      code === EXIT_PLACE_LOST ||
      (code === EXIT_STOPPED && commandStarted);
    if (cutOff && note) {
      io.err(leftBehind(before, changed()));
    }
    if (logFile) {
      const end = io.git(["rev-parse", "HEAD"]);
      const dirty2 = changed().length;
      const line = logLine("end", { sha: end, dirty: dirty2, time: stamp(), exit: code, note });
      appendFileSync(logFile, `${endsWithNewline(logFile) ? "" : "\n"}${line}\n`);
      io.out(`${opts.log.name} exit ${code} ${logFile}`);
      if (!note && (end !== sha || dirty !== 0 || dirty2 !== 0)) {
        io.out(`INVALID: tree not clean or commit changed (dirty ${dirty} -> ${dirty2})`);
        return EXIT_INVALID;
      }
    }
    return code;
  };

  io.onStop((signal) =>
    finish({
      code: EXIT_STOPPED,
      note: `stopped by ${signal}, ${commandStarted ? "" : "the command did not run, "}this is NOT a result`,
    }),
  );

  const populated = (await io.filled(hash, variantFor(opts.amd64)))
    ? { status: 0 }
    : await inPlace({
        max: limits.maxRuns,
        minutes,
        docker: io.place(plan.populate),
        work(id, clock) {
          const inBox = (script, ...args) =>
            io.ask(["exec", "-w", workTree, id, "sh", "-c", script, "gate", ...args]);
          const fill = recorded(["sh", "-c", POPULATE_SCRIPT, "populate", hash]);
          return populateUntilDone({
            run: async () =>
              confirmed(
                await io.docker(["exec", "-w", workTree, id, ...fill], {
                  stdio: "inherit",
                  timeout: clock.left(),
                  killSignal: "SIGKILL",
                }),
                id,
                io,
              ),
            owner: async () =>
              ownerFrom(
                await inBox(`cat "/nm/$1.lock/owner" 2>/dev/null || test -d "/nm/$1.lock"`, hash),
              ),
            running: async (owner) => ownerRunning(owner, await io.ask(["ps", "-q", "--no-trunc"])),
            clear: (owner) => inBox(CLEAR_STALE_LOCK_SCRIPT, hash, owner),
            sleep: pause,
            say: (text) => io.err(text),
            expired: clock.expired,
          });
        },
      });
  if (populated.status !== 0) {
    const { code, note } = outcome(populated, minutes);
    return finish({
      code,
      note: note ?? "npm ci in the node_modules volume failed, the command did not run",
    });
  }

  const r = await inPlace({
    max: limits.maxRuns,
    minutes,
    docker: io.place(plan.run),
    async work(id, clock) {
      const args = execArgs({
        id,
        containerCwd,
        command: recorded(opts.command),
        cpus: limits.cpus,
      });
      if (logFile) appendFileSync(logFile, `${await io.image(id, variantFor(opts.amd64).image)}\n`);
      // The log grows while the command runs, so a slow step can be seen in it.
      const out = logFile ? openSync(logFile, "a") : "inherit";
      commandStarted = true;
      try {
        const ended = await io.docker(args, {
          stdio: [logFile ? "ignore" : "inherit", out, out],
          timeout: clock.left(),
          killSignal: "SIGKILL",
        });
        return await confirmed(ended, id, io);
      } finally {
        if (logFile) closeSync(out);
      }
    },
  });
  return finish(outcome(r, minutes));
}

export const realIo = {
  git: (args) => git(args, process.cwd()),
  docker: (args, options) => dockerCall("docker", args, options),
  ask,
  place: realDocker,
  image: async (id, tag) =>
    imageLine(tag, await ask(["inspect", "-f", "{{.Image}}", id]), (image) =>
      ask(["image", "inspect", "-f", "{{.Os}}/{{.Architecture}}", image]),
    ),
  filled: async (hash, { image, platform }) =>
    (await ask(filledArgs(hash, image, platform))).status === 0,
  onStop: (fn) => {
    whenStopped = fn;
  },
  out: (text) => console.log(text),
  err: (text) => console.error(text),
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await main();
