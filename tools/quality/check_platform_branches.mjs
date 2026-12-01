import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  platformBranchKinds,
  platformBranchesRegisterPath,
  scanPlatformBranches,
} from "./platform_branches.mjs";
import { formatViolations, reconcileRegister, registerSkeleton } from "./register.mjs";

const root = process.cwd();
const args = process.argv.slice(2);
const skeleton = args.includes("--write-skeleton");
const force = args.includes("--force");
const timed = args.includes("--timings");
const registerFile = resolve(root, platformBranchesRegisterPath);

try {
  const started = performance.now();
  const register = JSON.parse(readFileSync(registerFile, "utf8"));
  const { findings, timings, fileCount } = await scanPlatformBranches(root, register);
  if (skeleton) {
    // Only for the first inventory. Never overwrites written reasons without --force.
    if ((register.entries ?? []).length && !force) {
      throw new Error(
        `${platformBranchesRegisterPath} already has entries; pass --force to rewrite it`,
      );
    }
    const next = registerSkeleton({
      findings,
      register,
      reasonFields: { reason: "no reason found, candidate for removal" },
    });
    for (const kind of platformBranchKinds) next.baseline[kind] ??= 0;
    next.baseline = Object.fromEntries(
      platformBranchKinds.map((kind) => [kind, next.baseline[kind]]),
    );
    writeFileSync(registerFile, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    console.log(`Wrote ${next.entries.length} entries to ${platformBranchesRegisterPath}.`);
  } else {
    const result = reconcileRegister({ findings, register, kinds: platformBranchKinds });
    const total = performance.now() - started;
    if (timed) {
      const parts = Object.entries(timings)
        .map(([name, ms]) => `${name} ${(ms / 1000).toFixed(2)} s`)
        .join(", ");
      console.log(
        `Platform-branch scan: ${(total / 1000).toFixed(2)} s over ${fileCount} files (${parts}).`,
      );
    }
    if (result.violations.length) {
      console.error(formatViolations("Platform-branch register violations", result.violations));
      console.error(
        `Each branch on OS, CPU, webview engine or desktop-vs-browser needs an entry with a reason in ${platformBranchesRegisterPath}.`,
      );
      process.exitCode = 1;
    } else {
      const counts = platformBranchKinds
        .map((kind) => `${result.perKind[kind]} ${kind}`)
        .join(", ");
      console.log(`Platform-branch register holds: ${counts}.`);
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
