import type { Page } from "@playwright/test";
import { mockExampleWorld } from "./support/example-world";
import { presetGermanInterface } from "./support/interface";
import { waitForSettledLayout } from "./support/layout-settled";
import { expect, test } from "./support/transient-network";

/*
 * T-258: undo and redo stand at the same place in every workspace and never leave the row.
 * Every area opens with its own toolbar, so this runs on the real app: a design story of the
 * generic toolbar cannot see a workspace that hides the buttons behind its own threshold.
 */

const AREAS = ["Text", "Figuren", "Orte", "Timeline", "Storyboard"] as const;
const WIDTHS = [1280, 820, 390, 375, 320] as const;

async function openArea(page: Page, area: (typeof AREAS)[number]) {
  await presetGermanInterface(page, "light");
  await mockExampleWorld(page, {});
  await page.goto("/?world=example-world");
  await expect(page.getByRole("contentinfo", { name: "Arbeitsstand" })).toBeVisible();
  await page.getByRole("button", { name: area, exact: true }).click();
}

for (const area of AREAS) {
  test(`${area}: undo and redo stay in the toolbar row at every width`, async ({ page }) => {
    await openArea(page, area);
    const messages: string[] = [];
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 844 });
      await waitForSettledLayout(page);
      // The area's own toolbar: the one that carries the undo button, not the tabs above it.
      const toolbar = page
        .getByRole("toolbar")
        .filter({ has: page.getByRole("button", { name: "Rückgängig", exact: true }) })
        .first();
      const bar = await toolbar.boundingBox();
      for (const name of ["Rückgängig", "Wiederholen"]) {
        const button = toolbar.getByRole("button", { name, exact: true });
        if ((await button.count()) !== 1) {
          messages.push(`${width}px: ${name} is not in the row`);
          continue;
        }
        const box = await button.boundingBox();
        if (!box || !bar || box.x < bar.x - 0.5 || box.x + box.width > bar.x + bar.width + 0.5) {
          messages.push(`${width}px: ${name} is outside the toolbar`);
        }
      }
      // The pair keeps its order: undo directly before redo.
      const names = await toolbar
        .getByRole("button")
        .evaluateAll((buttons) =>
          buttons.map((b) => b.getAttribute("aria-label") || b.textContent),
        );
      const undo = names.findIndex((n) => n?.trim() === "Rückgängig");
      if (undo < 0 || names[undo + 1]?.trim() !== "Wiederholen") {
        messages.push(`${width}px: redo does not follow undo`);
      }
    }
    expect(messages).toEqual([]);
  });
}
