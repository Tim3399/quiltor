import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { analyzeCssDesignDebtSource, discoverCssDesignDebtFiles } from "./css_design_debt.mjs";
import {
  analyzeDesignExceptionsSource,
  createFixedOverlayVisitor,
  designExceptionKinds,
  designExceptionsRegisterPath,
} from "./design_exceptions.mjs";
import {
  closeDesignSystemDebtParser,
  compareDesignSystemDebt,
  designSystemDebtBaselineUpdateCommand,
  formatDesignSystemDebtReport,
  parseDesignSystemDebtManifest,
  scanDesignSystemDebt,
  serializeDesignSystemDebtManifest,
  summarizeDesignSystemDebt,
} from "./design_system_debt.mjs";
import { formatViolations, reconcileRegister, registerSkeleton } from "./register.mjs";

const repositoryRoot = process.cwd();
const baselinePath = join(repositoryRoot, "tools", "quality", "design-system-debt-baseline.json");
const args = process.argv.slice(2);
const writeBaseline = args.length === 1 && args[0] === "--write-baseline";
// T-283: only for the first inventory of contracts/design-exceptions.json; never overwrites
// written reasons without --force.
const writeExceptions = args[0] === "--write-exceptions-skeleton";
const force = args.includes("--force");
const timed = args.includes("--timings");
const knownArgs = new Set([
  "--write-baseline",
  "--write-exceptions-skeleton",
  "--force",
  "--timings",
]);

/** T-283: the design-exception findings, TSX on the trees this scan parsed anyway, plus CSS. */
function checkDesignExceptions(tsxFindings, tsxMilliseconds) {
  const started = performance.now();
  const findings = [...tsxFindings];
  for (const file of discoverCssDesignDebtFiles(repositoryRoot)) {
    const path = relative(repositoryRoot, file).split(sep).join("/");
    analyzeCssDesignDebtSource({
      file: path,
      source: readFileSync(file, "utf8"),
      visitor: createFixedOverlayVisitor(path, findings),
    });
  }
  const registerFile = join(repositoryRoot, designExceptionsRegisterPath);
  const register = JSON.parse(readFileSync(registerFile, "utf8"));
  if (writeExceptions) {
    if ((register.entries ?? []).length && !force) {
      throw new Error(
        `${designExceptionsRegisterPath} already has entries; pass --force to rewrite it`,
      );
    }
    const next = registerSkeleton({
      findings,
      register,
      reasonFields: {
        reason: "no reason found, candidate for removal",
        decision: "use-existing-later",
      },
    });
    next.baseline = Object.fromEntries(
      designExceptionKinds.map((kind) => [kind, next.baseline[kind] ?? 0]),
    );
    writeFileSync(registerFile, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    console.log(`Wrote ${next.entries.length} entries to ${designExceptionsRegisterPath}.`);
    return;
  }
  const result = reconcileRegister({ findings, register, kinds: designExceptionKinds });
  if (timed) {
    const total = tsxMilliseconds + performance.now() - started;
    console.log(
      `Design-exception analysis: ${(total / 1000).toFixed(2)} s on top of the debt scan.`,
    );
  }
  if (result.violations.length) {
    console.error(formatViolations("Design-exception register violations", result.violations));
    console.error(
      `Each own dialog, menu, overlay, portal or styled surface needs an entry with a reason and a decision in ${designExceptionsRegisterPath}.`,
    );
    process.exitCode = 1;
  } else {
    const counts = designExceptionKinds.map((kind) => `${result.perKind[kind]} ${kind}`).join(", ");
    console.log(`Design-exception register holds: ${counts}.`);
  }
}

if (args.some((arg) => !knownArgs.has(arg)) || (writeBaseline && args.length !== 1)) {
  console.error(
    `Usage: node tools/quality/check_design_system_debt.mjs [--write-baseline | --write-exceptions-skeleton [--force]] [--timings]`,
  );
  process.exitCode = 2;
} else {
  try {
    const tsxFindings = [];
    let tsxMilliseconds = 0;
    const current = scanDesignSystemDebt(repositoryRoot, {
      onSourceFile(path, sourceFile) {
        const started = performance.now();
        tsxFindings.push(...analyzeDesignExceptionsSource({ file: path, sourceFile }));
        tsxMilliseconds += performance.now() - started;
      },
    });
    if (!writeBaseline) checkDesignExceptions(tsxFindings, tsxMilliseconds);
    if (!existsSync(baselinePath)) {
      if (!writeBaseline) {
        throw new Error(
          `Design-system debt baseline is missing. Create it with: ${designSystemDebtBaselineUpdateCommand}`,
        );
      }
      writeFileSync(baselinePath, serializeDesignSystemDebtManifest(current), "utf8");
      console.log(`Created ${baselinePath}.`);
    } else {
      const baseline = parseDesignSystemDebtManifest(readFileSync(baselinePath, "utf8"));
      const result = compareDesignSystemDebt({ baseline, current });
      if (writeBaseline) {
        if (result.increases.length) {
          console.error(formatDesignSystemDebtReport(result));
          console.error("Baseline was not written because debt may never be ratcheted upward.");
          process.exitCode = 1;
        } else if (result.reductions.length) {
          writeFileSync(baselinePath, serializeDesignSystemDebtManifest(current), "utf8");
          console.log(`Updated ${baselinePath} to the lower design-debt ceiling.`);
        } else {
          console.log("Design-system debt baseline is already current.");
        }
      } else if (!result.ok) {
        console.error(formatDesignSystemDebtReport(result));
        process.exitCode = 1;
      } else {
        const totals = summarizeDesignSystemDebt(current);
        console.log(
          `Design-system debt baseline holds: ${totals.controls} raw controls and ${totals.legacyClasses} legacy class uses in ${totals.files} files.`,
        );
      }
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  } finally {
    closeDesignSystemDebtParser();
  }
}
