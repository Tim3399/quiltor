import type { Locator, Page } from "@playwright/test";
import { seedExampleWorld } from "./support/example-world";
import { expect, test } from "./support/world-fixture";

async function zoomOf(surface: Locator) {
  return surface
    .locator(".react-flow__viewport")
    .evaluate((viewport) => new DOMMatrixReadOnly(getComputedStyle(viewport).transform).a);
}

/** Zooms with one step of the wheel over the bare corner of the canvas. */
async function zoomTo(page: Page, surface: Locator, zoom: number) {
  await surface.locator(".react-flow__pane").hover({ position: { x: 6, y: 6 } });
  // d3-zoom scales by 2 ^ (-delta * 0.002).
  await page.mouse.wheel(0, -Math.log2(zoom / (await zoomOf(surface))) / 0.002);
  await expect.poll(() => zoomOf(surface)).toBeCloseTo(zoom, 2);
}

/**
 * The points of a 44px target around every label that lie on a card: how many there are, and how
 * many of them a label answers.
 */
async function cardPointsAroundLabels(surface: Locator) {
  return surface.evaluate((element) => {
    const cards = [
      ...element.querySelectorAll<HTMLElement>(
        '[data-storyboard-node-kind]:not([data-storyboard-node-kind="group"])',
      ),
    ].map((card) => card.getBoundingClientRect());
    let onCard = 0;
    const taken: string[] = [];
    for (const label of element.querySelectorAll<HTMLElement>(".graph-edge-label")) {
      const box = label.getBoundingClientRect();
      const center = { x: box.left + box.width / 2, y: box.top + box.height / 2 };
      for (let dx = -20; dx <= 20; dx += 4) {
        for (let dy = -20; dy <= 20; dy += 4) {
          const x = center.x + dx;
          const y = center.y + dy;
          if (!cards.some((c) => x > c.left && x < c.right && y > c.top && y < c.bottom)) continue;
          onCard += 1;
          const owner = document.elementFromPoint(x, y)?.closest<HTMLElement>(".graph-edge-label");
          if (owner) taken.push(`${owner.dataset.edgeLabelId} at ${dx}/${dy}`);
        }
      }
    }
    return { onCard, taken };
  });
}

test("a zoomed-out storyboard label leaves the pointer to the cards and stays on the keyboard", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "wide",
    "Graph geometry and pointer selection use one run in a stable desktop viewport.",
  );
  await seedExampleWorld(page);
  await page.getByRole("button", { name: "Storyboard", exact: true }).click();
  const surface = page.locator(".storyboard-flow.graph-edge-surface");
  const labels = surface.locator(".graph-edge-label");
  await expect(labels).toHaveCount(4);
  const inspector = page.getByRole("region", { name: "Verbindung" });

  await zoomTo(page, surface, 0.55);

  // Pointer: no card point belongs to a label, and the middle of a label is its edge line.
  const points = await cardPointsAroundLabels(surface);
  expect(points.onCard, "the board has labels close to its cards").toBeGreaterThan(0);
  expect(points.taken).toEqual([]);
  const label = labels.first();
  const edgeId = await label.getAttribute("data-edge-label-id");
  const edge = surface.locator(`.react-flow__edge[data-id="${edgeId}"]`);
  const box = await label.boundingBox();
  if (!box) throw new Error("The label has no box");
  const middle = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const under = await page.evaluate(
    ({ x, y }) =>
      document.elementFromPoint(x, y)?.closest(".react-flow__edge")?.getAttribute("data-id"),
    middle,
  );
  expect(under).toBe(edgeId);
  await page.mouse.click(middle.x, middle.y);
  await expect(edge).toHaveClass(/\bselected\b/);
  await expect(inspector).toBeVisible();
  await surface.locator(".react-flow__pane").click({ position: { x: 6, y: 6 } });
  await expect(inspector).toBeHidden();

  // Keyboard: Tab leads from the edge lines to a label, with the focus ring of every button.
  await surface.locator(".react-flow__edge").first().focus();
  const focused = surface.locator(".graph-edge-label:focus");
  for (let press = 0; press < 10 && (await focused.count()) === 0; press += 1) {
    await page.keyboard.press("Tab");
  }
  await expect(focused).toHaveCount(1);
  const focusedId = await focused.getAttribute("data-edge-label-id");
  const ring = await focused.evaluate((element) => {
    const probe = document.createElement("i");
    probe.style.color = "var(--focus)";
    element.append(probe);
    const token = getComputedStyle(probe).color;
    probe.remove();
    const style = getComputedStyle(element);
    return {
      style: style.outlineStyle,
      width: style.outlineWidth,
      isToken: style.outlineColor === token,
    };
  });
  expect(ring).toEqual({ style: "solid", width: "2px", isToken: true });

  // The focus stays on the label across the threshold, in both directions.
  await zoomTo(page, surface, 0.8);
  await expect(focused).toHaveAttribute("data-edge-label-id", focusedId ?? "");
  await expect(focused).toHaveCSS("pointer-events", "auto");
  await zoomTo(page, surface, 0.55);
  await expect(focused).toHaveAttribute("data-edge-label-id", focusedId ?? "");
  await expect(focused).toHaveCSS("pointer-events", "none");

  // Both keys of a button open the relationship. Space is also React Flow's key for panning,
  // which leaves it to a focused button.
  const focusedLabel = surface.locator(`.graph-edge-label[data-edge-label-id="${focusedId}"]`);
  const focusedEdge = surface.locator(`.react-flow__edge[data-id="${focusedId}"]`);
  for (const key of ["Enter", "Space"]) {
    await surface.locator(".react-flow__pane").click({ position: { x: 6, y: 6 } });
    await expect(inspector, `before ${key}`).toBeHidden();
    await focusedLabel.focus();
    await page.keyboard.press(key);
    await expect(focusedEdge, `after ${key}`).toHaveClass(/\bselected\b/);
    await expect(inspector, `after ${key}`).toBeVisible();
  }
});
