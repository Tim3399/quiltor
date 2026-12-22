/**
 * The ratchet behind the design-debt checks: per-file counts of named items in named categories,
 * compared exactly against a checked-in baseline manifest.
 */
import { existsSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { normalizedPath } from "./source.mjs";

const schemaVersion = 1;

function sameArray(left, right) {
  return (
    Array.isArray(left) &&
    Array.isArray(right) &&
    left.length === right.length &&
    left.every((item, index) => item === right[index])
  );
}

function plainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function emptyCounts(names) {
  return Object.fromEntries(names.map((name) => [name, 0]));
}

function compactCounts(counts, names) {
  return Object.fromEntries(
    names.filter((name) => counts[name] > 0).map((name) => [name, counts[name]]),
  );
}

/** Put arrays that fit into 100 columns on one line, as Biome does. */
function formatJson(value) {
  const lines = JSON.stringify(value, null, 2).split("\n");
  const formatted = [];
  for (let index = 0; index < lines.length; index += 1) {
    const opening = /^(\s*)("(?:\\.|[^"\\])+"):\s*\[$/u.exec(lines[index]);
    if (!opening) {
      formatted.push(lines[index]);
      continue;
    }
    let closing = index + 1;
    while (closing < lines.length && !new RegExp(`^${opening[1]}\\][,]?$`).test(lines[closing])) {
      closing += 1;
    }
    if (closing >= lines.length) {
      formatted.push(lines[index]);
      continue;
    }
    const arrayLines = lines.slice(index, closing + 1);
    arrayLines[arrayLines.length - 1] = arrayLines.at(-1).replace(/,$/u, "");
    const values = JSON.parse(arrayLines.join("\n").slice(lines[index].indexOf("[")));
    const comma = lines[closing].trimEnd().endsWith(",") ? "," : "";
    const inline = `${opening[1]}${opening[2]}: [${values
      .map((item) => JSON.stringify(item))
      .join(", ")}]${comma}`;
    if (inline.length > 100) formatted.push(...lines.slice(index, closing + 1));
    else formatted.push(inline);
    index = closing;
  }
  return `${formatted.join("\n")}\n`;
}

/**
 * `categories` maps each category to its item names. `countingUnit`, if given, is stored in the
 * manifest and enforced. `name` (as it starts a message and as it stands inside one) and `report`
 * hold the texts that differ between the checks.
 */
