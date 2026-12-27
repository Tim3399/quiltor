import { drawnFigures, exampleWorldDocuments, mockExampleWorld } from "./support/example-world";
import { expect, test } from "./support/transient-network";

/**
 * T-684: the first view of the figure board keeps every card clear of the minimap. The fit used
 * to centre the cards in the whole canvas, and on a window that is not very tall the lowest ones
 * lay under the minimap. 900px is the regular width; at 800px the minimap is the smaller one.
 */
const SIZES = [
  { width: 900, height: 760 },
  { width: 900, height: 660 },
  { width: 800, height: 660 },
];

for (const size of SIZES) {
  test(`At ${size.width}x${size.height} no card of the first view lies under the minimap`, async ({
    page,
  }) => {
    await page.setViewportSize(size);
    await mockExampleWorld(page);
    await page.goto("/?world=example-world");
    await page.getByRole("button", { name: "Figuren", exact: true }).click();
    await expect(page.locator(".figure-stage .react-flow__minimap")).toBeVisible();
    const cards = page.locator(".figure-stage .react-flow__node");
    await expect(cards).toHaveCount(drawnFigures(exampleWorldDocuments().storyWorld).length);

    const measure = () =>
      page.locator(".figure-stage").evaluate((stage) => {
        const map = stage.querySelector(".react-flow__minimap")?.getBoundingClientRect();
        if (!map) throw new Error("the minimap is gone");
        const boxes = [...stage.querySelectorAll(".react-flow__node")].map((card) => ({
          id: card.getAttribute("data-id"),
          box: card.getBoundingClientRect(),
        }));
        return {
          // Where the fit has put the cards, to see that it has come to rest.
          view: stage.querySelector<HTMLElement>(".react-flow__viewport")?.style.transform,
          under: boxes
            .filter(
              ({ box }) =>
                box.right > map.left &&
                box.left < map.right &&
                box.bottom > map.top &&
                box.top < map.bottom,
            )
            .map(({ id }) => id),
          lowest: Math.round(map.top - Math.max(...boxes.map(({ box }) => box.bottom))),
        };
      });
    let last = await measure();
    await expect
      .poll(async () => {
        const before = last.view;
        last = await measure();
        return last.view === before && last.view !== "translate(0px, 0px) scale(1)";
      })
      .toBe(true);

    test.info().annotations.push({
      type: "cards above the minimap",
      description: `${last.lowest}px, ${last.view}`,
    });
    expect(last.under).toEqual([]);
  });
}
