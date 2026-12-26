#!/usr/bin/env node
// Makes a skipped test visible in CI (T-479): reads the output of `python -m unittest -v`,
// finds the skips of the named modules and reports each as a `::warning::` annotation and a
// line in $GITHUB_STEP_SUMMARY. With --fail-on-skip a skip is an ::error:: and fails the step:
// set it where CI provided what the test needs, so a skip there can only mean that broke (D-525).
//
//   node tools/dev/report-skips.mjs [--fail-on-skip] <unittest-log> <module> [<module> ...]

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
  const fail = argv.includes("--fail-on-skip");
  const [logPath, ...modules] = argv.filter((arg) => arg !== "--fail-on-skip");
  if (!logPath || modules.length === 0) {
    console.error(
      "usage: report-skips.mjs [--fail-on-skip] <unittest-log> <module> [<module> ...]",
    );
    return 2;
  }
  const skips = skipsOf(readFileSync(logPath, "utf8"), modules);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  const [level, mark] = fail ? ["error", ":x:"] : ["warning", ":warning:"];
  for (const { test, reason } of skips) {
    console.log(`::${level} title=Test skipped::${test} was skipped: ${reason}`);
    if (summary) appendFileSync(summary, `- ${mark} \`${test}\` was skipped: ${reason}\n`);
  }
  if (skips.length === 0) console.log(`no skips in ${modules.join(", ")}`);
  return fail && skips.length > 0 ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main(process.argv.slice(2));
}