export function createDebtRatchet({
  categories,
  scope,
  updateCommand,
  countingUnit,
  isSourceFile,
  fileKind,
  name: [title, inner],
  describeChange,
  report,
}) {
  const entries = Object.entries(categories);
  const unit = countingUnit === undefined ? {} : { countingUnit };

  const emptyDebt = () =>
    Object.fromEntries(entries.map(([category, names]) => [category, emptyCounts(names)]));

  function compactDebt(debt) {
    const compact = {};
    for (const [category, names] of entries) {
      const counts = compactCounts(debt[category], names);
      if (Object.keys(counts).length) compact[category] = counts;
    }
    return compact;
  }

  const hasDebt = (debt) =>
    entries.some(([category]) => Object.keys(debt[category] || {}).length > 0);

  function discover(repositoryRoot) {
    const files = [];
    function visit(directory) {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = resolve(directory, entry.name);
        if (entry.isDirectory()) visit(path);
        else if (entry.isFile() && isSourceFile(path)) files.push(path);
      }
    }
    for (const root of scope.roots) {
      const directory = resolve(repositoryRoot, root);
      if (!existsSync(directory)) throw new Error(`${title} scope is missing: ${root}`);
      visit(directory);
    }
    return files.sort((left, right) => normalizedPath(left).localeCompare(normalizedPath(right)));
  }

  function createManifest(files) {
    const normalizedFiles = {};
    for (const file of Object.keys(files).sort()) {
      const debt = compactDebt(
        Object.fromEntries(
          entries.map(([category, names]) => [
            category,
            { ...emptyCounts(names), ...(files[file][category] || {}) },
          ]),
        ),
      );
      if (hasDebt(debt)) normalizedFiles[normalizedPath(file)] = debt;
    }
    return {
      schemaVersion,
      generatedBy: updateCommand,
      scope: {
        roots: [...scope.roots],
        extensions: [...scope.extensions],
        excluded: [...scope.excluded],
      },
      categories: Object.fromEntries(entries.map(([category, names]) => [category, [...names]])),
      ...unit,
      files: normalizedFiles,
    };
  }

  function manifestViolations(manifest) {
    const violations = [];
    if (!plainObject(manifest)) return ["manifest must be a JSON object"];
    if (manifest.schemaVersion !== schemaVersion) {
      violations.push(`schemaVersion must be ${schemaVersion}`);
    }
    if (manifest.generatedBy !== updateCommand) {
      violations.push(`generatedBy must be ${JSON.stringify(updateCommand)}`);
    }
    for (const key of ["roots", "extensions", "excluded"]) {
      if (!sameArray(manifest.scope?.[key], scope[key])) {
        violations.push(`scope.${key} does not match the enforced scanner scope`);
      }
    }
    for (const [category, names] of entries) {
      if (!sameArray(manifest.categories?.[category], names)) {
        violations.push(`categories.${category} does not match the enforced debt categories`);
      }
    }
    if (countingUnit !== undefined && manifest.countingUnit !== countingUnit) {
      violations.push("countingUnit does not match the enforced scanner semantics");
    }
    if (!plainObject(manifest.files)) {
      violations.push("files must be an object");
      return violations;
    }

    const fileNames = Object.keys(manifest.files);
    if (!sameArray(fileNames, [...fileNames].sort()))
      violations.push("files must be sorted by path");
    for (const file of fileNames) {
      const debt = manifest.files[file];
      if (file.includes("\\") || !scope.roots.some((root) => file.startsWith(`${root}/`))) {
        violations.push(`${file}: path must be normalized and stay inside the scanner scope`);
      }
      if (!isSourceFile(file)) {
        violations.push(`${file}: baseline entries must be productive ${fileKind} files`);
      }
      if (!plainObject(debt)) {
        violations.push(`${file}: debt entry must be an object`);
        continue;
      }
      const unknownCategories = Object.keys(debt).filter(
        (category) => !Object.hasOwn(categories, category),
      );
      if (unknownCategories.length) {
        violations.push(`${file}: unknown debt categories ${unknownCategories.join(", ")}`);
      }
      let items = 0;
      for (const [category, names] of entries) {
        const counts = debt[category];
        if (counts === undefined) continue;
        if (!plainObject(counts)) {
          violations.push(`${file}: ${category} must be an object`);
          continue;
        }
        for (const [name, count] of Object.entries(counts)) {
          items += 1;
          if (!names.includes(name)) violations.push(`${file}: unknown ${category} item ${name}`);
          if (!Number.isInteger(count) || count <= 0) {
            violations.push(`${file}: ${category}.${name} must be a positive integer`);
          }
        }
      }
      if (items === 0)
        violations.push(`${file}: debt-free files must not be stored in the baseline`);
    }
    return violations;
  }

  function assertValid(manifest, heading) {
    const violations = manifestViolations(manifest);
    if (violations.length) throw new Error(`${heading}:\n${violations.join("\n")}`);
  }

  function parseManifest(source) {
    let manifest;
    try {
      manifest = JSON.parse(source);
    } catch (error) {
      throw new Error(`${title} baseline is not valid JSON: ${error.message}`);
    }
    assertValid(manifest, `Invalid ${inner} baseline`);
    return manifest;
  }

  /** Serialize deterministically in the repository's Biome-compatible JSON layout. */
  function serializeManifest(manifest) {
    assertValid(manifest, `Invalid ${inner} manifest`);
    return formatJson(manifest);
  }

  const countFor = (manifest, file, category, name) =>
    manifest.files[file]?.[category]?.[name] || 0;

  /** Compare exact per-file ceilings. Reductions also fail until explicitly ratcheted down. */
  function compare({ baseline, current }) {
    assertValid(baseline, "Invalid baseline");
    assertValid(current, "Invalid current inventory");

    const increases = [];
    const reductions = [];
    const files = [
      ...new Set([...Object.keys(baseline.files), ...Object.keys(current.files)]),
    ].sort();
    for (const file of files) {
      for (const [category, names] of entries) {
        for (const name of names) {
          const allowed = countFor(baseline, file, category, name);
          const actual = countFor(current, file, category, name);
          if (actual === allowed) continue;
          const change = {
            file,
            category,
            name,
            allowed,
            actual,
            newFile: !Object.hasOwn(baseline.files, file),
          };
          (actual > allowed ? increases : reductions).push(change);
        }
      }
    }
    return { ok: increases.length === 0 && reductions.length === 0, increases, reductions };
  }

  function formatReport(result) {
    if (result.ok) return report.matches;
    const line = (tag, change) =>
      `- [${tag}] ${change.file}: ${describeChange(change)} ${change.allowed} -> ${change.actual}`;
    const lines = [report.failed];
    if (result.increases.length) {
      lines.push("", report.increased);
      for (const change of result.increases) {
        const newFile = change.newFile ? " (new file carrying debt)" : "";
        lines.push(`${line(report.increaseTag, change)}${newFile}`);
      }
    }
    if (result.reductions.length) {
      lines.push("", report.reduced);
      for (const change of result.reductions) lines.push(line("Update the baseline", change));
      lines.push("", `Update the baseline: ${updateCommand}`);
    }
    return lines.join("\n");
  }

  /** The number of files with debt and the total count per category. */
  function summarize(manifest) {
    const summary = { files: Object.keys(manifest.files).length };
    for (const [category] of entries) {
      summary[category] = Object.values(manifest.files)
        .flatMap((debt) => Object.values(debt[category] || {}))
        .reduce((sum, count) => sum + count, 0);
    }
    return summary;
  }

  return {
    emptyDebt,
    compactDebt,
    hasDebt,
    discover,
    createManifest,
    manifestViolations,
    parseManifest,
    serializeManifest,
    compare,
    formatReport,
    summarize,
  };
}
