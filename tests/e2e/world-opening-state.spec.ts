import { createTestWorld, expect, test } from "./support/world-fixture";

/*
 * `/?world=<id>` names a world, and the page takes a while to open it: the catalog arrives
 * first, then the world, then its documents. What the author sees meanwhile is the opening
 * state, never the world selection (T-469): the selection stood there for the whole load, and
 * it could be used to open some other world. If the load never answers, the opening state
 * offers a way out instead of waiting for ever.
 */

test("The world from the address is opening, not offered for selection, while it loads", async ({
  page,
}) => {
  // world: reads no world content, an empty world is enough.
  const world = await createTestWorld(page, `Öffnen ${crypto.randomUUID()}`);
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let asked = false;
  await page.route("**/api/state?*", async (route) => {
    asked = true;
    await held;
    await route.continue().catch(() => {});
  });
  await page.goto(`/?world=${world.id}`);
  // The catalog is in and the world is chosen but not loaded: the stretch that showed the selection.
  await expect.poll(() => asked).toBe(true);
  await expect(page.getByText("Werkstatt wird geöffnet …")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Welt öffnen", exact: true })).toHaveCount(0);
  release();
  await expect(page.getByRole("toolbar", { name: "Manuskript", exact: true })).toBeVisible();
});

test("A world whose documents never answer offers the way back to the world selection", async ({
  page,
}) => {
  // world: reads no world content, an empty world is enough.
  const world = await createTestWorld(page, `Hängt ${crypto.randomUUID()}`);
  // The clock stands still until the test moves it: the ten seconds of the product count from
  // the catalog, and a loaded machine must not be able to use them up on its own.
  await page.clock.install({ time: new Date("2026-01-01T10:00:00") });
  await page.clock.pauseAt(new Date("2026-01-01T10:00:01"));
  let asked = false;
  await page.route("**/api/manuscript?*", async (route) => {
    asked = true;
    // Never answered, as a server that took the request and went quiet.
    await new Promise<void>(() => {});
    await route.abort();
  });
  await page.goto(`/?world=${world.id}`);
  await expect.poll(() => asked).toBe(true);
  await expect(page.getByText("Werkstatt wird geöffnet …")).toBeVisible();
  const back = page.getByRole("button", { name: "Zur Weltauswahl", exact: true });
  await page.clock.runFor(9_000);
  await expect(back).toHaveCount(0);
  await page.clock.runFor(2_000);
  await expect(back).toBeVisible();
  await back.click();
  await expect(page.getByRole("heading", { name: "Welt öffnen", exact: true })).toBeVisible();
  expect(new URL(page.url()).searchParams.has("world")).toBe(false);
});
