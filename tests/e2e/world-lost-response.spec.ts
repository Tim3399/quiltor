import type { Page } from "@playwright/test";
import { createTestWorld, expect, test } from "./support/world-fixture";

/*
 * The server carries out a trash command and the answer is lost on the way back (T-431-A):
 * the page must show what the server holds now, and a repeat must not turn into an error.
 * The call goes through to the server (`route.fetch`), then the page is told the connection
 * broke. The world list and the trash dialog are the whole of what the author sees.
 */

async function loseNextAnswer(page: Page, command: "delete" | "restore" | "purge") {
  let seen = 0;
  await page.route(`**/api/worlds/${command}`, async (route) => {
    seen += 1;
    if (seen > 1) return route.continue();
    await route.fetch();
    return route.abort("connectionreset");
  });
}

async function openTrash(page: Page) {
  await page.getByRole("button", { name: "Papierkorb", exact: true }).click();
  return page.getByRole("dialog", { name: "Papierkorb", exact: true });
}

async function inTrash(page: Page, id: string): Promise<boolean> {
  const listed = await (await page.request.get("/api/worlds/trash")).json();
  return (listed.worlds as { id: string }[]).some((world) => world.id === id);
}

test.describe("a trash command whose answer is lost", () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("quiltor-interface-language", "de"));
  });

  test("moving a world to the trash drops it from the list", async ({ page }) => {
    // world: the world is found by a unique title.
    const world = await createTestWorld(page, `Verloren ${crypto.randomUUID()}`);
    await page.goto("/");
    const open = page.getByRole("button", { name: `${world.title} – Welt öffnen`, exact: true });
    await expect(open).toBeVisible();
    await loseNextAnswer(page, "delete");
    await page.getByRole("button", { name: `${world.title} – Welt löschen`, exact: true }).click();
    await page
      .getByRole("alertdialog")
      .getByRole("button", { name: "In Papierkorb verschieben", exact: true })
      .click();
    await expect(open).toHaveCount(0);
    expect(await inTrash(page, world.id)).toBe(true);
    // The same command once more, as a retry would send it: it says "already", not an error.
    const again = await page.request.post("/api/worlds/delete", { data: { id: world.id } });
    expect(await again.json()).toEqual({ ok: true, already: true });
  });

  test("restoring a world takes it out of the trash dialog", async ({ page }) => {
    // world: the world is found by a unique title.
    const world = await createTestWorld(page, `Verloren ${crypto.randomUUID()}`);
    await page.request.post("/api/worlds/delete", { data: { id: world.id } });
    await page.goto("/");
    const trash = await openTrash(page);
    const item = trash.locator("li").filter({ hasText: world.title });
    await expect(item).toBeVisible();
    await loseNextAnswer(page, "restore");
    await item.getByRole("button", { name: "Wiederherstellen", exact: true }).click();
    await expect(item).toHaveCount(0);
    expect(await inTrash(page, world.id)).toBe(false);
    await trash.getByRole("button", { name: "Schließen", exact: true }).click();
    await expect(
      page.getByRole("button", { name: `${world.title} – Welt öffnen`, exact: true }),
    ).toBeVisible();
    const again = await page.request.post("/api/worlds/restore", { data: { id: world.id } });
    expect(await again.json()).toEqual({ ok: true, already: true });
  });

  test("deleting for good takes the entry out of the trash dialog", async ({ page }) => {
    // world: the world is found by a unique title.
    const world = await createTestWorld(page, `Verloren ${crypto.randomUUID()}`);
    await page.request.post("/api/worlds/delete", { data: { id: world.id } });
    await page.goto("/");
    const trash = await openTrash(page);
    const item = trash.locator("li").filter({ hasText: world.title });
    await expect(item).toBeVisible();
    await loseNextAnswer(page, "purge");
    await item.getByRole("button", { name: "Endgültig löschen", exact: true }).click();
    const confirm = page
      .getByRole("alertdialog")
      .getByRole("button", { name: /Endgültig löschen/ });
    await confirm.hover();
    await page.mouse.down();
    await page.waitForTimeout(1900);
    await page.mouse.up();
    await expect(item).toHaveCount(0);
    expect(await inTrash(page, world.id)).toBe(false);
    const again = await page.request.post("/api/worlds/purge", { data: { id: world.id } });
    expect(await again.json()).toEqual({ ok: true, already: true });
  });
});
