// Runs one heavy check inside the shared gate container "quiltor-gates" (T-496, D-568).
//
//   node tools/dev/gate.mjs [--log <dir> <name>] -- <command ...>
//   node tools/dev/gate.mjs --print-build      prints the docker build command, runs nothing
//
// All runs of all worktrees go through `docker exec` into one long-running container, so the
// CPU and memory limits in tools/dev/gates.limits.json cap their sum, not each run.
// The main checkout is mounted at /repo; every worktree under it is reachable at the same
// relative path. node_modules for Linux live in the volume quiltor-gates-nm, one directory per
// hash of package-lock.json, laid over the worktree's node_modules for this one command only
// (a private mount namespace, nothing is written to the Windows tree, no link: rule 33).
//
// If Docker is not running the script stops with exit 4. It never falls back to a local run.
// Documentation: tools/dev/GATES.md.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const CONTAINER = "quiltor-gates";
export const IMAGE = "quiltor-gates";
export const NM_VOLUME = "quiltor-gates-nm";
export const CONTAINER_ROOT = "/repo";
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

export function nodeModulesDir(hash) {
  return `/nm/${hash}`;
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

export function runArgs({ hostRoot, limits, image = IMAGE }) {
  return [
    "run",
    "-d",
    "--name",
    CONTAINER,
    "--init",
    `--cpus=${limits.cpus}`,
    `--memory=${limits.memory}`,
    `--memory-swap=${limits.memory}`,
    // unshare + mount --bind lay the node_modules volume over a worktree for one command;
    // Chromium's sandbox needs user namespaces too.
    "--cap-add=SYS_ADMIN",
    "--security-opt",
    "apparmor=unconfined",
    "--security-opt",
    "seccomp=unconfined",
    "--shm-size=1g",
    "-v",
    `${norm(hostRoot)}:${CONTAINER_ROOT}`,
    "-v",
    `${NM_VOLUME}:/nm`,
    image,
    "sleep",
    "infinity",
  ];
}

// The script that runs inside the container: install node_modules for this lock hash once
// (under a lock, so parallel first runs install only once), lay it over ./node_modules in a
// private mount namespace, then replace itself with the command.
export const INNER_SCRIPT = [
  "set -e",
  'nm="$1"; shift',
  'mkdir -p "$nm/root" node_modules',
  'if [ ! -e "$nm/.complete" ]; then',
  '  flock "$nm.lock" sh -c \'[ -e "$1/.complete" ] || { cp package.json package-lock.json "$1/root/" && npm ci --prefix "$1/root" --no-audit --no-fund && touch "$1/.complete"; }\' sh "$nm"',
  "fi",
  'mount --bind "$nm/root/node_modules" node_modules',
  'exec "$@"',
].join("\n");

export function execArgs({ containerCwd, hash, command }) {
  return [
    "exec",
    "-w",
    containerCwd,
    "-e",
    "PYTHONPATH=src",
    CONTAINER,
    "unshare",
    "--mount",
    "--propagation",
    "private",
    "sh",
    "-c",
    INNER_SCRIPT,
    "gate",
    nodeModulesDir(hash),
    ...command,
  ];
}

export function buildArgs({ toolchains, rustToolchain, packageJson, pythonVersion = "3.12.14" }) {
  const rust = /channel\s*=\s*"([^"]+)"/.exec(rustToolchain)?.[1];
  const playwright = packageJson.devDependencies?.["@playwright/test"];
  const values = {
    NODE_VERSION: toolchains.releaseToolchains?.node,
    PYTHON_VERSION: pythonVersion,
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

function ensureContainer(hostRoot, limits) {
  const info = sh("docker", ["info", "--format", "{{.ServerVersion}}"]);
  if (info.error || info.status !== 0) {
    console.error(dockerMissingMessage(info.error?.message ?? info.stderr));
    process.exit(EXIT_NO_DOCKER);
  }
  const state = sh("docker", ["inspect", "-f", "{{.State.Running}}", CONTAINER]);
  if (state.status === 0 && state.stdout.trim() === "true") return;
  if (state.status === 0) {
    const r = sh("docker", ["start", CONTAINER], { stdio: "inherit" });
    if (r.status !== 0) process.exit(r.status ?? 1);
    return;
  }
  const r = sh("docker", runArgs({ hostRoot, limits }), { stdio: "inherit" });
  if (r.status !== 0) {
    console.error(
      "gate: could not start the container; is the image built? See tools/dev/GATES.md.",
    );
    process.exit(r.status ?? 1);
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
  const limits = readLimits(readFileSync(path.join(here, "gates.limits.json"), "utf8"));
  const hash = lockHash(readFileSync(path.join(top, "package-lock.json")));
  ensureContainer(hostRoot, limits);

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
  const args = execArgs({ containerCwd, hash, command: opts.command });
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
