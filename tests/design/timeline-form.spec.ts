import { expect, test } from "@playwright/test";

// T-258: in the moment's panel the name stands above the note, both as wide as the column.
for (const width of [1100, 1440]) {
  test(`name and note of a moment stand below each other at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/?scene=timeline-form&theme=light");
    for (const part of ["without", "with"]) {
      const form = page.locator(`[data-scene-part="${part}"] .timeline-meta-card`);
      const name = form.locator(".timeline-title-field");
      const note = form.locator(".note-editor");
      await expect(note.getByRole("textbox")).toBeVisible();
      const [upper, lower] = [await name.boundingBox(), await note.boundingBox()];
      expect(lower?.y ?? 0, `${part}: note below name`).toBeGreaterThanOrEqual(
        (upper?.y ?? 0) + (upper?.height ?? 0) - 1,
      );
      expect(
        Math.abs((lower?.x ?? 0) - (upper?.x ?? 99)),
        `${part}: same left`,
      ).toBeLessThanOrEqual(1);
      const input = await name.getByRole("textbox").boundingBox();
      expect(input?.height, `${part}: name height`).toBeLessThanOrEqual(48);
    }
    await expect(page.locator('[data-scene-part="without"] fieldset')).toHaveCount(0);
    await expect(page.locator('[data-scene-part="with"] fieldset')).not.toHaveCount(0);
  });
}
