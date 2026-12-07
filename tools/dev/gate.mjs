// Runs one heavy check inside the shared gate container "quiltor-gates" (T-496, D-568).
//
//   node tools/dev/gate.mjs [--log <dir> <name>] -- <command ...>
//   node tools/dev/gate.mjs --print-build      prints the docker build command, runs nothing
//
// All runs of all worktrees go through `docker exec` into one long-running container, so the
// CPU and memory limits in tools/dev/gates.limits.json cap their sum, not each run.
// The main checkout is mounted at /repo; every worktree under it is reachable at the same
// relative path. node_modules for Linux live in the volume quiltor-gates-nm, one directory per
// hash of package-lock.json (volume-subpath), mounted at container start over
// /repo/node_modules and over every worktree's own node_modules. No link (rule 33), no extra
// capability: the container keeps Docker's default isolation.
//
// If Docker is not running the script stops with exit 4. It never falls back to a local run.
// A container that must change (lock, limits, worktrees) while checks run in it: exit 5.
// Documentation: tools/dev/GATES.md.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const CONTAINER = "quiltor-gates";
export const IMAGE = "quiltor-gates";
export const NM_VOLUME = "quiltor-gates-nm";
export const CONTAINER_ROOT = "/repo";
export const EXIT_USAGE = 2;
export const EXIT_INVALID = 3;
export const EXIT_NO_DOCKER = 4;
export const EXIT_BUSY = 5;
export const CONFIG_LABEL = "quiltor.gates.config";
// Raised whenever runArgs mounts differently, so a container started with older mounts (such
// as a writable .git before D-582) is replaced instead of started again.
export const MOUNT_LAYOUT = 2;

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
    throw new Error('gates.limits.json: memory must look like "8g"');
  }
  return limits;
}

