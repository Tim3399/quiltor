import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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
