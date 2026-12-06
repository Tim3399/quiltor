#!/usr/bin/env node
// Makes a skipped test visible in CI (T-479): reads the output of `python -m unittest -v`,
// finds the skips of the named modules and reports each as a `::warning::` annotation and a
// line in $GITHUB_STEP_SUMMARY. It never fails the step; whether a skip should is not decided.
//
//   node tools/dev/report-skips.mjs <unittest-log> <module> [<module> ...]

import { appendFileSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// `test_name (tests.python.test_module.Class.test_name) ... skipped 'reason'`
const SKIPPED = /^(\S+) \(([\w.]+)\)(?: \.\.\.)? skipped (?:'(.*)'|"(.*)")?/;

/** The skips of the given modules, as { test, reason }. */
export function skipsOf(log, modules) {
  const found = [];
  for (const line of log.split(/\r?\n/)) {
    const match = SKIPPED.exec(line.trim());
    if (!match) continue;
    const [, name, where, single, double] = match;
    if (!modules.some((module) => where === module || where.startsWith(`${module}.`))) continue;
    // Python 3.11+ names the test in full inside the parentheses; older ones name the class.
    const test = where.endsWith(`.${name}`) ? where : `${where}.${name}`;
    found.push({ test, reason: single ?? double ?? "" });
  }
  return found;
}

function main(argv) {
  const [logPath, ...modules] = argv;
  if (!logPath || modules.length === 0) {
    console.error("usage: report-skips.mjs <unittest-log> <module> [<module> ...]");
    return 2;
  }
  const skips = skipsOf(readFileSync(logPath, "utf8"), modules);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  for (const { test, reason } of skips) {
    console.log(`::warning title=Test skipped::${test} was skipped: ${reason}`);
    if (summary) appendFileSync(summary, `- :warning: \`${test}\` was skipped: ${reason}\n`);
  }
  if (skips.length === 0) console.log(`no skips in ${modules.join(", ")}`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main(process.argv.slice(2));
}
