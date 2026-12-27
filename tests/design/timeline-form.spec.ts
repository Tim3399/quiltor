import { expect, test } from "@playwright/test";

// T-710: name and note of a moment stand on one line, the name one line high, the note wider.
for (const width of [1100, 1440]) {
  test(`name and note of a moment share a line at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/?scene=timeline-form&theme=light");
    for (const part of ["without", "with"]) {
      const form = page.locator(`[data-scene-part="${part}"] .timeline-meta-card`);
      const name = form.locator(".timeline-title-field");
      const note = form.locator(".note-editor");
      await expect(note.getByRole("textbox")).toBeVisible();
      const [left, right] = [await name.boundingBox(), await note.boundingBox()];
      expect(Math.abs((left?.y ?? 0) - (right?.y ?? 99)), `${part}: tops`).toBeLessThanOrEqual(1);
      expect(right?.width, `${part}: note width`).toBeGreaterThanOrEqual(left?.width ?? 0);
      const input = await name.getByRole("textbox").boundingBox();
      expect(input?.height, `${part}: name height`).toBeLessThanOrEqual(48);
    }
    await expect(page.locator('[data-scene-part="without"] fieldset')).toHaveCount(0);
    await expect(page.locator('[data-scene-part="with"] fieldset')).not.toHaveCount(0);
  });
}
