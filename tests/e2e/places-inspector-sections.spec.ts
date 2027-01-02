import { seedExampleWorld } from "./support/example-world";
import { expect, test } from "./support/world-fixture";

// T-121: in a scroll area the inspector's sections are flex items with `overflow: hidden`,
// so without `flex: none` they shrink to fit instead of letting the body scroll. The audit
// found "Wer war hier" and "Chronik" squeezed to about 38 px, the description line cut off.

test("place inspector sections keep their full height instead of shrinking", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("quiltor-interface-language", "de"));
  const world = await seedExampleWorld(page, { include: ["base", "edge"] });
  await expect(page.getByLabel("Kapiteltext")).toBeVisible();
  await page.getByRole("button", { name: "Orte", exact: true }).click();
  await page
    .locator(`.react-flow__node[data-id="${world.ids.figures.xHafenGedraengt}"] .story-node`)
    .click({ position: { x: 12, y: 12 } });
  const inspector = page.locator('[aria-label="Orte-Inspector"]').filter({ visible: true });
  await expect(inspector).toBeVisible();

  const sections = inspector.locator(".places-manager-section");
  await expect(sections).toHaveCount(2);
  for (const section of await sections.all()) {
    const box = await section.evaluate((element) => {
      const description = element.querySelector(".places-section-heading p");
      const outer = element.getBoundingClientRect();
      const line = description?.getBoundingClientRect();
      return {
        clientHeight: element.clientHeight,
        scrollHeight: element.scrollHeight,
        descriptionInside: line ? line.bottom <= outer.bottom + 0.5 : false,
      };
    });
    expect(box.scrollHeight, "section content is clipped").toBeLessThanOrEqual(
      box.clientHeight + 1,
    );
    expect(box.descriptionInside, "description line is cut off").toBe(true);
  }
});
