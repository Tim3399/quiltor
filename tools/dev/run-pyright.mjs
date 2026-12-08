import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/*
 * Runs the npm-pinned pyright against an interpreter that carries the project's dependencies.
 *
 * pyright resolves third-party imports through a Python interpreter. Left alone it picks a
 * bare `python` from PATH, which CLAUDE.md warns may be one without them. python.mjs already
 * knows how to choose the right one (`--needs typer`), so this script asks it for that
 * interpreter's sys.executable instead of repeating the choice, and hands the path to pyright.
 *
 * pyright is found through package resolution rather than a fixed node_modules path. That is
 * also what lets knip see the dependency being used.
 *
 * pyright evaluates `sys.platform` for the platform it runs on, so `ctypes.windll` is fine on
 * Windows and an error on Linux. Checking only the host's platform would let a Linux-only
 * error through a local `npm run check` and surface in CI, so every run checks Windows, Linux
 * and Darwin, in parallel, and is red when any of them is. A caller that passes
 * `--pythonplatform` itself gets exactly that one platform and nothing else.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PLATFORMS = ["Windows", "Linux", "Darwin"];

/**
 * Runs one child and collects its output. Resolves with the exit code and the signal: a child
 * killed by a signal (the OOM killer sends SIGKILL) has code null, and that must not be lost.
 */
export function runChild(command, args, { onSpawn, ...options } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
    onSpawn?.(child);
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("error", (error) => resolve({ code: null, signal: null, error, output }));
    child.on("close", (code, signal) => resolve({ code, signal, output }));
  });
}

/** Why a child did not succeed, in words; null when it did. */
export function describeFailure({ code, signal, error, output }) {
  if (code === 0 && !signal && !error) return null;
  const parts = [];
  if (error) parts.push(`could not run: ${error.message}`);
  if (signal) parts.push(`killed by ${signal}`);
  else if (!error) parts.push(`exit code ${code}`);
  if (signal === "SIGKILL") parts.push("possibly the OOM killer");
  if (!output || output.trim() === "") parts.push("no output");
  return parts.join(", ");
}

/** Report lines for the per-platform results; a FAILED line always carries its reason. */
export function formatResults(results) {
  const lines = [];
  const failed = [];
  for (const result of results) {
    const reason = describeFailure(result);
    if (reason === null) {
      lines.push(`pyright ${result.platform}: ok`);
      continue;
    }
    failed.push(result.platform);
    lines.push(`pyright ${result.platform}: FAILED (${reason})`);
    if (result.output) lines.push(result.output.replace(/\n$/, ""));
  }
  return { lines, failed };
}

async function main() {
  const require = createRequire(import.meta.url);
  const manifestPath = require.resolve("pyright/package.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const entry = join(dirname(manifestPath), manifest.bin.pyright);

  const probe = spawnSync(
    process.execPath,
    [
      join(ROOT, "tools", "dev", "python.mjs"),
      "--needs",
      "typer",
      "-c",
      "import sys; print(sys.executable)",
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
  );
  if (probe.status !== 0) {
    process.exit(probe.status ?? 1);
  }
  const python = probe.stdout.trim();
  const passthrough = process.argv.slice(2);

  const pinsPlatform = passthrough.some(
    (arg) => arg === "--pythonplatform" || arg.startsWith("--pythonplatform="),
  );

  if (pinsPlatform) {
    const run = spawnSync(process.execPath, [entry, "--pythonpath", python, ...passthrough], {
      cwd: ROOT,
      stdio: "inherit",
    });
    if (run.signal) console.error(`pyright: killed by ${run.signal}`);
    process.exit(run.status ?? 1);
  }

  const check = async (platform) => ({
    platform,
    ...(await runChild(
      process.execPath,
      [entry, "--pythonpath", python, "--pythonplatform", platform, ...passthrough],
      { cwd: ROOT },
    )),
  });

  const results = await Promise.all(PLATFORMS.map(check));
  const { lines, failed } = formatResults(results);
  for (const line of lines) console.log(line);
  if (failed.length > 0) console.error(`pyright failed on: ${failed.join(", ")}`);
  process.exit(failed.length > 0 ? 1 : 0);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  await main();
}
