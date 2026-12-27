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

// The browser does not recolour a drawing, so every line has to be a system colour by rule.
test("every plant and the soil are drawn in the system's colours", async ({ page }) => {
  await page.emulateMedia({ forcedColors: "active" });
  await openScene(page, "light", 10);
  const off = await page.evaluate(() => {
    const probe = document.body.appendChild(document.createElement("i"));
    const system = (colour: string) => {
      probe.style.color = colour;
      return getComputedStyle(probe).color;
    };
    const ink = system("CanvasText");
    const canvas = system("Canvas");
    const shapes = document.querySelectorAll(
      ".garden-symbols :is(path, circle, ellipse), .garden-bed > path",
    );
    return [...shapes]
      .filter((shape) => {
        const { fill, stroke } = getComputedStyle(shape);
        return stroke !== ink || (fill !== "none" && fill !== canvas);
      })
      .map((shape) => shape.getAttribute("class"));
  });
  expect(off).toEqual([]);
});

// The chapter list must not move when the sentence below the number gets shorter.
test("the small garden is as high with one line of state as with two", async ({ page }) => {
  await openScene(page, "light", 10);
  const heights = await page
    .locator(".garden-small")
    .evaluateAll((all) => all.map((element) => element.getBoundingClientRect().height));
  expect(heights).toHaveLength(2);
  expect(heights[0]).toBe(heights[1]);
});
