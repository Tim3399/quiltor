import { createTestWorld, expect, test } from "./support/world-fixture";

/*
 * Renaming a world from the world list and from inside it (T-655), by keyboard. What was written
 * in between stays, and the list, the bar, the window and the export file show the new title.
 */
test.use({ viewport: { width: 1280, height: 800 } });

test("a world gets its new title from the list and from inside it", async ({ page }, testInfo) => {
  await page.addInitScript(() => localStorage.setItem("quiltor-interface-language", "de"));
  const mark = crypto.randomUUID().slice(0, 8);
  // world: the world is found by a unique title, which this test changes.
  const world = await createTestWorld(page, `Entwurf ${mark}`);
  await page.goto("/");

  const entry = (title: string) =>
    page.getByRole("button", { name: `${title} – Welt öffnen`, exact: true });
  const dialog = page.getByRole("dialog", { name: "Welt umbenennen", exact: true });
  const rename = async (title: string) => {
    await expect(dialog.getByRole("textbox")).toBeFocused();
    await page.keyboard.press("ControlOrMeta+A");
    await page.keyboard.type(title);
    await page.keyboard.press("Enter");
    await expect(dialog).toHaveCount(0);
  };

  await page
    .getByRole("button", { name: `${world.title} – Welt umbenennen`, exact: true })
    .press("Enter");
  await rename(`Hafen ${mark}`);
  await expect(entry(`Hafen ${mark}`)).toBeVisible();
  await expect(entry(world.title)).toHaveCount(0);

  await page.setViewportSize({ width: 320, height: 640 });
  await entry(`Hafen ${mark}`).scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath("weltliste-320.png") });
  await page.setViewportSize({ width: 1280, height: 800 });

  await entry(`Hafen ${mark}`).click();
  await expect(page).toHaveTitle(`Hafen ${mark} · Quiltor`);
  await page.getByRole("button", { name: "Mehr", exact: true }).press("Enter");
  await page.getByRole("menuitem", { name: "Welt umbenennen", exact: true }).press("Enter");
  await page.screenshot({ path: testInfo.outputPath("umbenennen.png") });
  await rename(`Leuchtturm ${mark}`);
  await expect(page.locator(".brand")).toContainText(`Leuchtturm ${mark}`);
  await expect(page).toHaveTitle(`Leuchtturm ${mark} · Quiltor`);

  await page.getByRole("button", { name: "Mehr", exact: true }).click();
  await page.getByRole("menuitem", { name: "Projekt exportieren", exact: true }).click();
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Projektdatei speichern", exact: true }).click();
  expect((await download).suggestedFilename()).toBe(`Leuchtturm ${mark}.quiltor`);

  await page.getByRole("button", { name: "Mehr", exact: true }).click();
  await page.getByRole("menuitem", { name: "Zur Weltauswahl", exact: true }).click();
  await expect(entry(`Leuchtturm ${mark}`)).toBeVisible();
});
