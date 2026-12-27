import { getViewportForBounds } from "@xyflow/react";
import { drawnFigures, exampleWorldDocuments, mockExampleWorld } from "./support/example-world";
import { expect, test } from "./support/transient-network";

/**
 * T-684: in the first view of the figure board no card lies under the minimap, and the cards are
 * no smaller for it than they have to be (D-807). Each size compares the view with React Flow's
 * plain fit of the same cards: where that is already clear, the zoom is the plain fit's.
 *
 * At 900px, the regular width, a low window puts cards under the minimap; on a wide window the
 * test world's lower right corner is empty. At 800px the minimap is the smaller one.
 */
const SIZES = [
  { width: 900, height: 760 },
  { width: 900, height: 660, plainFitCovers: true },
  { width: 800, height: 660 },
  // A canvas of 1240x640, whatever the window's bars take: the size D-807 was decided on.
  { width: 1440, height: 900, canvas: { width: 1240, height: 640 }, plainFitCovers: false },
];

type Rect = { left: number; top: number; right: number; bottom: number };
const overlap = (a: Rect, b: Rect) =>
  a.right > b.left && a.left < b.right && a.bottom > b.top && a.top < b.bottom;

for (const { width, height, canvas, plainFitCovers } of SIZES) {
  const name = canvas ? `a ${canvas.width}x${canvas.height} canvas` : `${width}x${height}`;
  test(`At ${name} the first view keeps its cards clear of the minimap and as large as it can`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await mockExampleWorld(page);
    const flow = page.locator(".figure-stage .react-flow");
    const open = async () => {
      await page.goto("/?world=example-world");
      await page.getByRole("button", { name: "Figuren", exact: true }).click();
      await expect(page.locator(".figure-stage .react-flow__minimap")).toBeVisible();
      await expect(page.locator(".figure-stage .react-flow__node")).toHaveCount(
        drawnFigures(exampleWorldDocuments().storyWorld).length,
      );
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
    let last = await measure();
    await expect
      .poll(async () => {
        const before = JSON.stringify(last.view);
        last = await measure();
        return JSON.stringify(last.view) === before && last.view.zoom !== 1;
      })
      .toBe(true);

    const { size, view, minimap, cards } = last;
    // The cards on the board itself, and from them the fit without any regard to the minimap.
    const board = cards.map((card) => ({
      left: (card.left - view.x) / view.zoom,
      top: (card.top - view.y) / view.zoom,
      right: (card.right - view.x) / view.zoom,
      bottom: (card.bottom - view.y) / view.zoom,
    }));
    const x = Math.min(...board.map((card) => card.left));
    const y = Math.min(...board.map((card) => card.top));
    const plain = getViewportForBounds(
      {
        x,
        y,
        width: Math.max(...board.map((card) => card.right)) - x,
        height: Math.max(...board.map((card) => card.bottom)) - y,
      },
      size.width,
      size.height,
      0.08,
      2.2,
      0.1,
    );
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

    expect(cards.filter((card) => overlap(card, minimap)).map((card) => card.id)).toEqual([]);
    if (plainFitCovers !== undefined) expect(covered, "the plain fit covers").toBe(plainFitCovers);
    if (covered) expect(view.zoom).toBeLessThanOrEqual(plain.zoom + 0.002);
    else expect(view.zoom).toBeCloseTo(plain.zoom, 2);
  });
}
