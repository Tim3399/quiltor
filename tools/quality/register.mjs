// Shared reconciliation for the quality registers (T-281 platform branches, T-283 design
// exceptions). A scanner produces findings; the register lists what is allowed, with a reason.
// This module only compares the two. It does not scan and does not validate the schema: the
// register is a contract fixture, so `check:contracts` holds it to its schema.

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { relative, resolve, sep } from "node:path";

const KEY_FIELDS = Object.freeze(["file", "symbol", "kind", "pattern"]);

export function registerKey(item) {
  return KEY_FIELDS.map((field) => item[field]).join("\u0000");
}

function describeKey(item) {
  return `${item.file} :: ${item.symbol} [${item.kind}] ${item.pattern}`;
}

/** Fold findings into one row per key with the number of occurrences. */
export function aggregateFindings(findings) {
  const rows = new Map();
  for (const finding of findings) {
    const key = registerKey(finding);
    const row = rows.get(key);
    if (row) {
      row.count += 1;
      row.lines.push(finding.line);
    } else {
      rows.set(key, {
        file: finding.file,
        symbol: finding.symbol,
        kind: finding.kind,
        pattern: finding.pattern,
        count: 1,
        lines: [finding.line],
      });
    }
  }
  return [...rows.values()].sort(compareRows);
}

export function compareRows(left, right) {
  for (const field of KEY_FIELDS) {
    const order = String(left[field]).localeCompare(String(right[field]), "en");
    if (order) return order;
  }
  return 0;
}

/**
 * Compare findings with the register. Every deviation is a violation, in both directions:
 * an unregistered finding, an orphaned entry, a count above or below the registered one,
 * and an entry total per kind above or below the baseline.
 */
export function reconcileRegister({ findings, register, kinds }) {
  const violations = [];
  const found = new Map(aggregateFindings(findings).map((row) => [registerKey(row), row]));
  const entries = new Map();
  for (const entry of register.entries ?? []) {
    const key = registerKey(entry);
    if (entries.has(key)) {
      violations.push({
        type: "duplicate",
        entry,
        message: `registered twice: ${describeKey(entry)}`,
      });
      continue;
    }
    entries.set(key, entry);
  }

  for (const [key, row] of found) {
    const entry = entries.get(key);
    if (!entry) {
      violations.push({
        type: "unregistered",
        finding: row,
        message: `unregistered: ${describeKey(row)} (${row.count}x, line ${row.lines.join(", ")})`,
      });
    } else if (row.count > entry.count) {
      violations.push({
        type: "count-exceeded",
        finding: row,
        entry,
        message: `count-exceeded: ${describeKey(row)} found ${row.count}x, registered ${entry.count}x (line ${row.lines.join(", ")})`,
      });
    } else if (row.count < entry.count) {
      violations.push({
        type: "count-below",
        finding: row,
        entry,
        message: `count-below: ${describeKey(row)} found ${row.count}x, registered ${entry.count}x; lower the count`,
      });
    }
  }
  for (const [key, entry] of entries) {
    if (!found.has(key)) {
      violations.push({
        type: "orphaned",
        entry,
        message: `orphaned: ${describeKey(entry)} has no finding; remove the entry`,
      });
    }
  }

  const perKind = Object.fromEntries(kinds.map((kind) => [kind, 0]));
  for (const entry of entries.values()) perKind[entry.kind] = (perKind[entry.kind] ?? 0) + 1;
  for (const kind of Object.keys(perKind)) {
    const ceiling = register.baseline?.[kind] ?? 0;
    if (perKind[kind] > ceiling) {
      violations.push({
        type: "baseline-exceeded",
        kind,
        message: `baseline-exceeded: ${perKind[kind]} ${kind} entries, baseline ${ceiling}`,
      });
    } else if (perKind[kind] < ceiling) {
      violations.push({
        type: "baseline-below",
        kind,
        message: `baseline-below: ${perKind[kind]} ${kind} entries, baseline ${ceiling}; lower the baseline`,
      });
    }
  }
  return { violations, perKind, rows: [...found.values()] };
}

export function formatViolations(title, violations) {
  return `${title} (${violations.length}):\n${violations.map((item) => `- ${item.message}`).join("\n")}`;
}

/**
 * A first register skeleton from the current findings. Reasons already present are kept.
 * Only for the initial inventory; the check itself never writes the register.
 */
export function registerSkeleton({ findings, register, reasonFields }) {
  const previous = new Map((register.entries ?? []).map((entry) => [registerKey(entry), entry]));
  const entries = aggregateFindings(findings).map((row) => {
    const old = previous.get(registerKey(row));
    const entry = {
      file: row.file,
      symbol: row.symbol,
      kind: row.kind,
      pattern: row.pattern,
      count: row.count,
    };
    for (const [field, fallback] of Object.entries(reasonFields)) {
      entry[field] = old?.[field] ?? fallback;
    }
    if (old?.task) entry.task = old.task;
    return entry;
  });
  const baseline = {};
  for (const entry of entries) baseline[entry.kind] = (baseline[entry.kind] ?? 0) + 1;
  return { ...register, baseline: sortObject({ ...register.baseline, ...baseline }), entries };
}

function sortObject(value) {
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b, "en")));
}

function posix(path) {
  return path.split(sep).join("/");
}

const FILESYSTEM_SKIP = Object.freeze([
  "node_modules",
  "dist",
  "target",
  ".git",
  ".claude",
  "runtime",
]);

export function isExempt(file, exempt) {
  return exempt.some((rule) => matchesExempt(file, rule.path));
}

function matchesExempt(file, pattern) {
  if (pattern.endsWith("/")) return file.startsWith(pattern);
  if (pattern.startsWith("**/")) {
    const tail = pattern.slice(3);
    const name = file.slice(file.lastIndexOf("/") + 1);
    return globSegment(tail).test(name);
  }
  return file === pattern;
}

function globSegment(pattern) {
  const source = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*");
  return new RegExp(`^${source}$`);
}

/**
 * The files a register scans: git's view of the tree (tracked plus untracked, honouring
 * .gitignore) when there is a .git (a directory, or a file in a linked worktree); the
 * filesystem only when there is none, as in a Docker build. Exempt prefixes are dropped
 * while listing, and paths the index still holds but the disk no longer has are skipped.
 */
export function listRegisterFiles(root, { extensions, exempt }) {
  const wanted = (file) =>
    extensions.some((extension) => file.toLowerCase().endsWith(extension)) &&
    !isExempt(file, exempt);
  if (existsSync(resolve(root, ".git"))) {
    const output = execFileSync(
      "git",
      ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
      { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    );
    const files = new Set(
      output
        .split("\u0000")
        .filter(Boolean)
        .filter(wanted)
        .filter((file) => existsSync(resolve(root, file))),
    );
    return [...files].sort();
  }
  const files = [];
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const absolute = resolve(directory, entry.name);
      const path = posix(relative(root, absolute));
      if (entry.isDirectory()) {
        if (FILESYSTEM_SKIP.includes(entry.name) || entry.name.startsWith(".venv")) continue;
        if (isExempt(`${path}/`, exempt)) continue;
        visit(absolute);
      } else if (entry.isFile() && wanted(path)) {
        files.push(path);
      }
    }
  };
  if (statSync(root).isDirectory()) visit(root);
  return files.sort();
}
