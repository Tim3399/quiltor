import type { Page } from "@playwright/test";
import { createTestWorld, expect, registerTestWorld, test } from "./support/world-fixture";

/*
 * "Create a world" and "import a project" whose answer is lost (T-431): the server carries the
 * request out, the page is told the connection broke, the author asks again. She must get the
 * world the first request made, not a second one, and two requests of her own with the same
 * title must still be two worlds. The call goes through to the server (`route.fetch`) and is
 * dropped afterwards.
 */

async function loseNextAnswer(page: Page, path: string) {
  let seen = 0;
  await page.route(`**${path}`, async (route) => {
    seen += 1;
    if (seen > 1) return route.continue();
    await route.fetch();
    return route.abort("connectionreset");
  });
}

async function worldsTitled(page: Page, title: string): Promise<{ id: string }[]> {
  const listed = await (await page.request.get("/api/worlds")).json();
  const worlds = (listed.worlds as { id: string; title: string }[]).filter(
    (world) => world.title === title,
  );
  for (const world of worlds) registerTestWorld(page, world.id);
  return worlds;
}

async function askForNewWorld(page: Page, title: string) {
  await page.getByRole("button", { name: "Neue Welt", exact: true }).click();
  await page.getByLabel("Titel der Welt oder des Buches").fill(title);
  await page.getByRole("button", { name: "Welt erstellen", exact: true }).click();
}

async function backToTheWorldList(page: Page) {
  await page.getByRole("button", { name: "Mehr", exact: true }).click();
  await page.getByRole("menuitem", { name: "Zur Weltauswahl", exact: true }).click();
}

