import type { Locator, Page } from "@playwright/test";
import { seedExampleWorld } from "./support/example-world";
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
  // A calendar of her own: months and weekdays to set, far more than the sheet holds.
  await seedExampleWorld(page);
  await page.getByRole("button", { name: "Timeline", exact: true }).click();
  await page.getByRole("button", { name: "Zeitsystem konfigurieren", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "Zeitsystem konfigurieren", exact: true });
  await expect(sheet).toBeVisible();
  const out = sheet.getByRole("button", { name: "Schließen", exact: true });
  await reachableBothWays(page, "Zeitsystem konfigurieren", "Schließen");
  for (let step = 0; step < 6; step++) {
    await page.keyboard.press("Shift+Tab");
    await expect(sheet.locator(":focus")).toHaveCount(1);
  }
  const panel = sheet.locator(".timeline-time-settings-panel");
  const hidden = await panel.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
    return element.scrollHeight - element.clientHeight;
  });
  expect(hidden).toBeGreaterThan(0);
  // The last control, not the last block: the calendar's block is taller than the window.
  await expect(panel.getByRole("button", { name: "Monate hinzufügen" })).toBeInViewport({
    ratio: 1,
  });
  await expect(out).toBeInViewport({ ratio: 1 });
});

/** By the wheel, not by script: a box nobody can move takes a `scrollTop`, too. */
async function scrollAsAHandDoes(page: Page, list: Locator) {
  await list.hover();
  await page.mouse.wheel(0, 2000);
  await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
}

/** What is too long scrolls by itself inside the sheet; the header, with the way out, stays. */
async function scrollsUnderHeader(page: Page, dialogName: string, list: string, last: Locator) {
  const sheet = page.getByRole("dialog", { name: dialogName, exact: true });
  await scrollAsAHandDoes(page, sheet.locator(list));
  await expect(last).toBeInViewport({ ratio: 1 });
  await expect(sheet.getByRole("button", { name: "Schließen", exact: true })).toBeInViewport({
    ratio: 1,
  });
}

test("a long menu and a long list scroll under the header", async ({ page }) => {
  await page.route("**/api/assistant/status*", (route) =>
    route.fulfill({
      json: { ok: true, mode: "local", chunks: 0, available: true, installed: true, reason: "" },
    }),
  );
  await openEditor(page);
  // The sizes of small phones, and one that surely has too little room.
  for (const size of [
    { width: 667, height: 375 },
    { width: 320, height: 480 },
    { width: 667, height: 220 },
  ]) {
    await page.setViewportSize(size);
    await page.getByRole("button", { name: "Weitere Aktionen", exact: true }).click();
    await scrollsUnderHeader(
      page,
      "Weitere Aktionen",
      ".ui-dropdown-menu",
      page.getByRole("menuitem").last(),
    );
    await page.keyboard.press("Escape");
  }

  await page.setViewportSize({ width: 667, height: 200 });
  await page.getByRole("button", { name: "Lokalen Assistenten öffnen", exact: true }).click();
  await page.getByRole("combobox", { name: "Manuskriptbereich", exact: true }).click();
  await scrollsUnderHeader(
    page,
    "Manuskriptbereich",
    ".ui-select-listbox",
    page.getByRole("option").last(),
  );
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
  // From the way out, Tab and Shift+Tab lead back to the options (F-N25s2-6).
  const sheet = page.getByRole("dialog", { name: "Manuscript scope", exact: true });
  const out = sheet.getByRole("button", { name: "Close", exact: true });
  for (const key of ["Tab", "Shift+Tab"]) {
    await out.focus();
    await page.keyboard.press(key);
    await expect(sheet.getByRole("option", { selected: true })).toBeFocused();
  }
});

test("a menu without a sheet is no taller than its frame", async ({ page }) => {
  // A phone held sideways: wide enough for a popover, low enough to fill it (T-118).
  await openEditor(page);
  await page.setViewportSize({ width: 740, height: 360 });
  await page.getByRole("button", { name: "Weitere Aktionen", exact: true }).click();
  const surface = page.locator(".ui-dropdown-menu__surface");
  await expect(surface).toBeVisible();
  const [height, room] = await surface.evaluate((element) => [
    (element as HTMLElement).offsetHeight,
    element.closest(".ui-popover")?.clientHeight ?? 0,
  ]);
  expect(height).toBeLessThanOrEqual(room);
  await scrollAsAHandDoes(page, surface.locator(".ui-dropdown-menu"));
  await expect(page.getByRole("menuitem").last()).toBeInViewport({ ratio: 1 });
});
