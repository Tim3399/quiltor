import { type APIRequestContext, type Page, request as playwrightRequest } from "@playwright/test";
import { test as base, expect } from "./transient-network";

export interface TestWorld {
  id: string;
  title: string;
  backupUrl: string;
  updated?: string;
}

interface WorldRegistry {
  testIds: Set<string>;
  pending: PendingWorlds;
  /** The server this test talks to. A spec with a server of its own sets it as `baseURL`. */
  server: string;
}

/** Worlds still to be deleted, each with the server that has it. */
type PendingWorlds = Map<string, string>;

interface WorldCleanupFixtures {
  worldCleanup: true;
}

interface WorldCleanupWorkerFixtures {
  pendingWorldIds: PendingWorlds;
}

const registries = new WeakMap<Page, WorldRegistry>();

type Session = Awaited<ReturnType<ReturnType<Page["context"]>["storageState"]>>;

/**
 * The last test page's cookies per server. A hosted server of a spec's own (OIDC) deletes a world
 * only for the account that made it; the suite's own server trusts its loopback either way
 * (T-584). Taken before the page closes, since the browser may be gone by the time of deleting.
 */
const sessions = new Map<string, Session>();

/** Register only a world created by this test, including an imported project copy. */
export function registerTestWorld(page: Page, id: string): void {
  const registry = registries.get(page);
  if (!registry || !/^[0-9a-f]{32}$/.test(id)) {
    throw new Error("A valid test-created world and the shared E2E fixture are required.");
  }
  registry.testIds.add(id);
  registry.pending.set(id, registry.server);
}

/**
 * The next "create a world" is carried out by the server and its answer is lost on the way
 * back; the world it made is registered, like every world a test makes.
 */
export async function loseNextCreateAnswer(page: Page): Promise<void> {
  let seen = 0;
  await page.route("**/api/worlds/create", async (route) => {
    seen += 1;
    if (seen > 1) return route.continue();
    const created = (await (await route.fetch()).json()) as { world?: { id?: string } };
    if (created.world?.id) registerTestWorld(page, created.world.id);
    return route.abort("connectionreset");
  });
}

/**
 * Deletes the worlds on the server that has them, through a connection of its own. The page's
 * `page.request` ends with the browser, and a visible Chromium ends with its last page: the
 * cleanup closes that page first and then lost its connection (D-SCHLUSS-2).
 */
async function deleteRegisteredWorlds(server: string, ids: Iterable<string>): Promise<string[]> {
  const worlds = [...ids];
  if (worlds.length === 0) return [];
  const request = await playwrightRequest.newContext({
    baseURL: server,
    storageState: sessions.get(server),
  });
  try {
    return await deleteWorlds(request, worlds);
  } finally {
    await request.dispose();
  }
}

async function deleteWorlds(request: APIRequestContext, ids: string[]): Promise<string[]> {
  const failures: string[] = [];
  await Promise.all(
    ids.map(async (id) => {
      try {
        const response = await request.post("/api/worlds/delete", {
          data: { id },
          timeout: 10_000,
        });
        if (!response.ok() && response.status() !== 404) {
          failures.push(`${id}: HTTP ${response.status()} ${await response.text()}`);
          return;
        }
        const purged = await request.post("/api/worlds/purge", {
          data: { id },
          timeout: 10_000,
        });
        if (!purged.ok() && purged.status() !== 404) {
          failures.push(`${id}: purge HTTP ${purged.status()} ${await purged.text()}`);
        }
      } catch (error) {
        failures.push(`${id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }),
  );
  return failures;
}

export async function createTestWorld(
  page: Page,
  title = "Testwelt",
  backupUrl = "",
): Promise<TestWorld> {
  const registry = registries.get(page);
  if (!registry) {
    throw new Error("createTestWorld requires the shared E2E test fixture.");
  }

  const response = await page.request.post("/api/worlds/create", {
    data: { title, backupUrl },
    timeout: 10_000,
  });
  if (!response.ok()) {
    throw new Error(
      `World creation failed with HTTP ${response.status()}: ${await response.text()}`,
    );
  }

  const payload = (await response.json()) as { world?: unknown };
  if (
    typeof payload.world !== "object" ||
    payload.world === null ||
    !("id" in payload.world) ||
    typeof payload.world.id !== "string" ||
    !/^[0-9a-f]{32}$/.test(payload.world.id)
  ) {
    throw new Error("World creation returned an invalid payload.");
  }
  registry.testIds.add(payload.world.id);
  registry.pending.set(payload.world.id, registry.server);
  if (!("title" in payload.world) || typeof payload.world.title !== "string") {
    throw new Error("World creation returned an invalid title.");
  }
  const returnedBackupUrl = "backupUrl" in payload.world ? payload.world.backupUrl : "";
  if (typeof returnedBackupUrl !== "string") {
    throw new Error("World creation returned an invalid backup URL.");
  }
  const returnedUpdated = "updated" in payload.world ? payload.world.updated : undefined;
  if (returnedUpdated !== undefined && typeof returnedUpdated !== "string") {
    throw new Error("World creation returned an invalid update timestamp.");
  }

  const world: TestWorld = {
    id: payload.world.id,
    title: payload.world.title,
    backupUrl: returnedBackupUrl,
    updated: returnedUpdated,
  };
  return world;
}

export const test = base.extend<WorldCleanupFixtures, WorldCleanupWorkerFixtures>({
  pendingWorldIds: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright reads a fixture's dependencies from this pattern and rejects anything but object destructuring.
    async ({}, use) => {
      const pendingWorldIds: PendingWorlds = new Map();
      await use(pendingWorldIds);

      const failures: string[] = [];
      for (const server of new Set(pendingWorldIds.values())) {
        const ids = [...pendingWorldIds].filter(([, owner]) => owner === server).map(([id]) => id);
        failures.push(...(await deleteRegisteredWorlds(server, ids)));
      }
      if (failures.length > 0) {
        throw new Error(`E2E world cleanup failed:\n${failures.join("\n")}`);
      }
    },
    { scope: "worker" },
  ],
  worldCleanup: [
    async ({ page, baseURL, pendingWorldIds }, use, testInfo) => {
      const testIds = new Set<string>();
      // No other address to fall back to: on :8010 a real server with real worlds may be running.
      if (!baseURL) throw new Error("The world cleanup needs the baseURL of the test's server.");
      registries.set(page, { testIds, pending: pendingWorldIds, server: baseURL });

      try {
        await use(true);
      } finally {
        const failures: string[] = [];
        let pageClosed = page.isClosed();
        if (!pageClosed) {
          try {
            sessions.set(baseURL, await page.context().storageState());
          } catch {
            // No session to keep: the deleting goes on without one, as before.
          }
          try {
            await page.close();
            pageClosed = true;
          } catch (error) {
            failures.push(`page: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        failures.push(...(await deleteRegisteredWorlds(baseURL, testIds)));
        const failedIds = new Set(
          failures.map((failure) => failure.slice(0, failure.indexOf(":"))),
        );
        for (const id of testIds) {
          if (pageClosed && !failedIds.has(id)) pendingWorldIds.delete(id);
        }
        registries.delete(page);

        if (failures.length > 0) {
          await testInfo.attach("world-cleanup-errors", {
            body: Buffer.from(failures.join("\n"), "utf8"),
            contentType: "text/plain",
          });
        }
      }
    },
    { auto: true },
  ],
});

export { expect };
