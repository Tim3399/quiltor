import { seedExampleWorld } from "./support/example-world";
import { expect, test } from "./support/world-fixture";

/**
 * T-410 (F-328-9): on a phone the strip's row may take 70% of the stage, so that a chosen
 * moment's details fit (D-269). That is the limit for a chosen moment, not what the overview
 * should use: with no moment chosen the map keeps more than half, also on the lowest phone the
 * strip is made for. The share with a moment chosen has its own test in
 * timeline-strip-layout.spec.ts.
 */
for (const viewport of [
  { width: 390, height: 844, atLeast: 0.6 },
  { width: 360, height: 640, atLeast: 0.5 },
]) {
  test(`At ${viewport.width}x${viewport.height} the overview leaves the map at least ${viewport.atLeast * 100}%`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    const world = await seedExampleWorld(page, { open: false });
    await page.goto(`/?world=${world.id}`);
    await page.getByRole("button", { name: "Figuren", exact: true }).click();
    const strip = page.locator(".timeline-strip");
    await expect(strip).toBeVisible();
    await expect(strip).not.toHaveClass(/has-moment/);
    const stage = await page.locator(".figure-stage").boundingBox();
    const map = await page.locator(".figure-stage > .flow-area").boundingBox();
    const share = (map?.height ?? 0) / (stage?.height ?? 1);
    test.info().annotations.push({ type: "map share", description: share.toFixed(3) });
    expect(share, JSON.stringify({ stage, map })).toBeGreaterThanOrEqual(viewport.atLeast);
  });
}
