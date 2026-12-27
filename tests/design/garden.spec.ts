import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";

const themes = ["light", "dark"] as const;

async function openScene(page: Page, theme: (typeof themes)[number], days?: number) {
  const only = days === undefined ? "" : `&days=${days}`;
  await page.goto(`/?scene=garden&theme=${theme}${only}`);
  await expect(page.locator('[data-scene-part="awake"]').first()).toBeVisible();
}

for (const theme of themes) {
  test(`the garden is readable and nothing is wider than 320 px, ${theme}`, async ({ page }) => {
    test.slow(); // axe over a whole scene ran into the 45 s on two CPUs
    // Ten days hold every part of the garden; the whole scene takes axe half a minute.
    await openScene(page, theme, 10);
    const { violations } = await new AxeBuilder({ page })
      .include('[data-design-scene="garden"]')
      .analyze();
    expect(violations.map(({ id, nodes }) => `${id}: ${nodes[0]?.html}`)).toEqual([]);
    await page.setViewportSize({ width: 320, height: 800 });
    await openScene(page, theme, 400);
    const wide = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(wide).toBeLessThanOrEqual(0);
  });

  // The pictures are taken on Linux only: they judge the drawing, which is one for all systems.
  for (const days of [0, 1, 10, 100, 400]) {
    test(`the garden at ${days} days looks as accepted, ${theme}`, async ({ page }, testInfo) => {
      test.skip(process.platform !== "linux" || testInfo.project.name !== "design-desktop");
      await page.setViewportSize({ width: 1100, height: 1700 });
      await openScene(page, theme, days);
      await expect(page.locator('[data-design-scene="garden"]')).toHaveScreenshot(
        `garden-${days}-${theme}.png`,
      );
    });
  }
}

test("the large garden fits its dialog", async ({ page }) => {
  await page.goto("/?scene=garden&dialog");
  const dialog = page.getByRole("dialog", { name: "Schreibgarten" });
  await expect(dialog.getByRole("button", { name: "Tagesminimum ändern" })).toBeVisible();
  const wide = await dialog
    .locator(".garden-view")
    .evaluate((element) => element.scrollWidth - element.clientWidth);
  expect(wide).toBeLessThanOrEqual(0);
});

test("every plant is drawn in forced colours", async ({ page }) => {
  await page.emulateMedia({ forcedColors: "active" });
  await openScene(page, "light", 10);
  const unseen = await page.evaluate(() => {
    const shapes = document.querySelectorAll(
      ".garden-symbols :is(.garden-stem, .garden-leaf, .garden-petal, .garden-closed)",
    );
    const canvas = getComputedStyle(document.body).backgroundColor;
    return [...shapes].filter((shape) => {
      const { stroke } = getComputedStyle(shape);
      return stroke === "none" || stroke === canvas;
    }).length;
  });
  expect(unseen).toBe(0);
});
