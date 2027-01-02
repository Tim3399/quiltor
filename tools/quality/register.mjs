// Shared reconciliation for the quality registers (T-281 platform branches, T-283 design
// exceptions). A scanner produces findings; the register lists what is allowed, with a reason.
// This module only compares the two. It does not scan and does not validate the schema: the
// register is a contract fixture, so `check:contracts` holds it to its schema.

import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, statSync } from "node:fs";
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
    // No baseline counts a kind outside the list.
    if (!kinds.includes(entry.kind)) {
      violations.push({
        type: "invalid-kind",
        entry,
        message: `invalid-kind: ${describeKey(entry)} needs one of ${kinds.join(", ")}`,
      });
    }
    // Without a number, "more" and "fewer" are both false and any count would pass.
    if (!Number.isInteger(entry.count) || entry.count < 1) {
      violations.push({
        type: "invalid-count",
        entry,
        message: `invalid-count: ${describeKey(entry)} needs a positive count`,
      });
    }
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
  for (const kind of kinds) {
    const ceiling = register.baseline?.[kind];
    // Without a number, "above" and "below" are both false and any total would pass.
    if (!Number.isInteger(ceiling) || ceiling < 0) {
      violations.push({
        type: "invalid-baseline",
        kind,
        message: `invalid-baseline: the ${kind} baseline needs a number, not ${JSON.stringify(ceiling)}`,
      });
    }
    if (perKind[kind] > ceiling) {
      violations.push({
        type: "baseline-exceeded",
        kind,
        message: `baseline-exceeded: ${perKind[kind]} ${kind} entries, baseline ${ceiling}; raise the baseline or use an adapter capability`,
      });
    } else if (perKind[kind] < ceiling) {
      violations.push({
        type: "baseline-below",
        kind,
        message: `baseline-below: ${perKind[kind]} ${kind} entries, baseline ${ceiling}; lower the baseline`,
      });
    }
  }
  return { violations, perKind };
}

export function formatViolations(title, violations) {
  return `${title} (${violations.length}):\n${violations.map((item) => `- ${item.message}`).join("\n")}`;
}

function posix(path) {
  return path.split(sep).join("/");
}

// What .gitignore ignores, for a tree without .git: these names anywhere, those at the root only.
const SKIP_ANYWHERE = new Set(["node_modules", ".git", "__pycache__"]);
const SKIP_AT_ROOT = new Set(["dist", "target", ".claude", "runtime"]);

export function isExempt(file, exempt) {
  return exempt.some((rule) => matchesExempt(file, rule.path));
}

function matchesExempt(file, pattern) {
  if (pattern.endsWith("/")) return file.startsWith(pattern);
  const name = file.slice(file.lastIndexOf("/") + 1);
  return globSegment(pattern.slice("**/".length)).test(name);
}

function globSegment(pattern) {
  const source = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*");
  return new RegExp(`^${source}$`);
}

/** A file name as text; one that is not UTF-8 is an error, never a file silently left out. */
function fileName(bytes) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`A file name is not valid UTF-8: ${bytes.toString("latin1")}`);
  }
}

function gitList(root, args) {
  const output = execFileSync("git", ["ls-files", "-z", ...args], {
    cwd: root,
    maxBuffer: 64 * 1024 * 1024,
  });
  const names = [];
  for (let start = 0; start < output.length; ) {
    const end = output.indexOf(0, start);
    names.push(fileName(output.subarray(start, end)));
    start = end + 1;
  }
  return names;
}

/** Git's view of the tree: tracked plus untracked, honouring .gitignore, without deleted ones. */
function gitFiles(root) {
  const deleted = new Set(gitList(root, ["--deleted"]));
  const listed = gitList(root, ["--cached", "--others", "--exclude-standard"]);
  // A file link is not read through, as in the walk without .git: it can lead out of the tree.
  const isLink = (file) =>
    lstatSync(resolve(root, file), { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
  return [...new Set(listed)].filter((file) => !deleted.has(file) && !isLink(file));
}

/** Git's files of the tree, or null without a .git; one reading serves a whole check run. */
export function trackedFiles(root) {
  return existsSync(resolve(root, ".git")) ? gitFiles(root) : null;
}

/**
 * Exempt paths that no file matches any more. Only a git tree can tell: the Docker build leaves
 * whole exempt folders out of its context.
 */
export function staleExemptions(root, exempt, files = trackedFiles(root)) {
  if (!files) return [];
  return exempt
    .filter((rule) => !files.some((file) => matchesExempt(file, rule.path)))
    .map((rule) => ({
      type: "stale-exempt",
      message: `stale-exempt: ${rule.path} matches no file; remove it from scope.exempt`,
    }));
}

/**
 * The files a register scans: git's view of the tree when there is a .git (a directory, or a
 * file in a linked worktree); the filesystem only when there is none, as in a Docker build.
 */
export function listRegisterFiles(root, { extensions, exempt }, tracked = trackedFiles(root)) {
  const wanted = (file) =>
    extensions.some((extension) => file.toLowerCase().endsWith(extension)) &&
    !isExempt(file, exempt);
  if (tracked) {
    const files = tracked.filter(wanted);
    const missing = files.find((file) => !existsSync(resolve(root, file)));
    if (missing) throw new Error(`git lists a file that is not on disk: ${missing}`);
    return files.sort();
  }
  const files = [];
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true, encoding: "buffer" })) {
      const name = fileName(entry.name);
      const absolute = resolve(directory, name);
      const path = posix(relative(root, absolute));
      if (entry.isDirectory()) {
        const atRoot = path === name;
        if (SKIP_ANYWHERE.has(name)) continue;
        if (atRoot && (SKIP_AT_ROOT.has(name) || name.startsWith(".venv"))) continue;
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
