import type { Locator, Page } from "@playwright/test";
import { mockExampleWorld } from "./support/example-world";
import { expect, test } from "./support/transient-network";

/**
 * T-258 (styleguide 7.4): a whole element of a world area is deleted in one place, the last
 * control of its detail panel, at every width. No menu, toolbar or context menu offers it.
 *
 * What may still remove something carries `data-delete-scope`: "element" is the panel's button,
 * "row" a part inside an element (a relationship in a list), "strip" the named exception in the
 * time strip. Everything else whose name ends in "löschen" is a stray way to delete.
 */
const STRAY = async (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('button, [role="menuitem"]')]
      .filter((element) => element.checkVisibility())
      .filter((element) =>
        /löschen$/i.test((element.getAttribute("aria-label") || element.textContent || "").trim()),
      )
      .filter((element) => !element.dataset.deleteScope)
      .map((element) => element.outerHTML.slice(0, 120)),
  );

async function expectDeleteLast(panel: Locator, name: RegExp) {
  await expect(panel.locator('[data-delete-scope="element"]')).toHaveCount(1);
  const last = panel.locator("button").last();
  await expect(last).toHaveAttribute("data-delete-scope", "element");
  await expect(last).toHaveAccessibleName(name);
}

for (const width of [1440, 390]) {
  test.describe(`at ${width}px`, () => {
    test.use({ viewport: { width, height: 900 } });

    test("a figure is deleted from the end of its panel on every tab, and from nowhere else", async ({
      page,
    }) => {
      const { ids } = await mockExampleWorld(page);
      await page.goto("/?world=example-world");
      await page.getByRole("button", { name: "Figuren", exact: true }).click();
      const card = page.locator(`.react-flow__node[data-id="${ids.figures.mara}"]`);
      await card.click();
      const panel = page.getByRole("complementary", { name: "Figuren-Inspector" });
      await expect(panel).toBeVisible();
      for (const tab of ["Karte", "Steckbrief", "Beziehungen"]) {
        await panel.getByRole("tab", { name: tab }).click();
        await expectDeleteLast(panel, /^Figur löschen$/);
      }
      expect(await STRAY(page)).toEqual([]);

      // Narrow, the panel is a drawer over the board: close it to reach the card.
      await panel.getByRole("button", { name: "Auswahl schließen" }).click();
      await card.click({ button: "right" });
      const menu = page.getByRole("menu", { name: "Elementaktionen" });
      await expect(menu).toBeVisible();
      await expect(menu.getByRole("menuitem", { name: /löschen/ })).toHaveCount(0);
      expect(await STRAY(page)).toEqual([]);
    });

    test("a place is deleted from the end of its panel, and its menu has no delete", async ({
      page,
    }) => {
      const { ids } = await mockExampleWorld(page);
      await page.goto("/?world=example-world");
      await page.getByRole("button", { name: "Orte", exact: true }).click();
      await page
        .locator(`.react-flow__node[data-id="${ids.figures.leuchtturm}"] .story-node`)
        .click({ position: { x: 12, y: 12 } });
      const panel = page.getByRole("complementary", { name: "Orte-Inspector" });
      await expect(panel).toBeVisible();
      await expectDeleteLast(panel, /^Ort löschen$/);
      await page.getByRole("button", { name: "Weitere Aktionen", exact: true }).click();
      await expect(page.getByRole("menuitem", { name: /löschen/ })).toHaveCount(0);
      expect(await STRAY(page)).toEqual([]);
    });

    test("a moment is deleted from the end of its panel, and its menu has no delete", async ({
      page,
    }) => {
      await mockExampleWorld(page);
      await page.goto("/?world=example-world");
      await page.getByRole("button", { name: "Timeline", exact: true }).click();
      // Narrow, the panel starts shut and the slim line offers it.
      if (width < 820) await page.getByRole("button", { name: "Zeitpunkt öffnen" }).click();
      const panel = page.getByRole("complementary", { name: "Zeitpunkt-Inspector" });
      await expect(panel).toBeVisible();
      await expectDeleteLast(panel, /^Zeitpunkt löschen$/);
      await panel.getByRole("button", { name: "Zeitpunktaktionen" }).click();
      await expect(page.getByRole("menuitem", { name: /löschen/ })).toHaveCount(0);
      expect(await STRAY(page)).toEqual([]);
    });
  });
}
