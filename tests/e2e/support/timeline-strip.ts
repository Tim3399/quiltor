import { expect, type Page } from "@playwright/test";
import { seedExampleWorld } from "./example-world";

/** The test world on its figure board, with the timeline strip shown. */
export async function openTimelineStrip(page: Page) {
  const world = await seedExampleWorld(page, { open: false });
  await page.goto(`/?world=${world.id}`);
  await page.getByRole("button", { name: "Figuren", exact: true }).click();
  const strip = page.locator(".timeline-strip");
  await expect(strip).toBeVisible();
  return { world, strip };
}
