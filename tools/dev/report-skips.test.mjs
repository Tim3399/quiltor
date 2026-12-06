import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { skipsOf } from "./report-skips.mjs";

const MODULE = "tests.python.test_restore_full_disk";
const NAME = "test_the_old_state_survives_and_the_restore_works_once_there_is_room";
const WHERE = `${MODULE}.RestoreOnAFullDiskTests.${NAME}`;

const skipped = [
  `${NAME} (${WHERE}) ... skipped 'no user namespaces here and QUILTOR_TEST_SMALL_DISK is not set'`,
  "test_other (tests.python.test_other.OtherTests.test_other) ... skipped 'elsewhere'",
].join("\n");
const passed = [
  `${NAME} (${WHERE}) ... ok`,
  "test_other (tests.python.test_other.OtherTests.test_other) ... skipped 'elsewhere'",
].join("\n");

test("finds the skip of the named module and nothing of others", () => {
  assert.deepEqual(skipsOf(skipped, [MODULE]), [
    {
      test: WHERE,
      reason: "no user namespaces here and QUILTOR_TEST_SMALL_DISK is not set",
    },
  ]);
});

test("reports nothing when the named module ran", () => {
  assert.deepEqual(skipsOf(passed, [MODULE]), []);
});

test("a skip becomes a warning and a summary line, and the step stays green", () => {
  const folder = mkdtempSync(join(tmpdir(), "report-skips-"));
  const log = join(folder, "suite.log");
  const summary = join(folder, "summary.md");
  writeFileSync(log, skipped);
  writeFileSync(summary, "");
  const out = execFileSync(
    process.execPath,
    [join(import.meta.dirname, "report-skips.mjs"), log, MODULE],
    { env: { ...process.env, GITHUB_STEP_SUMMARY: summary }, encoding: "utf8" },
  );
  assert.match(out, /^::warning title=Test skipped::tests\.python\.test_restore_full_disk\./m);
  assert.match(readFileSync(summary, "utf8"), /was skipped: no user namespaces/);

  writeFileSync(log, passed);
  writeFileSync(summary, "");
  const clean = execFileSync(
    process.execPath,
    [join(import.meta.dirname, "report-skips.mjs"), log, MODULE],
    { env: { ...process.env, GITHUB_STEP_SUMMARY: summary }, encoding: "utf8" },
  );
  assert.doesNotMatch(clean, /::warning/);
  assert.equal(readFileSync(summary, "utf8"), "");
});

function report(log, ...flags) {
  const folder = mkdtempSync(join(tmpdir(), "report-skips-"));
  const file = join(folder, "suite.log");
  const summary = join(folder, "summary.md");
  writeFileSync(file, log);
  writeFileSync(summary, "");
  const run = spawnSync(
    process.execPath,
    [join(import.meta.dirname, "report-skips.mjs"), ...flags, file, MODULE],
    { env: { ...process.env, GITHUB_STEP_SUMMARY: summary }, encoding: "utf8" },
  );
  return { status: run.status, out: run.stdout, summary: readFileSync(summary, "utf8") };
}

test("with --fail-on-skip a skip is an error and fails the step", () => {
  const { status, out, summary } = report(skipped, "--fail-on-skip");
  assert.equal(status, 1);
  assert.match(out, /^::error title=Test skipped::tests\.python\.test_restore_full_disk\./m);
  assert.doesNotMatch(out, /::warning/);
  assert.match(summary, /^- :x: .*was skipped: no user namespaces/m);
});

test("with --fail-on-skip a run without a skip stays green", () => {
  const { status, out, summary } = report(passed, "--fail-on-skip");
  assert.equal(status, 0);
  assert.doesNotMatch(out, /::(error|warning)/);
  assert.equal(summary, "");
});

test("without the switch a skip is only a warning and the step stays green", () => {
  const { status, out, summary } = report(skipped);
  assert.equal(status, 0);
  assert.doesNotMatch(out, /::error/);
  assert.match(summary, /^- :warning: /m);
});
