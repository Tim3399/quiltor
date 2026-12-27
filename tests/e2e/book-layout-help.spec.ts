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
  // In a wide window the panel stands open beside the pages; in a narrow one the toolbar opens it.
  if ((page.viewportSize()?.width ?? 0) < 720) {
    await page
      .getByRole("toolbar", { name: "Manuskript" })
      .getByRole("button", { name: "Details", exact: true })
      .click();
  }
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

test("In the narrowest panel the help stays beside a long label (F-106s9-2)", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "wide", "The panel is dragged narrow beside the pages.");
  await page.addInitScript(() => localStorage.setItem("quiltor-interface-language", "en"));
  await mockExampleWorld(page, { lang: "en" });
  await page.goto("/?world=example-world");
  const toolbar = page.getByRole("toolbar", { name: "Manuscript" });
  await toolbar.getByRole("button", { name: "More actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "Print preview", exact: true }).click();
  const control = page.getByLabel("Paragraph spacing (em)", { exact: true });
  await expect(control).toBeVisible();
  const edge = page.getByRole("separator", { name: "Make the details wider or narrower" });
  await edge.focus();
  for (let press = 0; press < 15; press += 1) await page.keyboard.press("ArrowRight");
  await expect(edge).toHaveAttribute("aria-valuenow", "240");
  await control.scrollIntoViewIfNeeded();

  const field = await boxOf(control);
  const help = await boxOf(page.getByRole("button", { name: "Help for Paragraph spacing (em)" }));
  const label = await boxOf(page.getByText("Paragraph spacing (em)", { exact: true }));
  expect(Math.abs(help.x + help.width - field.x - field.width), "at the end").toBeLessThan(2);
  expect(help.x, "beside the label").toBeGreaterThanOrEqual(label.x + label.width);
  const middle = help.y + help.height / 2;
  expect(middle, "in its row").toBeGreaterThan(label.y);
  expect(middle, "in its row").toBeLessThan(label.y + label.height);
});
