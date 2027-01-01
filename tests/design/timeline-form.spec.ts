import { expect, type Locator, test } from "@playwright/test";

// T-710: name and note of a moment stand on one line, the name one line high, the note wider. On
// the phone the note stands below the name. The touch project has the higher buttons.
const parts = ["without", "with"];

async function box(locator: Locator) {
  // The first page of a run waits for the gallery to be built.
  await expect(locator).toBeVisible({ timeout: 25_000 });
  const found = await locator.boundingBox();
  if (!found) throw new Error("not on the page");
  return found;
}

for (const width of [900, 1100, 1440])
  test(`name and note of a moment share a line at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/?scene=timeline-form&theme=light");
    for (const part of parts) {
      const form = page.locator(`[data-scene-part="${part}"] .timeline-meta-card`);
      const name = form.locator(".timeline-title-field");
      const note = form.locator(".note-editor");
      // The words themselves, not the row they stand in: a row may be higher than its label.
      const middle = async (field: Locator) => {
        const { y, height } = await box(field.locator(".ui-field__label"));
        return y + height / 2;
      };
      const labels = (await middle(name)) - (await middle(note));
      expect(Math.abs(labels), `${part}: labels`).toBeLessThanOrEqual(1);
      const input = await box(name.getByRole("textbox"));
      const text = await box(note.locator(".note-editor__control"));
      expect(Math.abs(input.y - text.y), `${part}: boxes`).toBeLessThanOrEqual(1);
      expect(input.height, `${part}: name height`).toBeLessThanOrEqual(48);
      const [left, right] = [await box(name), await box(note)];
      expect(right.width, `${part}: note width`).toBeGreaterThanOrEqual(left.width);
    }
    await expect(page.locator('[data-scene-part="without"] fieldset')).toHaveCount(0);
    await expect(page.locator('[data-scene-part="with"] fieldset')).not.toHaveCount(0);
  });

for (const width of [320, 390, 640])
  test(`the note stands 14px below the name at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/?scene=timeline-form&theme=light");
    for (const part of parts) {
      const form = page.locator(`[data-scene-part="${part}"] .timeline-meta-card`);
      const input = await box(form.locator(".timeline-title-field").getByRole("textbox"));
      const note = await box(form.locator(".note-editor"));
      expect(note.y - input.y - input.height, part).toBeCloseTo(14, 0);
    }
  });
