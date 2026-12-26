/* biome-ignore-all lint/suspicious/noTemplateCurlyInString: the strings are GitHub Actions expressions such as `${{ matrix.os }}`, not template literals. */
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkVisualBaselineReach, suitePlatforms } from "./visual_baseline_reach.mjs";

const fixtureRoot = mkdtempSync(join(tmpdir(), "quiltor-baseline-reach-"));

after(() => rmSync(fixtureRoot, { recursive: true, force: true }));

const repositoryRoot = resolve(fileURLToPath(import.meta.url), "../../..");
const SPEC = "tests/e2e/visual-baseline.spec.ts";
const SNAPSHOTS = "tests/e2e/visual-baseline.spec.ts-snapshots";

function specNaming(...names) {
  return names.map((name) => `await expect(page).toHaveScreenshot("${name}.png");`).join("\n");
}

function world(
  name,
  {
    runner,
    runsSuite,
    images = ["a-wide-darwin.png"],
    spec = specNaming("a"),
    config = 'projects: [{ name: "wide" }]',
  },
) {
  const root = resolve(fixtureRoot, name);
  mkdirSync(resolve(root, ".github/workflows"), { recursive: true });
  mkdirSync(resolve(root, "tests/e2e/visual-baseline.spec.ts-snapshots"), { recursive: true });
  writeFileSync(resolve(root, SPEC), spec, "utf8");
  writeFileSync(resolve(root, "playwright.config.ts"), config, "utf8");
  for (const image of images) {
    writeFileSync(resolve(root, "tests/e2e/visual-baseline.spec.ts-snapshots", image), "", "utf8");
  }
  writeFileSync(
    resolve(root, ".github/workflows/test.yml"),
    [
      "jobs:",
      "  unit:",
      "    runs-on: ubuntu-24.04",
      "    steps:",
      "      - run: npm test",
      "  browser:",
      `    runs-on: ${runner}`,
      "    steps:",
      `      - run: ${runsSuite ? "npx playwright test" : "npm run build"}`,
      "",
    ].join("\n"),
    "utf8",
  );
  return root;
}

test("counts only jobs that actually run the suite", () => {
  const workflow = [
    "jobs:",
    "  package:",
    "    runs-on: macos-15",
    "    steps:",
    "      - run: npm run build",
    "  browser:",
    "    runs-on: ubuntu-24.04",
    "    steps:",
    "      - run: npx playwright test",
    "",
  ].join("\n");

  assert.deepEqual([...suitePlatforms([workflow])], ["linux"]);
});

test("names the platform that brings no set yet", () => {
  const root = world("without-linux", { runner: "ubuntu-24.04", runsSuite: true });
  const violations = checkVisualBaselineReach(root);

  assert.equal(violations.length, 1);
  assert.match(violations[0], /^linux: a job compares there/);
});

test("stays silent when every comparing platform has its set", () => {
  const root = world("complete", {
    runner: "macos-15",
    runsSuite: true,
  });

  assert.deepEqual(checkVisualBaselineReach(root), []);
});

test("names the images a platform is missing next to the others", () => {
  // The case the bootstrap run exists for: a design has changed and the affected images
  // were deleted per platform. "Some image is there" would have stayed silent here -- and
  // the run meant to fill the gap would have skipped itself.
  const root = world("half-a-set", {
    runner: "${{ matrix.os }}",
    runsSuite: true,
    images: ["a-wide-darwin.png", "b-wide-darwin.png", "a-wide-win32.png"],
    spec: specNaming("a", "b"),
  });
  writeFileSync(
    resolve(root, ".github/workflows/test.yml"),
    [
      "jobs:",
      "  browser:",
      "    runs-on: ${{ matrix.os }}",
      "    strategy:",
      "      matrix:",
      "        os: [macos-15, windows-2025]",
      "    steps:",
      "      - run: npx playwright test",
      "",
    ].join("\n"),
    "utf8",
  );
  const violations = checkVisualBaselineReach(root);

  assert.equal(violations.length, 1);
  assert.match(violations[0], /^win32: 1 image\(s\) the spec names are missing/);
  assert.ok(violations[0].includes("(b-wide)"), violations[0]);
});

test("reports an image the spec names and no platform has, for each platform", () => {
  // The way a design change is accepted: the images are deleted everywhere (5c9df1ee).
  const root = world("gone-everywhere", {
    runner: "${{ matrix.os }}",
    runsSuite: true,
    images: ["a-wide-darwin.png", "a-wide-linux.png", "a-wide-win32.png"],
    spec: specNaming("a", "b"),
  });
  writeFileSync(
    resolve(root, ".github/workflows/test.yml"),
    [
      "jobs:",
      "  browser:",
      "    runs-on: ${{ matrix.os }}",
      "    strategy:",
      "      matrix:",
      "        os: [macos-15, ubuntu-24.04, windows-2025]",
      "    steps:",
      "      - run: npx playwright test",
      "",
    ].join("\n"),
    "utf8",
  );
  const violations = checkVisualBaselineReach(root);

  assert.deepEqual(
    violations.map((line) => line.split(" The ")[0]),
    ["darwin", "linux", "win32"].map(
      (platform) => `${platform}: 1 image(s) the spec names are missing (b-wide).`,
    ),
  );
});

