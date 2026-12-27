import type { Page } from "@playwright/test";
import { chapters, openEditor } from "./support/lost-answers";
import { seedManuscriptWorld } from "./support/seed";
import { expect, test } from "./support/world-fixture";

// T-118: the way out of a compact sheet, over the browser's own focus order: a menu, a popover
// without a menu and a listbox.

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
});

async function reachableBothWays(page: Page, dialogName: string, way: string) {
  const sheet = page.getByRole("dialog", { name: dialogName, exact: true });
  const out = sheet.getByRole("button", { name: way, exact: true });
  await expect(out).toBeInViewport({ ratio: 1 });
  // Where the sheet put the focus, going back leads to the way out.
  await page.keyboard.press("Shift+Tab");
  await expect(out).toBeFocused();
  for (let step = 0; step < 6; step++) {
    await page.keyboard.press("Tab");
    await expect(sheet.locator(":focus")).toHaveCount(1);
  }
}

test("a menu names its way out and keeps Tab inside", async ({ page }) => {
  await openEditor(page);
  await page.getByRole("button", { name: "Weitere Aktionen", exact: true }).click();
  await reachableBothWays(page, "Weitere Aktionen", "Schließen");
});

test("a popover without a menu does, and its long content scrolls under the header", async ({
  page,
}) => {
  await page.setViewportSize({ width: 667, height: 375 });
  await openEditor(page);
  await page.getByRole("button", { name: "Timeline", exact: true }).click();
  await page.getByRole("button", { name: "Zeitsystem konfigurieren", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "Zeitsystem konfigurieren", exact: true });
  const panel = sheet.locator(".timeline-time-settings-panel");
  await panel.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  const last = panel.locator(":scope > *").last();
  await expect(last).toBeInViewport({ ratio: 1 });
  await expect(sheet.getByRole("button", { name: "Schließen", exact: true })).toBeInViewport({
    ratio: 1,
  });
});

test("a listbox does, in the English interface too", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("quiltor-interface-language", "en"));
  await page.route("**/api/assistant/status*", (route) =>
    route.fulfill({
      json: { ok: true, mode: "local", chunks: 0, available: true, installed: true, reason: "" },
    }),
  );
  // `openEditor` waits for German names.
  const world = await seedManuscriptWorld(
    page,
    `Listbox ${crypto.randomUUID()}`,
    chapters("Eins"),
    {
      open: false,
    },
  );
  await page.goto(`/?world=${world.id}`);
  await expect(page.getByRole("textbox", { name: "Chapter text" })).toHaveText("Eins");
  await page.getByRole("button", { name: "Open local assistant", exact: true }).click();
  await page.getByRole("combobox", { name: "Manuscript scope", exact: true }).click();
  await reachableBothWays(page, "Manuscript scope", "Close");
});
