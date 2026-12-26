import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  platformBranchKinds,
  platformBranchesRegisterPath,
  scanPlatformBranches,
} from "./platform_branches.mjs";
import { formatViolations, reconcileRegister, staleExemptions } from "./register.mjs";

const root = process.cwd();
const args = process.argv.slice(2);
const timed = args.length === 1 && args[0] === "--timings";

async function check() {
  const started = performance.now();
  const register = JSON.parse(readFileSync(resolve(root, platformBranchesRegisterPath), "utf8"));
  const { findings, stale, timings, fileCount } = await scanPlatformBranches(root, register);
  const result = reconcileRegister({ findings, register, kinds: platformBranchKinds });
  const violations = [
    ...result.violations,
    ...stale,
    ...staleExemptions(root, register.scope.exempt),
  ];
  if (timed) {
    const total = performance.now() - started;
    const parts = Object.entries(timings)
      .map(([name, ms]) => `${name} ${(ms / 1000).toFixed(2)} s`)
      .join(", ");
    console.log(
      `Platform-branch scan: ${(total / 1000).toFixed(2)} s over ${fileCount} files (${parts}).`,
    );
  }
  if (violations.length) {
    console.error(formatViolations("Platform-branch register violations", violations));
    console.error(
      `Each branch on OS, CPU, webview engine or desktop-vs-browser needs an entry with a reason in ${platformBranchesRegisterPath}.`,
    );
    process.exitCode = 1;
  } else {
    const counts = platformBranchKinds.map((kind) => `${result.perKind[kind]} ${kind}`).join(", ");
    console.log(`Platform-branch register holds: ${counts}.`);
  }
}

if (args.length && !timed) {
  console.error("Usage: node tools/quality/check_platform_branches.mjs [--timings]");
  process.exitCode = 2;
} else {
  try {
    await check();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
