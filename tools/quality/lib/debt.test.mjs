import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";
import { createDebtRatchet } from "./debt.mjs";
import { normalizedPath } from "./source.mjs";

const categories = { shapes: ["circle", "square"], colors: ["red"] };
const scope = { roots: ["src/a", "src/b"], extensions: [".x"], excluded: ["none"] };
const options = {
  categories,
  scope,
  updateCommand: "update-it",
  countingUnit: "one per shape",
  isSourceFile: (file) => file.endsWith(".x"),
  fileKind: "X",
  name: ["Shape debt", "shape debt"],
  describeChange: (change) => `${change.category} ${change.name}`,
  report: {
    matches: "matches",
    failed: "failed",
    increased: "increased:",
    increaseTag: "New",
    reduced: "reduced:",
  },
};
const ratchet = createDebtRatchet(options);
const valid = () =>
  ratchet.createManifest({
    "src/a/one.x": { shapes: { circle: 2, square: 1 } },
    "src/b/two.x": { shapes: { circle: 1 }, colors: { red: 4 } },
  });

test("names every rule a malformed manifest breaks", () => {
  assert.deepEqual(ratchet.manifestViolations(valid()), []);
  const cases = [
    [(m) => (m.schemaVersion = 2), "schemaVersion must be 1"],
    [(m) => (m.generatedBy = "by hand"), 'generatedBy must be "update-it"'],
    ...["roots", "extensions", "excluded"].map((key) => [
      (m) => m.scope[key].push("more"),
      `scope.${key} does not match the enforced scanner scope`,
    ]),
    ...["shapes", "colors"].map((key) => [
      (m) => m.categories[key].push("more"),
      `categories.${key} does not match the enforced debt categories`,
    ]),
    [
      (m) => (m.countingUnit = "another"),
      "countingUnit does not match the enforced scanner semantics",
    ],
    [(m) => (m.files = []), "files must be an object"],
    [
      (m) => (m.files = Object.fromEntries(Object.entries(m.files).reverse())),
      "files must be sorted by path",
    ],
    [
      (m) => (m.files = { "other/one.x": { colors: { red: 1 } } }),
      "other/one.x: path must be normalized and stay inside the scanner scope",
    ],
    [
      (m) => (m.files = { "src/a/one\\two.x": { colors: { red: 1 } } }),
      "src/a/one\\two.x: path must be normalized and stay inside the scanner scope",
    ],
    [
      (m) => (m.files = { "src/a/one.y": { colors: { red: 1 } } }),
      "src/a/one.y: baseline entries must be productive X files",
    ],
    [(m) => (m.files["src/a/one.x"] = 3), "src/a/one.x: debt entry must be an object"],
    [(m) => (m.files["src/a/one.x"].sizes = {}), "src/a/one.x: unknown debt categories sizes"],
    [(m) => (m.files["src/a/one.x"].colors = []), "src/a/one.x: colors must be an object"],
    [(m) => (m.files["src/a/one.x"].colors = { blue: 1 }), "src/a/one.x: unknown colors item blue"],
    [
      (m) => (m.files["src/a/one.x"].colors = { red: 0 }),
      "src/a/one.x: colors.red must be a positive integer",
    ],
    [
      (m) => (m.files["src/a/one.x"] = {}),
      "src/a/one.x: debt-free files must not be stored in the baseline",
    ],
  ];
  for (const [damage, expected] of cases) {
    const manifest = valid();
    damage(manifest);
    assert.deepEqual(ratchet.manifestViolations(manifest), [expected]);
  }
});

test("asks no counting unit of a check that has none", () => {
  const plain = createDebtRatchet({ ...options, countingUnit: undefined });
  const manifest = plain.createManifest({});
  assert.equal(Object.hasOwn(manifest, "countingUnit"), false);
  assert.deepEqual(plain.manifestViolations(manifest), []);
});

test("compare, serialize and parse refuse an invalid manifest", () => {
  const good = valid();
  const bad = { ...valid(), schemaVersion: 2 };
  const rule = "schemaVersion must be 1";
  assert.throws(() => ratchet.compare({ baseline: bad, current: good }), {
    message: `Invalid baseline:\n${rule}`,
  });
  assert.throws(() => ratchet.compare({ baseline: good, current: bad }), {
    message: `Invalid current inventory:\n${rule}`,
  });
  assert.throws(() => ratchet.serializeManifest(bad), {
    message: `Invalid shape debt manifest:\n${rule}`,
  });
  assert.throws(() => ratchet.parseManifest(JSON.stringify(bad)), {
    message: `Invalid shape debt baseline:\n${rule}`,
  });
  assert.throws(
    () => ratchet.parseManifest("{"),
    /^Error: Shape debt baseline is not valid JSON: /,
  );
  assert.deepEqual(ratchet.parseManifest(ratchet.serializeManifest(good)), good);
});

test("discovery refuses a missing scan root and sorts what it finds", (t) => {
  const root = mkdtempSync(join(tmpdir(), "quiltor-debt-ratchet-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "src/a"), { recursive: true });
  assert.throws(() => ratchet.discover(root), { message: "Shape debt scope is missing: src/b" });
  mkdirSync(join(root, "src/b"));
  // Directory order puts capitals first; the result is sorted as text is.
  for (const file of ["src/a/B.x", "src/a/a.x", "src/a/c.y"]) writeFileSync(join(root, file), "");
  assert.deepEqual(
    ratchet.discover(root).map((file) => normalizedPath(relative(root, file))),
    ["src/a/a.x", "src/a/B.x"],
  );
});

test("the report lists each increase and marks a file that is new to the baseline", () => {
  const baseline = valid();
  const current = ratchet.createManifest({
    ...baseline.files,
    "src/a/one.x": { shapes: { circle: 3, square: 1 } },
    "src/b/new.x": { colors: { red: 1 } },
  });
  assert.equal(
    ratchet.formatReport(ratchet.compare({ baseline, current })),
    [
      "failed",
      "",
      "increased:",
      "- [New] src/a/one.x: shapes circle 2 -> 3",
      "- [New] src/b/new.x: colors red 0 -> 1 (new file carrying debt)",
    ].join("\n"),
  );
});

test("the summary counts the files and the total of each category", () => {
  assert.deepEqual(ratchet.summarize(valid()), { files: 2, shapes: 4, colors: 4 });
});