test.describe("create and import whose answer is lost", () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("quiltor-interface-language", "de"));
  });

  test("asking again for a world gives the world the first request made", async ({ page }) => {
    const title = `Verloren ${crypto.randomUUID()}`;
    await page.goto("/");
    await loseNextAnswer(page, "/api/worlds/create");
    await askForNewWorld(page, title);
    await expect(page.getByRole("alert")).toBeVisible();
    expect(await worldsTitled(page, title)).toHaveLength(1);
    await page.getByRole("button", { name: "Welt erstellen", exact: true }).click();
    await expect(page.getByLabel("Kapiteltext")).toBeVisible();
    expect(await worldsTitled(page, title)).toHaveLength(1);
  });

  test("a changed title after a lost answer is a new world of its own", async ({ page }) => {
    const first = `Verloren ${crypto.randomUUID()}`;
    const second = `Neu ${crypto.randomUUID()}`;
    await page.goto("/");
    await loseNextAnswer(page, "/api/worlds/create");
    await askForNewWorld(page, first);
    await expect(page.getByRole("alert")).toBeVisible();
    await page.getByLabel("Titel der Welt oder des Buches").fill(second);
    await page.getByRole("button", { name: "Welt erstellen", exact: true }).click();
    await expect(page.getByLabel("Kapiteltext")).toBeVisible();
    expect(await worldsTitled(page, first)).toHaveLength(1);
    expect(await worldsTitled(page, second)).toHaveLength(1);
  });

  test("two real creations with the same title stay two worlds", async ({ page }) => {
    const title = `Zweimal ${crypto.randomUUID()}`;
    await page.goto("/");
    await askForNewWorld(page, title);
    await expect(page.getByLabel("Kapiteltext")).toBeVisible();
    await backToTheWorldList(page);
    await askForNewWorld(page, title);
    await expect(page.getByLabel("Kapiteltext")).toBeVisible();
    expect(await worldsTitled(page, title)).toHaveLength(2);
  });

  test("asking again for an import gives the world the first request made", async ({ page }) => {
    const source = await createTestWorld(page, `Quelle ${crypto.randomUUID()}`);
    const archive = Buffer.from(
      await (await page.request.get(`/api/project-transfer/export?world=${source.id}`)).body(),
    );
    await page.goto("/");
    await page.getByRole("button", { name: "Importieren", exact: true }).click();
    await page.getByRole("button", { name: "Projekt", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Quiltor-Projekt importieren", exact: true });
    await dialog.getByLabel("Projektdatei").setInputFiles({
      name: "Projekt.quiltor",
      mimeType: "application/octet-stream",
      buffer: archive,
    });
    const confirm = dialog.getByRole("button", { name: "Als neues Projekt importieren" });
    await expect(confirm).toBeEnabled();
    await loseNextAnswer(page, "/api/project-transfer/import");
    await confirm.click();
    await expect(dialog.getByRole("alert")).toBeVisible();
    expect(await worldsTitled(page, source.title)).toHaveLength(2); // the source and one copy
    await confirm.click();
    await expect(page.getByLabel("Kapiteltext")).toBeVisible();
    expect(await worldsTitled(page, source.title)).toHaveLength(2);
  });

  test("importing the same file again later is a second copy", async ({ page }) => {
    const source = await createTestWorld(page, `Quelle ${crypto.randomUUID()}`);
    const archive = Buffer.from(
      await (await page.request.get(`/api/project-transfer/export?world=${source.id}`)).body(),
    );
    for (const copies of [2, 3]) {
      await page.goto("/");
      await page.getByRole("button", { name: "Importieren", exact: true }).click();
      await page.getByRole("button", { name: "Projekt", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Quiltor-Projekt importieren", exact: true });
      await dialog.getByLabel("Projektdatei").setInputFiles({
        name: "Projekt.quiltor",
        mimeType: "application/octet-stream",
        buffer: archive,
      });
      await dialog.getByRole("button", { name: "Als neues Projekt importieren" }).click();
      await expect(page.getByLabel("Kapiteltext")).toBeVisible();
      expect(await worldsTitled(page, source.title)).toHaveLength(copies);
    }
  });
  test("a world the author trashed meanwhile does not come back as the answer to a create", async ({
    page,
  }) => {
    const title = `Papierkorb ${crypto.randomUUID()}`;
    await page.goto("/");
    await loseNextAnswer(page, "/api/worlds/create");
    await askForNewWorld(page, title);
    await expect(page.getByRole("alert")).toBeVisible();
    const [first] = await worldsTitled(page, title);
    await page.request.post("/api/worlds/delete", { data: { id: first.id } });
    await page.getByRole("button", { name: "Welt erstellen", exact: true }).click();
    await expect(page.getByLabel("Kapiteltext")).toBeVisible();
    const live = await worldsTitled(page, title);
    expect(live).toHaveLength(1);
    expect(live[0].id).not.toBe(first.id);
  });

  test("a world the author trashed meanwhile does not come back as the answer to a project import", async ({
    page,
  }) => {
    const source = await createTestWorld(page, `Quelle ${crypto.randomUUID()}`);
    const archive = Buffer.from(
      await (await page.request.get(`/api/project-transfer/export?world=${source.id}`)).body(),
    );
    await page.goto("/");
    await page.getByRole("button", { name: "Importieren", exact: true }).click();
    await page.getByRole("button", { name: "Projekt", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Quiltor-Projekt importieren", exact: true });
    await dialog.getByLabel("Projektdatei").setInputFiles({
      name: "Projekt.quiltor",
      mimeType: "application/octet-stream",
      buffer: archive,
    });
    const confirm = dialog.getByRole("button", { name: "Als neues Projekt importieren" });
    await expect(confirm).toBeEnabled();
    await loseNextAnswer(page, "/api/project-transfer/import");
    await confirm.click();
    await expect(dialog.getByRole("alert")).toBeVisible();
    const copy = (await worldsTitled(page, source.title)).find((world) => world.id !== source.id);
    expect(copy).toBeDefined();
    await page.request.post("/api/worlds/delete", { data: { id: copy?.id } });
    await confirm.click();
    await expect(page.getByLabel("Kapiteltext")).toBeVisible();
    const live = (await worldsTitled(page, source.title)).filter(
      (world) => world.id !== source.id && world.id !== copy?.id,
    );
    expect(live).toHaveLength(1);
  });

  test("a world the author trashed meanwhile does not come back as the answer to a manuscript import", async ({
    page,
  }) => {
    const title = `Manuskript ${crypto.randomUUID()}`;
    await page.goto("/");
    await page.getByRole("button", { name: "Importieren", exact: true }).click();
    await page.getByRole("button", { name: "Manuskript", exact: true }).click();
    const dialog = page.getByRole("dialog").first();
    await dialog.locator("input[type=file]").setInputFiles({
      name: `${title}.md`,
      mimeType: "text/markdown",
      buffer: Buffer.from("# Der Hafen\n\nDer Morgen lag still über dem Hafen.\n"),
    });
    const confirm = dialog.getByRole("button", { name: "Als neues Projekt importieren" });
    await expect(confirm).toBeEnabled();
    await loseNextAnswer(page, "/import");
    await confirm.click();
    await expect(dialog.getByRole("alert")).toBeVisible();
    const [first] = await worldsTitled(page, title);
    expect(first).toBeDefined();
    await page.request.post("/api/worlds/delete", { data: { id: first.id } });
    await confirm.click();
    await expect(page.getByLabel("Kapiteltext")).toBeVisible();
    const live = await worldsTitled(page, title);
    expect(live).toHaveLength(1);
    expect(live[0].id).not.toBe(first.id);
  });
});
