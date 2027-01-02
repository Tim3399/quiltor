import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/*
 * Runs one of the linters for the files outside the code: zizmor and actionlint for the
 * workflows, hadolint for the Dockerfiles, shellcheck for the shell scripts -- the two
 * dependency scanners: osv-scanner for every lockfile, cargo-deny for the Rust workspace --
 * and typos for spelling in code, comments and English docs.
 *
 *   node tools/dev/lint-tool.mjs <zizmor|actionlint|hadolint|shellcheck|osv-scanner|cargo-deny|typos>
 *
 * All seven are single binaries. The versions live in distribution/toolchains.json
 * (lintTools), and a tool that reports another version is refused rather than run: a
 * different release audits differently, and a green local run would then promise nothing
 * about CI.
 *
 * zizmor and typos come from PyPI (distribution/lint-tools.requirements.txt) and are part of
 * `npm run check`, so a missing one is an error, like a missing ruff. Their wheels install
 * only an executable and no Python module, which is why this does not go through
 * tools/dev/python.mjs: there is nothing to `import`. Instead it looks in the scripts
 * directory of the same interpreters python.mjs would try, then on PATH.
 *
 * actionlint, hadolint, shellcheck, osv-scanner and cargo-deny are standalone downloads. Without them this says so
 * and exits 0 -- CI installs them by version and checksum and runs them there. In CI a
 * missing binary is an error, so a broken install step cannot pass as a clean lint.
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const WINDOWS = process.platform === "win32";
const ARM = process.arch === "arm64";
const TOOLS = [
  "zizmor",
  "actionlint",
  "hadolint",
  "shellcheck",
  "osv-scanner",
  "cargo-deny",
  "typos",
];
// The tools that come from PyPI and therefore sit in an interpreter's scripts directory.
const PYPI_TOOLS = new Set(["zizmor", "typos"]);

const { lintTools } = JSON.parse(
  readFileSync(resolve(ROOT, "distribution/toolchains.json"), "utf8"),
);

/** The pinned version of a tool, whichever shape its toolchains.json entry has. */
export function pinnedVersion(name) {
  const entry = lintTools[name];
  return typeof entry === "string" ? entry : entry.version;
}

function releaseAsset(name, version) {
  const os = WINDOWS ? "windows" : process.platform === "darwin" ? "darwin" : "linux";
  switch (name) {
    case "actionlint":
      return (
        `https://github.com/rhysd/actionlint/releases/download/v${version}/` +
        `actionlint_${version}_${os}_${ARM ? "arm64" : "amd64"}.${WINDOWS ? "zip" : "tar.gz"}`
      );
    case "hadolint": {
      const file = WINDOWS
        ? "windows-x86_64.exe"
        : `${os === "darwin" ? "macos" : "linux"}-${ARM ? "arm64" : "x86_64"}`;
      return `https://github.com/hadolint/hadolint/releases/download/v${version}/hadolint-${file}`;
    }
    case "shellcheck": {
      const file = WINDOWS
        ? `shellcheck-v${version}.zip`
        : `shellcheck-v${version}.${os}.${ARM ? "aarch64" : "x86_64"}.tar.xz`;
      return `https://github.com/koalaman/shellcheck/releases/download/v${version}/${file}`;
    }
    case "osv-scanner": {
      const file = `${os}_${ARM ? "arm64" : "amd64"}${WINDOWS ? ".exe" : ""}`;
      return `https://github.com/google/osv-scanner/releases/download/v${version}/osv-scanner_${file}`;
    }
    case "cargo-deny": {
      const cpu = ARM ? "aarch64" : "x86_64";
      const triple = WINDOWS
        ? `${cpu}-pc-windows-msvc`
        : os === "darwin"
          ? `${cpu}-apple-darwin`
          : `${cpu}-unknown-linux-musl`;
      // cargo-deny tags its releases without the leading "v".
      return (
        `https://github.com/EmbarkStudios/cargo-deny/releases/download/${version}/` +
        `cargo-deny-${version}-${triple}.tar.gz`
      );
    }
    default:
      throw new Error(`no release asset for ${name}`);
  }
}

