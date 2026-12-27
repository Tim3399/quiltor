import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { checkWorldCreation, closeWorldCreationParser } from "./e2e_world_creation.mjs";

const scratch = [];
after(() => {
  closeWorldCreationParser();
  for (const directory of scratch) rmSync(directory, { recursive: true, force: true });
});

function check(source, pending = []) {
  const root = mkdtempSync(join(tmpdir(), "quiltor-world-creation-"));
  scratch.push(root);
  const file = "tests/e2e/a.spec.ts";
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), source);
  return checkWorldCreation(root, [file], pending);
}

const IMPORT = 'import { createTestWorld } from "./support/world-fixture";\n';
const inTest = (body) => `${IMPORT}test("a", async ({ page }) => {\n${body}\n});\n`;
const CALL = '  await createTestWorld(page, "A");';

test("a bare call is refused with its line, a reason right above accepts it", () => {
  assert.match(check(inTest(CALL))[0], /a\.spec\.ts:3 creates a world without a reason/);
  assert.deepEqual(check(inTest(`  // world: exact counts.\n${CALL}`)), []);
  assert.deepEqual(check(inTest(`  // world: exact counts\n  // in an empty list.\n${CALL}`)), []);
});

test("a reason that is empty, a TODO or not right above does not count", () => {
  for (const comment of ["// world:", "// world: TODO", "// world: x\n\n", "// exact counts"]) {
    assert.equal(check(inTest(`  ${comment}\n${CALL}`)).length, 1, comment);
  }
});

test("multi-line calls, aliases and namespaces are seen, comments and strings are not", () => {
  const multi = '  const world = await createTestWorld(\n    page,\n    "A",\n  );';
  assert.equal(check(inTest(multi)).length, 1);
  assert.equal(
    check('import { createTestWorld as make } from "./x";\nawait make(page);\n').length,
    1,
  );
  assert.equal(check('import * as f from "./x";\nawait f.createTestWorld(page);\n').length, 1);
  assert.deepEqual(
    check(`${IMPORT}// createTestWorld(page)\nconst a = "createTestWorld()";\n`),
    [],
  );
});

test("a pending spec is left out, and reported once it needs no entry", () => {
  assert.deepEqual(check(inTest(CALL), ["tests/e2e/a.spec.ts"]), []);
  assert.match(check(IMPORT, ["tests/e2e/a.spec.ts"])[0], /needs no entry/);
});

test("a working file with CRLF line ends is read like any other", () => {
  const crlf = (source) => source.replaceAll("\n", "\r\n");
  assert.deepEqual(check(crlf(inTest(`  // world: exact counts.\n${CALL}`))), []);
  assert.match(check(crlf(inTest(CALL)))[0], /a\.spec\.ts:3 creates/);
});
