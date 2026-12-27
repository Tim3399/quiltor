import type { Locator } from "@playwright/test";
import { getViewportForBounds } from "@xyflow/react";
import { drawnFigures, exampleWorldDocuments, mockExampleWorld } from "./support/example-world";
import { expect, test } from "./support/transient-network";

/**
 * T-684: in the first view of the figure board, and after its fit button, no card lies under the
 * minimap. The view gives way by the smallest amount for that and never shows the cards in a
 * coarser tier (D-811): in all these sizes a move is enough, so the zoom stays that of React
 * Flow's plain fit.
 *
 * At 900px, the regular width, a low window puts cards under the minimap; on a wide window the
 * test world's lower right corner is empty. At 800px the minimap is the smaller one.
 */
const SIZES = [
  { width: 900, height: 760 },
  { width: 900, height: 660, plainFitCovers: true },
  { width: 800, height: 660 },
  // Canvas sizes, whatever the window's bars take: in the first the cards the plain fit ends
  // with are larger than the ones it was worked out from, the second D-807 was decided on.
  { width: 900, height: 760, canvas: { width: 680, height: 520 }, plainFitCovers: true },
  { width: 1440, height: 900, canvas: { width: 1240, height: 640 }, plainFitCovers: false },
];

/** What the first fit measures: every card in its detail size, whatever tier it ends in. */
const CARD = { width: 200, height: 96 };
const FAVOURITE = { width: 240, height: 112 };

type Rect = { left: number; top: number; right: number; bottom: number };
const overlap = (a: Rect, b: Rect) =>
  a.right > b.left && a.left < b.right && a.bottom > b.top && a.top < b.bottom;

const tierOf = (area: Locator) =>
  area.evaluate((element) => [...element.classList].find((name) => name.startsWith("zoom-")));

for (const { width, height, canvas, plainFitCovers } of SIZES) {
  const name = canvas ? `a ${canvas.width}x${canvas.height} canvas` : `${width}x${height}`;
  test(`At ${name} the board keeps its cards clear of the minimap and in their size`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await mockExampleWorld(page);
    const flow = page.locator(".figure-stage .react-flow");
    const area = page.locator(".figure-workspace .flow-area");
    const figures = drawnFigures(exampleWorldDocuments().storyWorld);
    const open = async () => {
      await page.goto("/?world=example-world");
      await page.getByRole("button", { name: "Figuren", exact: true }).click();
      await expect(page.locator(".figure-stage .react-flow__minimap")).toBeVisible();
      await expect(page.locator(".figure-stage .react-flow__node")).toHaveCount(figures.length);
    };
    await open();
    if (canvas) {
      const box = await flow.boundingBox();
      if (!box) throw new Error("the canvas is not rendered");
      await page.setViewportSize({
        width: width + canvas.width - Math.round(box.width),
        height: height + canvas.height - Math.round(box.height),
      });
      await open();
    }

    /** Everything in pixels of the canvas, and the view React Flow has put it in. */
    const measure = () =>
      flow.evaluate((element) => {
        const origin = element.getBoundingClientRect();
        const rect = (of: Element) => {
          const box = of.getBoundingClientRect();
          return {
            left: box.left - origin.left,
            top: box.top - origin.top,
            right: box.right - origin.left,
            bottom: box.bottom - origin.top,
          };
        };
        const viewport = element.querySelector(".react-flow__viewport");
        const minimap = element.querySelector(".react-flow__minimap");
        if (!viewport || !minimap) throw new Error("the board is gone");
        const matrix = new DOMMatrix(getComputedStyle(viewport).transform);
        return {
          size: { width: origin.width, height: origin.height },
          view: { x: matrix.e, y: matrix.f, zoom: matrix.a },
          minimap: rect(minimap),
          cards: [...element.querySelectorAll(".react-flow__node")].map((card) => ({
            id: card.getAttribute("data-id"),
            ...rect(card),
          })),
        };
      });
    /** The board once its view stands still. */
    const settled = async () => {
      let last = await measure();
      await expect
        .poll(async () => {
          const before = JSON.stringify(last);
          last = await measure();
          return JSON.stringify(last) === before && last.view.zoom !== 1;
        })
        .toBe(true);
      return last;
    };

    const { size, view, minimap, cards } = await settled();
    // The fit without any regard to the minimap, from the cards as the first fit measures them.
    const boxes = figures.map((figure) => ({
      x: figure.x,
      y: figure.y,
      ...(figure.important ? FAVOURITE : CARD),
    }));
    const x = Math.min(...boxes.map((card) => card.x));
    const y = Math.min(...boxes.map((card) => card.y));
    const plain = getViewportForBounds(
      {
        x,
        y,
        width: Math.max(...boxes.map((card) => card.x + card.width)) - x,
        height: Math.max(...boxes.map((card) => card.y + card.height)) - y,
      },
      size.width,
      size.height,
      0.08,
      2.2,
      0.1,
    );
    // And what it would cover, with the cards as they are drawn there.
    const board = cards.map((card) => ({
      left: (card.left - view.x) / view.zoom,
      top: (card.top - view.y) / view.zoom,
      right: (card.right - view.x) / view.zoom,
      bottom: (card.bottom - view.y) / view.zoom,
    }));
    const covered = board.some((card) =>
      overlap(
        {
          left: card.left * plain.zoom + plain.x,
          top: card.top * plain.zoom + plain.y,
          right: card.right * plain.zoom + plain.x,
          bottom: card.bottom * plain.zoom + plain.y,
        },
        minimap,
      ),
    );
    test.info().annotations.push({
      type: "zoom",
      description: `canvas ${Math.round(size.width)}x${Math.round(size.height)}: plain fit ${plain.zoom.toFixed(3)}${covered ? " with cards under the minimap" : ""}, now ${view.zoom.toFixed(3)}`,
    });

    const under = (of: Awaited<ReturnType<typeof measure>>) =>
      of.cards.filter((card) => overlap(card, of.minimap)).map((card) => card.id);
    expect(under({ size, view, minimap, cards }), "under the minimap at first").toEqual([]);
    if (plainFitCovers !== undefined) expect(covered, "the plain fit covers").toBe(plainFitCovers);
    expect(Math.abs(view.zoom - plain.zoom), "the zoom given up").toBeLessThan(0.01);
    const tier = await tierOf(area);
    expect(tier).toBe(plain.zoom < 0.68 ? "zoom-compact" : "zoom-detail");

    // The button fits the cards as they are now, and the second press those the first one left.
    for (const press of ["first", "second"]) {
      await page.locator(".figure-stage .react-flow__controls-fitview").click();
      const pressed = await settled();
      expect(under(pressed), `under the minimap after the ${press} press`).toEqual([]);
      expect(await tierOf(area), `the tier after the ${press} press`).toBe(tier);
      expect(Math.abs(pressed.view.zoom - plain.zoom)).toBeLessThan(0.03);
    }
  });
}
