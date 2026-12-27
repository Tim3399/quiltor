import type { Locator, Page } from "@playwright/test";
import { mockExampleWorld } from "./support/example-world";
import { openToolbarOverflow } from "./support/toolbar-overflow";
import { expect, test } from "./support/transient-network";

/**
 * T-106: the help of a typesetting field stands beside its label and opens under it. The fields
 * of the group keep one width, and an open text is nearer to its own field than to the next.
 */
const HELPED = ["Zeilenhöhe", "Ausrichtung", "Hurenkinder", "Schusterjungen"];

async function openLayout(page: Page) {
  await mockExampleWorld(page);
  await page.goto("/?world=example-world");
  await openToolbarOverflow(page, "Manuskript", "Druckansicht");
  const size = page.getByLabel("Schriftgröße (pt)");
  const details = page.getByRole("button", { name: "Details öffnen", exact: true });
  await expect(size.or(details).filter({ visible: true }).first()).toBeVisible();
  if (!(await size.isVisible())) await details.click();
  await size.scrollIntoViewIfNeeded();
  return size;
}

const boxOf = async (element: Locator) => {
  const box = await element.boundingBox();
  if (!box) throw new Error("the field is not rendered");
  return box;
};

for (const [name, width, height] of [
  ["wide", 1440, 900],
  ["compact", 390, 844],
] as const) {
  test(`The help stands in the label row and its text at its own field, ${name}`, async ({
    page,
  }, testInfo) => {
    test.skip(testInfo.project.name !== "wide", "The spec sets the width of the window itself.");
    await page.setViewportSize({ width, height });
    const size = await openLayout(page);
    const plain = await boxOf(size);
    for (const field of HELPED) {
      const control = await boxOf(page.getByLabel(field, { exact: true }));
      expect(Math.abs(control.width - plain.width), `${field}: the width`).toBeLessThan(1);
      const help = await boxOf(page.getByRole("button", { name: `Hilfe zu ${field}` }));
      expect(help.y + help.height, `${field}: above the control`).toBeLessThanOrEqual(control.y);
      expect(
        Math.abs(help.x + help.width - control.x - control.width),
        `${field}: at the end of the row`,
      ).toBeLessThan(2);
    }

    for (const field of ["Hurenkinder", "Schusterjungen"])
      await page.getByRole("button", { name: `Hilfe zu ${field}` }).click();
    const own = await boxOf(page.getByLabel("Hurenkinder", { exact: true }));
    const text = await boxOf(page.getByText(/^So viele Zeilen .* oben auf der neuen Seite/));
    const next = await boxOf(page.getByRole("button", { name: "Hilfe zu Schusterjungen" }));
    expect(text.y - own.y - own.height, "under its own field").toBeLessThan(
      next.y - text.y - text.height,
    );

    // The text closes first; the panel stays.
    await page.keyboard.press("Escape");
    await expect(page.getByText(/^So viele Zeilen .* unten auf der Seite/)).toHaveCount(0);
    await expect(size).toBeVisible();
  });
}
