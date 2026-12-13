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
  made.push((await createTestWorld(page, "Verlorener Browser")).id);
  await context.close();
});

test("the world of the test before is gone from the server that had it", async ({ request }) => {
  expect(made).toHaveLength(1);
  const answer = await request.get("/api/worlds");
  expect(answer.ok()).toBe(true);
  expect(await answer.text()).not.toContain(made[0] as string);
});