test("reads every view, theme and project from the repository's own spec and config", () => {
  const root = world("real-spec", { runner: "ubuntu-24.04", runsSuite: true, images: [] });
  copyFileSync(resolve(repositoryRoot, SPEC), resolve(root, SPEC));
  copyFileSync(
    resolve(repositoryRoot, "playwright.config.ts"),
    resolve(root, "playwright.config.ts"),
  );
  const views = [
    "assistant",
    "dialog",
    "expanded-map",
    "figures",
    "manuscript",
    "overview-favourites",
    "places",
    "timeline",
    "world-gate",
  ];
  const images = ["light", "dark"].flatMap((theme) =>
    views.flatMap((view) =>
      ["wide", "regular", "compact"].map((project) => `${theme}-${view}-${project}-linux.png`),
    ),
  );
  for (const image of images) writeFileSync(resolve(root, SNAPSHOTS, image), "", "utf8");

  assert.deepEqual(checkVisualBaselineReach(root), []);
  // Nothing committed may be unknown to the reader, or the list above has drifted.
  const committed = readdirSync(resolve(repositoryRoot, SNAPSHOTS)).filter((name) =>
    name.endsWith("-linux.png"),
  );
  assert.deepEqual(
    committed.filter((name) => !images.includes(name)),
    [],
  );

  for (const image of images) {
    rmSync(resolve(root, SNAPSHOTS, image));
    const violations = checkVisualBaselineReach(root);
    assert.equal(violations.length, 1, image);
    writeFileSync(resolve(root, SNAPSHOTS, image), "", "utf8");
  }
});

test("reports a screenshot name it cannot read instead of passing over it", () => {
  const root = world("unreadable-name", {
    runner: "macos-15",
    runsSuite: true,
    spec: `${specNaming("a")}\nawait expect(page).toHaveScreenshot(\`\${view}.png\`);`,
  });
  const violations = checkVisualBaselineReach(root);

  assert.equal(violations.length, 1);
  assert.match(violations[0], /cannot be read/);
});

test("reports when no job runs the suite at all", () => {
  const root = world("niemand", { runner: "macos-15", runsSuite: false });
  const violations = checkVisualBaselineReach(root);

  assert.equal(violations.length, 1);
  assert.match(violations[0], /No job runs/);
});

test("resolves a runner matrix instead of overlooking it", () => {
  const workflow = [
    "jobs:",
    "  browser:",
    "    runs-on: ${{ matrix.os }}",
    "    strategy:",
    "      matrix:",
    "        os: [macos-15, windows-2025]",
    "    steps:",
    "      - run: npx playwright test",
    "",
  ].join("\n");

  assert.deepEqual([...suitePlatforms([workflow])].sort(), ["darwin", "win32"]);
});

test("does not count a matrix when the job never starts the suite", () => {
  const workflow = [
    "jobs:",
    "  package:",
    "    runs-on: ${{ matrix.os }}",
    "    strategy:",
    "      matrix:",
    "        os: [macos-15, windows-2025]",
    "    steps:",
    "      - run: npm run build",
    "",
  ].join("\n");

  assert.deepEqual([...suitePlatforms([workflow])], []);
});

// Each of the three refusals below keeps the reader from answering with an empty or a partial
// expectation, which the check would report as holding.
function refusal(name, options) {
  const root = world(name, { runner: "macos-15", runsSuite: true, ...options });
  const violations = checkVisualBaselineReach(root);
  assert.equal(violations.length, 1, violations.join("\n"));
  return violations[0];
}

test("refuses theme names when the loops of the spec name different themes", () => {
  const spec = [
    'for (const theme of ["light"] as const) {}',
    'for (const theme of ["light", "dark"] as const) {}',
    "await expect(page).toHaveScreenshot(`${theme}-a.png`);",
  ].join("\n");

  assert.match(refusal("themes-differ", { spec }), /cannot be read/);
});

test("reports a config it reads no project name from", () => {
  const config = "projects: [{ name: 'wide' }]";

  assert.match(refusal("no-project", { config }), /^No project name could be read/);
});

test("reports a spec it reads no screenshot call from", () => {
  assert.match(refusal("no-call", { spec: "// spec" }), /^No screenshot name could be read/);
});

test("refuses theme names when the spec's theme loop names no list it can read", () => {
  const spec = [
    "for (const theme of THEMES) {}",
    "await expect(page).toHaveScreenshot(`${theme}-a.png`);",
  ].join("\n");

  assert.match(refusal("themes-unreadable", { spec }), /cannot be read/);
});

test("does not compare an image the spec does not name between the platforms", () => {
  // The bootstrap run could never fill it, so reporting it would start that run on every push.
  const root = world("unnamed-image", {
    runner: "${{ matrix.os }}",
    runsSuite: true,
    images: ["a-wide-darwin.png", "a-wide-win32.png", "old-wide-darwin.png"],
  });
  writeFileSync(
    resolve(root, ".github/workflows/test.yml"),
    [
      "jobs:",
      "  browser:",
      "    runs-on: ${{ matrix.os }}",
      "    strategy:",
      "      matrix:",
      "        os: [macos-15, windows-2025]",
      "    steps:",
      "      - run: npx playwright test",
      "",
    ].join("\n"),
    "utf8",
  );

  assert.deepEqual(checkVisualBaselineReach(root), []);
});

test("lists every missing name, however many there are", () => {
  const root = world("many-missing", {
    runner: "macos-15",
    runsSuite: true,
    spec: specNaming("a", "b", "c", "d", "e", "f", "g"),
  });
  const violations = checkVisualBaselineReach(root);

  assert.equal(violations.length, 1);
  assert.ok(
    violations[0].includes("(b-wide, c-wide, d-wide, e-wide, f-wide, g-wide)"),
    violations[0],
  );
});