export function dockerMissingMessage(detail) {
  return [
    "gate: Docker is not reachable, nothing was run.",
    "Start Docker Desktop and run the same command again. There is no local fallback (D-568):",
    "heavy checks run only in the container quiltor-gates. Windows-bound checks are listed in",
    "tools/dev/GATES.md.",
    detail ? `docker said: ${detail.trim()}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

// The worktrees `git worktree list --porcelain` names, without those git marks prunable
// (their folder is gone or stale): only current worktrees get a node_modules mount (D-582).
export function currentWorktrees(porcelain) {
  return porcelain
    .split(/\r?\n\r?\n/)
    .map((block) => block.split(/\r?\n/))
    .filter((lines) => !lines.some((l) => l.startsWith("prunable")))
    .map((lines) => lines.find((l) => l.startsWith("worktree ")))
    .filter(Boolean)
    .map((l) => l.slice("worktree ".length));
}

// Where the node_modules volume is mounted: over the main checkout's node_modules and over
// every worktree that has its own (Windows) node_modules, which would otherwise shadow it.
// Worktrees without one resolve upward to /repo/node_modules.
export function nodeModulesTargets(hostRoot, worktreesWithNodeModules) {
  const targets = new Set([`${CONTAINER_ROOT}/node_modules`]);
  for (const w of worktreesWithNodeModules) {
    targets.add(`${toContainerPath(hostRoot, w)}/node_modules`);
  }
  return [...targets].sort();
}

// What the running container must match: limits, lock hash and mount targets. A label on the
// container carries it.
export function containerConfig({ limits, hash, targets }) {
  return createHash("sha256")
    .update(
      JSON.stringify({
        layout: MOUNT_LAYOUT,
        cpus: limits.cpus,
        memory: limits.memory,
        hash,
        targets,
      }),
    )
    .digest("hex")
    .slice(0, 16);
}

// The container is plain: no added capability, no privileged mode, default AppArmor and
// seccomp. Every mount is set here, at start.
export function runArgs({ hostRoot, limits, hash, targets, image = IMAGE }) {
  return [
    "run",
    "-d",
    "--name",
    CONTAINER,
    "--init",
    "--label",
    `${CONFIG_LABEL}=${containerConfig({ limits, hash, targets })}`,
    `--cpus=${limits.cpus}`,
    `--memory=${limits.memory}`,
    `--memory-swap=${limits.memory}`,
    "--shm-size=1g",
    "--mount",
    `type=bind,source=${norm(hostRoot)},target=${CONTAINER_ROOT}`,
    // The repository itself is read-only: nothing in the container may write config, index or
    // refs of the shared .git (D-582).
    "--mount",
    `type=bind,source=${norm(hostRoot)}/.git,target=${CONTAINER_ROOT}/.git,readonly`,
    ...targets.flatMap((t) => [
      "--mount",
      `type=volume,source=${NM_VOLUME},target=${t},volume-subpath=${hash}/node_modules`,
    ]),
    image,
    "sleep",
    "infinity",
  ];
}

// Fills /nm/<hash>/node_modules once, in a throwaway container with the same limits and the
// checkout mounted read-only. A lock directory in the volume makes parallel first runs wait.
export const POPULATE_SCRIPT = [
  "set -e",
  'd="/nm/$1"',
  'until mkdir "$d.lock" 2>/dev/null; do echo "gate: waiting for $d.lock"; sleep 2; done',
  "trap 'rmdir \"$d.lock\"' EXIT",
  'if [ ! -e "$d/.complete" ]; then',
  '  rm -rf "$d"; mkdir -p "$d"',
  '  cp package.json package-lock.json "$d/"',
  '  cd "$d" && npm ci --no-audit --no-fund && touch .complete',
  "fi",
].join("\n");

export function populateArgs({ hostRoot, limits, hash, lockDir, image = IMAGE }) {
  return [
    "run",
    "--rm",
    `--cpus=${limits.cpus}`,
    `--memory=${limits.memory}`,
    `--memory-swap=${limits.memory}`,
    "--mount",
    `type=bind,source=${norm(hostRoot)},target=${CONTAINER_ROOT},readonly`,
    "--mount",
    `type=volume,source=${NM_VOLUME},target=/nm`,
    "-w",
    lockDir,
    image,
    "sh",
    "-c",
    POPULATE_SCRIPT,
    "populate",
    hash,
  ];
}

// A worktree's .git file names its git directory by a Windows path, which does not exist in
// the container. GIT_DIR and GIT_WORK_TREE name both by their container paths instead, so
// `git ls-files` and friends work in checks. GIT_OPTIONAL_LOCKS=0 keeps `git status` from
// rewriting the shared index with Linux stat data; safe.directory accepts the bind mount's
// owner.
export function execArgs({ containerCwd, command, gitDir, workTree }) {
  const git = gitDir
    ? [
        "-e",
        `GIT_DIR=${gitDir}`,
        "-e",
        `GIT_WORK_TREE=${workTree}`,
        "-e",
        "GIT_OPTIONAL_LOCKS=0",
        "-e",
        "GIT_CONFIG_COUNT=1",
        "-e",
        "GIT_CONFIG_KEY_0=safe.directory",
        "-e",
        "GIT_CONFIG_VALUE_0=*",
      ]
    : [];
  return ["exec", "-w", containerCwd, "-e", "PYTHONPATH=src", ...git, CONTAINER, ...command];
}

// `docker top` of an idle container lists docker-init and `sleep infinity` only. Any further
// process is a running check, and the container must not be replaced under it.
export function isIdle(topOutput) {
  const rows = topOutput.trim().split("\n").slice(1).filter(Boolean);
  return rows.length <= 2 && rows.every((r) => /docker-init|sleep infinity/.test(r));
}

export function busyMessage() {
  return [
    "gate: the container quiltor-gates runs with another lock hash, other limits or another",
    "set of worktrees, and checks are running in it. It is not replaced under them.",
    "Run the command again when they have finished (docker top quiltor-gates).",
  ].join("\n");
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

function requireDocker() {
  const info = sh("docker", ["info", "--format", "{{.ServerVersion}}"]);
  if (info.error || info.status !== 0) {
    console.error(dockerMissingMessage(info.error?.message ?? info.stderr));
    process.exit(EXIT_NO_DOCKER);
  }
}

function ensureContainer({ hostRoot, limits, hash, targets, lockDir }) {
  const want = containerConfig({ limits, hash, targets });
  const state = sh("docker", [
    "inspect",
    "-f",
    `{{.State.Running}} {{index .Config.Labels "${CONFIG_LABEL}"}}`,
    CONTAINER,
  ]);
  if (state.status === 0) {
    const [running, have] = state.stdout.trim().split(" ");
    if (have === want) {
      if (running === "true") return;
      const r = sh("docker", ["start", CONTAINER], { stdio: "inherit" });
      if (r.status !== 0) process.exit(r.status ?? 1);
      return;
    }
    if (running === "true") {
      const top = sh("docker", ["top", CONTAINER]);
      if (top.status !== 0 || !isIdle(top.stdout)) {
        console.error(busyMessage());
        process.exit(EXIT_BUSY);
      }
    }
    sh("docker", ["rm", "-f", CONTAINER], { stdio: "inherit" });
  }
  const pop = sh("docker", populateArgs({ hostRoot, limits, hash, lockDir }), { stdio: "inherit" });
  if (pop.status !== 0) {
    console.error("gate: npm ci in the node_modules volume failed; see the output above.");
    process.exit(pop.status ?? 1);
  }
  const r = sh("docker", runArgs({ hostRoot, limits, hash, targets }), { stdio: "inherit" });
  if (r.status !== 0) {
    console.error(
      "gate: could not start the container; is the image built? See tools/dev/GATES.md.",
    );
    process.exit(r.status ?? 1);
  }
}

function worktreesWithNodeModules(hostRoot, cwd) {
  const list = currentWorktrees(git(["worktree", "list", "--porcelain"], cwd));
  return list.filter((w) => {
    try {
      toContainerPath(hostRoot, w);
    } catch {
      return false;
    }
    return existsSync(path.join(w, "node_modules"));
  });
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
  requireDocker();
  const cwd = process.cwd();
  const top = git(["rev-parse", "--show-toplevel"], cwd);
  const hostRoot = path.dirname(
    path.resolve(git(["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd)),
  );
  const containerCwd = toContainerPath(hostRoot, cwd);
  const gitDir = toContainerPath(hostRoot, git(["rev-parse", "--absolute-git-dir"], cwd));
  const workTree = toContainerPath(hostRoot, top);
  const limits = readLimits(readFileSync(path.join(here, "gates.limits.json"), "utf8"));
  const hash = lockHash(readFileSync(path.join(top, "package-lock.json")));
  const targets = nodeModulesTargets(hostRoot, worktreesWithNodeModules(hostRoot, cwd));
  ensureContainer({ hostRoot, limits, hash, targets, lockDir: workTree });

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
  const args = execArgs({ containerCwd, command: opts.command, gitDir, workTree });
  let code;
  if (logFile) {
    const r = sh("docker", args, { maxBuffer: 1 << 30 });
    appendFileSync(logFile, (r.stdout ?? "") + (r.stderr ?? ""));
    code = r.status ?? 1;
  } else {
    code = sh("docker", args, { stdio: "inherit" }).status ?? 1;
  }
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
