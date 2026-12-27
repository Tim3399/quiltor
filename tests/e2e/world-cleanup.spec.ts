import { startTestHooksServer, type TestHooksServer } from "./support/test-hooks-server";
import { test as base, createTestWorld, expect } from "./support/world-fixture";

// The cleanup of the shared fixture, seen from the test after: the worlds of a test are gone from
// the server that had them, also when the browser is gone before the cleanup (D-SCHLUSS-2). The
// server is one of its own: asked on :8010 instead, the cleanup gets a "not found" and looks done.
const test = base.extend<object, { ownServer: TestHooksServer }>({
  ownServer: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright reads the dependencies from the pattern.
    async ({}, use) => {
      const server = await startTestHooksServer();
      try {
        await use(server);
      } finally {
        await server.stop();
      }
    },
    { scope: "worker", timeout: 120_000 },
  ],
  baseURL: async ({ ownServer }, use) => use(ownServer.url),
});

test.describe.configure({ mode: "serial" });

const made: string[] = [];

test("a test makes a world and loses its browser", async ({ page, context }) => {
  // world: the fixture's own cleanup is the subject.
  made.push((await createTestWorld(page, "Verlorener Browser")).id);
  await context.close();
});

test("a test that fails makes a world and loses its browser", async ({ page, context }) => {
  test.fail();
  // world: the fixture's own cleanup is the subject.
  made.push((await createTestWorld(page, "Gescheiterter Test")).id);
  await context.close();
  expect("this test", "fails on purpose").toBe("green");
});

test("the worlds of both tests are gone from the server that had them", async ({ request }) => {
  expect(made).toHaveLength(2);
  const answer = await request.get("/api/worlds");
  expect(answer.ok()).toBe(true);
  const worlds = await answer.text();
  for (const id of made) expect(worlds).not.toContain(id);
});
