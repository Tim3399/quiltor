import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { test } from "node:test";

const repositoryRoot = resolve(import.meta.dirname, "../..");
const e2eRoot = resolve(repositoryRoot, "tests/e2e");
const worldFixture = resolve(e2eRoot, "support/world-fixture.ts");
const applicationApiSupport = resolve(e2eRoot, "support/application-api.ts");

function specFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) return specFiles(path);
    return entry.name.endsWith(".spec.ts") ? [path] : [];
  });
}

test("persistent E2E worlds are created only through the cleanup fixture", () => {
  for (const file of specFiles(e2eRoot)) {
    const source = readFileSync(file, "utf8");
    assert.doesNotMatch(
      source,
      /\/api\/worlds\/create/,
      `${relative(repositoryRoot, file)} bypasses the tracked world fixture`,
    );
  }

  const fixtureSource = readFileSync(worldFixture, "utf8");
  assert.match(fixtureSource, /\/api\/worlds\/create/);
  assert.match(fixtureSource, /\/api\/worlds\/delete/);
  assert.match(fixtureSource, /await page\.close\(\)/);
  const closed = fixtureSource.indexOf("await page.close()");
  const deleted = fixtureSource.indexOf("deleteRegisteredWorlds(baseURL, testIds)");
  assert.ok(deleted >= 0, "the fixture deletes the test's worlds on the test's own server");
  assert.ok(closed < deleted, "the test page must close before its registered worlds are deleted");
  // The browser may be gone by then: deleting goes through a request context of its own, and
  // page.request is left to creating worlds.
  const pageRequests = fixtureSource
    .split("\n")
    .filter((line) => line.includes("page.request") && !/^\s*(\*|\/\/)/.test(line));
  assert.deepEqual(
    pageRequests.filter((line) => !line.includes('page.request.post("/api/worlds/create"')),
    [],
    "the fixture must not delete worlds through page.request",
  );
  // A real server with real worlds may be running there.
  assert.doesNotMatch(
    fixtureSource,
    /["'`][^"'`\n]*:8010/,
    "the fixture must not fall back to :8010",
  );
});

test("synthetic E2E worlds mock every document required to open a world", () => {
  const supportSource = readFileSync(applicationApiSupport, "utf8");
  assert.match(supportSource, /export function fulfillStoryboards/);
  assert.match(supportSource, /encodeStoryboardsV1/);
  for (const route of ["manuscript", "state", "storyboards"]) {
    assert.match(
      supportSource,
      new RegExp(`page\\.route\\("\\*\\*\\/api\\/${route}\\*"`),
      `tests/e2e/support/application-api.ts does not mock /api/${route}`,
    );
  }

  for (const file of specFiles(e2eRoot)) {
    const source = readFileSync(file, "utf8");
    // A mock names the route with a glob; a spec that only reads the request's path mocks nothing.
    if (!/\*\*\/api\/worlds\/open/.test(source)) continue;
    assert.match(
      source,
      /mockRequiredWorldDocuments/,
      `${relative(repositoryRoot, file)} mocks a synthetic world without all required documents`,
    );
  }
});