/** The line a person runs to get the pinned version of a tool. */
export function installHint(name) {
  const version = pinnedVersion(name);
  if (PYPI_TOOLS.has(name)) {
    const python = WINDOWS ? "py -3.12" : "python3.12";
    return (
      `${python} -m pip install --require-hashes --only-binary=:all: ` +
      "-r distribution/lint-tools.requirements.txt"
    );
  }
  const file = WINDOWS ? `${name}.exe` : name;
  // hadolint's and osv-scanner's release assets are the executable itself; the others are
  // archives.
  const bare = name === "hadolint" || name === "osv-scanner";
  const step = bare ? `save it as ${file}` : `unpack ${file} from it`;
  return `download ${releaseAsset(name, version)}, ${step} and put it on PATH`;
}

const PYTHONS = WINDOWS
  ? [
      ["py", ["-3.12"]],
      ["python", []],
      ["python3", []],
    ]
  : [
      ["python3.12", []],
      ["python3", []],
      ["python", []],
    ];

// No shell, for the reason python.mjs gives: through cmd a `-c` snippet arrives split.
function pythonScriptDirs() {
  const snippet =
    "import sysconfig,os;print(sysconfig.get_path('scripts'));" +
    "print(sysconfig.get_path('scripts',os.name+'_user'))";
  const dirs = [];
  for (const [command, prefix] of PYTHONS) {
    const run = spawnSync(command, [...prefix, "-c", snippet], { encoding: "utf8" });
    if (run.status === 0) dirs.push(...run.stdout.split(/\r?\n/u).filter(Boolean));
  }
  return dirs;
}

function onPath(name, extraDirs = []) {
  const file = WINDOWS ? `${name}.exe` : name;
  const dirs = [...extraDirs, ...(process.env.PATH ?? "").split(delimiter)];
  return dirs.map((dir) => join(dir, file)).find((candidate) => existsSync(candidate));
}

const VERSION_FLAG = {
  zizmor: "--version",
  actionlint: "-version",
  hadolint: "--version",
  shellcheck: "--version",
  "osv-scanner": "--version",
  "cargo-deny": "--version",
  typos: "--version",
};

/** Where a tool is and what it reports, or `{ missing: true }`. */
export function locate(name) {
  const path = onPath(name, PYPI_TOOLS.has(name) ? pythonScriptDirs() : []);
  if (!path) return { missing: true, text: "not found" };
  const run = spawnSync(path, [VERSION_FLAG[name]], { encoding: "utf8" });
  const output = `${run.stdout ?? ""}${run.stderr ?? ""}`;
  const found = output.match(/(\d+\.\d+\.\d+)/u)?.[1] ?? "unknown version";
  return { missing: false, path, text: found };
}

function trackedFiles(...patterns) {
  const run = spawnSync("git", ["ls-files", "-z", "--", ...patterns], {
    cwd: ROOT,
    encoding: "utf8",
  });
  if (run.status !== 0) throw new Error(`git ls-files failed: ${run.stderr}`);
  return run.stdout.split("\0").filter(Boolean);
}

/*
 * Every lockfile a release depends on, the pins of the CI steps for the schema check, the
 * brand tools and the lint tools, and those of the browser measurement. test_release.py finds a
 * tracked file of exact Python pins that is missing here. The Python locks come from the lock contract, so a lock added there is
 * scanned without touching this list. Their names end in .lock, which osv-scanner does not
 * recognise on its own, hence the explicit requirements.txt parser.
 */
