import type { Page } from "@playwright/test";
import { createTestWorld, expect, test } from "./support/world-fixture";

/**
 * T-196: the placeholder of the library's search is readable in every width, in both languages.
 * An empty storyboard keeps the library open at every size.
 */

/** Each side of the library's limits (820 and 520px wide, 520px high), and the smallest phones. */
const SIZES = [
  [1600, 900],
  [821, 900],
  [820, 900],
  [768, 1024],
  [740, 390],
  [521, 500],
  [520, 520],
  [390, 844],
  [390, 390],
  [320, 640],
  [320, 480],
] as const;

const field = (page: Page) => page.locator(".storyboard-search-field input");

/** How wide the placeholder is drawn, and the room the field has for it. */
const measure = (page: Page) =>
  field(page).evaluate((input: HTMLInputElement) => {
    const style = getComputedStyle(input);
    const text = document.createElement("span");
    text.textContent = input.placeholder;
    text.style.cssText = "position: absolute; white-space: pre";
    text.style.font = style.font;
    text.style.letterSpacing = style.letterSpacing;
    document.body.append(text);
    const width = text.getBoundingClientRect().width;
    text.remove();
    const padding = Number.parseFloat(style.paddingLeft) + Number.parseFloat(style.paddingRight);
    // Chromium keeps the room of the button that clears the field, one em, while the field is empty.
    const clear = Number.parseFloat(style.fontSize);
    return { width, room: input.clientWidth - padding - clear };
  });

for (const [language, placeholder] of [
  ["de", "Suchbegriff …"],
  ["en", "Search term …"],
] as const) {
  for (const hasTouch of [false, true]) {
    test.describe(`${language}, ${hasTouch ? "touch" : "mouse"}`, () => {
      test.use({ hasTouch, isMobile: hasTouch });

      test("the placeholder of the library's search fits its field", async ({ page }) => {
        // world: the library stays open at every size over a board without cards.
        const world = await createTestWorld(page, `Bibliothek Suche ${crypto.randomUUID()}`);
        await page.addInitScript((selected) => {
          localStorage.setItem("quiltor-interface-language", selected);
        }, language);
        await page.setViewportSize({ width: 1600, height: 900 });
        await page.goto(`/?world=${world.id}`);
        await page.getByRole("button", { name: "Storyboard", exact: true }).click();
        for (const [width, height] of SIZES) {
          await page.setViewportSize({ width, height });
          await expect(field(page)).toBeVisible();
          await expect(field(page)).toHaveAttribute("placeholder", placeholder);
          const drawn = await measure(page);
          expect(drawn.width, `${width}x${height}`).toBeGreaterThan(0);
          expect(drawn.room, `${width}x${height}`).toBeGreaterThanOrEqual(drawn.width);
        }
      });
    });
  }
}
