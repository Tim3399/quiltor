import AxeBuilder from "@axe-core/playwright";
import type { Locator, Page } from "@playwright/test";
import { mockExampleWorld } from "./support/example-world";
import { expect, test } from "./support/transient-network";

/**
 * T-261: a relationship of a figure is reached and opened by keyboard alone, at a zoom where the
 * labels on the board are pointer targets and at one where they are not. The way leads through
 * the figure's list; the focus goes to the relationship's panel and back to the entry.
 *
 * Only the zoom is set with the wheel. From there on every step is a key.
 */
const OPENS = "Beziehung im Board öffnen";
const flowOf = (page: Page) => page.locator(".figure-stage .react-flow");

const zoomOf = (flow: Locator) =>
  flow
    .locator(".react-flow__viewport")
    .evaluate((viewport) => new DOMMatrixReadOnly(getComputedStyle(viewport).transform).a);

/** Zooms with one step of the wheel over the bare corner of the canvas. */
async function zoomTo(page: Page, zoom: number) {
  const flow = flowOf(page);
  await flow.locator(".react-flow__pane").hover({ position: { x: 6, y: 6 } });
  // d3-zoom scales by 2 ^ (-delta * 0.002).
  await page.mouse.wheel(0, -Math.log2(zoom / (await zoomOf(flow))) / 0.002);
  await expect.poll(() => zoomOf(flow)).toBeCloseTo(zoom, 2);
}

/** Presses Tab until the target has the focus: it is a stop on the way, wherever it stands. */
async function tabTo(page: Page, target: Locator, name: string) {
  await expect(target, name).toHaveCount(1);
  for (let press = 0; press < 250; press += 1) {
    if (await target.evaluate((element) => element === document.activeElement)) return;
    await page.keyboard.press("Tab");
  }
  throw new Error(`Tab does not lead to ${name}`);
}

async function openFigures(page: Page) {
  const { ids, text } = await mockExampleWorld(page);
  await page.goto("/?world=example-world");
  await page.getByRole("button", { name: "Figuren", exact: true }).click();
  await expect(flowOf(page).locator(".react-flow__node").first()).toBeVisible();
  // Mara and Lumen are joined without a direction (e5).
  const mara = text("el.mara.name");
  return {
    mara,
    ends: `${mara} ↔ ${text("el.lumen.name")}`,
    card: flowOf(page).locator(`.react-flow__node[data-id="${ids.figures.mara}"]`),
    edge: flowOf(page).locator(`.react-flow__edge[data-id="${ids.relationships.e5}"]`),
  };
}

/** The list of the relationships of the figure that is selected. */
async function openList(page: Page) {
  const panel = page.locator(".figure-inspector");
  await tabTo(page, panel.getByRole("tab", { name: "Karte" }), "the tabs of the figure's panel");
  const tab = panel.getByRole("tab", { name: "Beziehungen" });
  for (let press = 0; press < 2; press += 1) await page.keyboard.press("ArrowRight");
  await expect(tab).toBeFocused();
  await expect(tab).toHaveAttribute("aria-selected", "true");
}

for (const zoom of [0.5, 1]) {
  test(`At zoom ${zoom} a relationship is opened and left by keyboard alone`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const { mara, ends, edge } = await openFigures(page);
    await zoomTo(page, zoom);

    const overview = page.locator(".world-overview");
    await tabTo(
      page,
      overview.getByRole("button", { name: mara, exact: true }),
      "the figure in the overview",
    );
    await page.keyboard.press("Enter");
    await openList(page);
    const entry = page.getByRole("button", { name: `${ends}, ${OPENS}`, exact: true });
    await tabTo(page, entry, "the entry of the relationship");
    await expect(page.getByRole("tooltip").filter({ hasText: OPENS })).toBeVisible();

    const boardPanel = page.locator(".graph-edge-inspector--embedded");
    for (const key of ["Enter", "Space"]) {
      await expect(boardPanel, `before ${key}`).toHaveCount(0);
      await page.keyboard.press(key);
      await expect(boardPanel, `after ${key}`).toBeFocused();
      await expect(page.getByRole("heading", { name: ends })).toBeVisible();
      await expect(page.locator(".figure-inspector"), "the relationship fills it").toBeVisible();
      await expect(edge).toHaveClass(/\bselected\b/);
      await page.keyboard.press("Tab");
      await expect(boardPanel.getByRole("textbox", { name: "Beziehung benennen" })).toBeFocused();
      if (key === "Enter") {
        const { violations } = await new AxeBuilder({ page })
          .withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"])
          .analyze();
        expect(violations).toEqual([]);
      }
      await page.keyboard.press("Escape");
      await expect(boardPanel).toHaveCount(0);
      await expect(entry).toBeFocused();
    }
    expect(await zoomOf(flowOf(page)), "the way changes no zoom").toBeCloseTo(zoom, 2);
  });
}

test("Where the figure's panel lies over the canvas the relationship fills it and Escape gives it back", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { card, ends } = await openFigures(page);
  // The overview is not shown at this width: the card on the board is the way to the figure.
  await card.click();
  await openList(page);
  const entry = page.getByRole("button", { name: `${ends}, ${OPENS}`, exact: true });
  await tabTo(page, entry, "the entry of the relationship");
  await page.keyboard.press("Enter");

  const boardPanel = page.locator(".graph-edge-inspector--embedded");
  await expect(boardPanel).toBeFocused();
  await expect(page.locator(".figure-inspector-content")).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(page.locator(".figure-inspector-content")).toBeVisible();
  await expect(entry).toBeFocused();
});