function osvLockfiles() {
  const { locks } = JSON.parse(
    readFileSync(resolve(ROOT, "distribution/dependency-locks.json"), "utf8"),
  );
  return [
    "package-lock.json",
    "Cargo.lock",
    // The optional MLX runtime pins its own packages, outside the hash-locked release locks.
    "requirements.txt:src/quiltor/resources/sidecars/inference/mlx/requirements.lock",
    ...[
      ...locks.map((lock) => lock.path),
      "distribution/schema-check-tests.requirements.txt",
      "distribution/brand-tools.requirements.txt",
      "distribution/lint-tools.requirements.txt",
      "tools/evaluation/browser-inference/requirements-fidelity.txt",
    ].map((path) => `requirements.txt:${path}`),
  ];
}

/** The arguments each tool gets. Kept here so a local run and CI run the same command. */
function argumentsFor(name) {
  switch (name) {
    // --offline: the online audits need a GitHub token and would make a local run differ
    // from CI's. .github/zizmor.yml is found on its own.
    case "zizmor":
      return { args: ["--offline", "--no-progress", ".github/workflows"] };
    case "actionlint": {
      // actionlint passes each `run:` script to shellcheck. Without the pinned shellcheck it
      // still checks syntax and expressions, and says what it left out.
      const shellcheck = locate("shellcheck");
      const pinned = !shellcheck.missing && shellcheck.text === pinnedVersion("shellcheck");
      return {
        // -pyflakes= : no step uses `shell: python`; disabled so whatever pyflakes happens
        // to be installed cannot change the result.
        args: [`-shellcheck=${pinned ? shellcheck.path : ""}`, "-pyflakes="],
        note: pinned
          ? undefined
          : `shellcheck ${pinnedVersion("shellcheck")} not available, so actionlint skipped ` +
            "the run: scripts; CI checks them.",
      };
    }
    case "hadolint":
      return {
        args: [
          "--config",
          "distribution/containers/hadolint.yaml",
          ...trackedFiles("Dockerfile", "**/Dockerfile", "*.Dockerfile", "**/*.Dockerfile"),
        ],
      };
    case "shellcheck":
      return { args: trackedFiles("*.sh", "**/*.sh") };
    case "osv-scanner":
      return {
        args: [
          "scan",
          "source",
          // One config for every lock; by default osv-scanner looks next to each lockfile.
          "--config",
          resolve(ROOT, "osv-scanner.toml"),
          ...osvLockfiles().flatMap((lock) => ["-L", lock]),
        ],
      };
    // --locked: the same graph every Cargo gate builds. deny.toml is found on its own.
    case "cargo-deny":
      return { args: ["--locked", "check"] };
    // Which words are German and which files are generated is decided in _typos.toml. typos
    // skips what the ignore files exclude, so untracked scratch output does not count.
    case "typos":
      return { args: ["--config", "_typos.toml"] };
    default:
      return undefined;
  }
}

function main(argv) {
  const [name] = argv;
  const setup = argumentsFor(name);
  if (!setup || argv.length !== 1) {
    console.error(`usage: node tools/dev/lint-tool.mjs <${TOOLS.join("|")}>`);
    return 2;
  }
  const expected = pinnedVersion(name);
  const found = locate(name);
  if (found.missing) {
    if (!PYPI_TOOLS.has(name) && !process.env.CI) {
      console.log(`${name} not installed, runs in CI. To run it here: ${installHint(name)}`);
      return 0;
    }
    console.error(`${name} ${expected} is not installed. Install it with:\n  ${installHint(name)}`);
    return 1;
  }
  if (found.text !== expected) {
    console.error(
      `${name} at ${found.path} reports ${found.text}, but distribution/toolchains.json pins ` +
        `${expected}. Install the pinned version:\n  ${installHint(name)}`,
    );
    return 1;
  }
  if (setup.args.length === 0) {
    console.error(`${name}: no files to check`);
    return 1;
  }
  if (setup.note) console.log(setup.note);
  const run = spawnSync(found.path, setup.args, { cwd: ROOT, stdio: "inherit" });
  return run.status ?? 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
