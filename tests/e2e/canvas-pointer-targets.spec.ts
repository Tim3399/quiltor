import type { Page } from "@playwright/test";
import { mockExampleWorld } from "./support/example-world";
import { hitSizes } from "./support/hit-area";
import { expect, test } from "./support/transient-network";

// T-301: what a pointer hits on a canvas. The React Flow credit takes 24px without taking any
// of the overview map beside it, and its focus ring stays at the link.

const boards = ["Figuren", "Orte", "Storyboard"] as const;
const widths = [
  { width: 1440, height: 900 },
  { width: 1024, height: 768 },
  { width: 720, height: 800 },
] as const;

async function openBoard(page: Page, board: (typeof boards)[number]) {
  // The credit leads to another site; a click that reaches it must not leave this machine.
  await page.context().route(/reactflow\.dev/, (route) => route.abort());
  await page.addInitScript(() => localStorage.setItem("quiltor-interface-language", "de"));
  await mockExampleWorld(page, { include: ["base", "edge"] });
  await page.goto("/?world=example-world");
  await page.getByRole("button", { name: board, exact: true }).click();
  await expect(page.locator(".react-flow__minimap")).toBeVisible();
}

function viewportTransform(page: Page) {
  return page.locator(".react-flow__viewport").first().getAttribute("style");
}

for (const viewport of widths) {
  for (const board of boards) {
    test(`${board} at ${viewport.width}px: the credit takes 24px and none of the overview map`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await openBoard(page, board);
      const credit = page.locator(".react-flow__attribution a");
      await expect
        .poll(async () => (await hitSizes(credit, 24))[0].height, {
          message: "the credit is not 24px high for a pointer",
        })
        .toBeGreaterThanOrEqual(23.5);
      const taken = await page.locator(".react-flow__minimap").evaluate((minimap) => {
        const box = minimap.getBoundingClientRect();
        const others = new Set<string>();
        // The lower right corner, inside the rounded border.
        for (let x = box.right - 60; x < box.right - 6; x += 1) {
          for (let y = box.bottom - 30; y < box.bottom - 1; y += 1) {
            const hit = document.elementFromPoint(x, y);
            if (!minimap.contains(hit))
              others.add(hit?.closest("a, div")?.className.toString() ?? "");
          }
        }
        return [...others];
      });
      expect(taken, "something else takes the pointer on the overview map's corner").toEqual([]);
    });
  }
}

test("a click and a drag in the overview map's lower right corner pan the graph", async ({
  page,
  context,
}) => {
  await page.setViewportSize(widths[0]);
  await openBoard(page, "Figuren");
  const box = await page.locator(".react-flow__minimap").boundingBox();
  if (!box) throw new Error("The overview map has no screen geometry.");
  // The point of the review (1405.5, 852.5 in a 1440x900 window) and its neighbours.
  for (const [fromRight, fromBottom] of [
    [20.5, 7.5],
    [30.5, 7.5],
    [20.5, 4.5],
    [12.5, 10.5],
  ]) {
    const x = box.x + box.width - fromRight;
    const y = box.y + box.height - fromBottom;
    await page.mouse.click(x, y);
    const before = await viewportTransform(page);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x - 30, y - 30, { steps: 5 });
    await page.mouse.up();
    await expect
      .poll(() => viewportTransform(page), { message: `no pan from ${x}, ${y}` })
      .not.toBe(before);
  }
  expect(context.pages(), "a click on the overview map opened another page").toHaveLength(1);
});

test("the credit's keyboard focus ring encloses the link alone", async ({ page }) => {
  await page.setViewportSize(widths[0]);
  await openBoard(page, "Figuren");
  const credit = page.locator(".react-flow__attribution a");
  await page.keyboard.press("Shift");
  await credit.focus();
  expect(await credit.evaluate((link) => link.matches(":focus-visible"))).toBe(true);
  const box = await credit.boundingBox();
  if (!box) throw new Error("The credit has no screen geometry.");
  const clip = { x: box.x - 8, y: box.y - 30, width: box.width + 10, height: box.height + 30 };
  const shown = await page.screenshot({ clip, animations: "disabled" });
  // Without any hit area the ring is the link's own; it must look the same.
  await page.addStyleTag({
    content: ".react-flow__attribution a::after { content: none !important }",
  });
  const bare = await page.screenshot({ clip, animations: "disabled" });
  expect(shown.equals(bare), "the focus ring reaches beyond the link").toBe(true);
});

test("a hairline beside a control is not counted as its width", async ({ page }) => {
  await page.setViewportSize(widths[0]);
  await page.addInitScript(() => localStorage.setItem("quiltor-interface-language", "de"));
  await mockExampleWorld(page);
  await page.goto("/?world=example-world");
  await page.getByRole("button", { name: "Timeline", exact: true }).click();
  // `.story-moment::after` draws a 25x1 connector from each moment to the next.
  const moment = page.locator(".story-moment").first();
  await moment.scrollIntoViewIfNeeded();
  const box = await moment.boundingBox();
  if (!box) throw new Error("The moment has no screen geometry.");
  const [size] = await hitSizes(moment, 400);
  expect(Math.abs(size.width - box.width), `${size.width} for a box of ${box.width}`).toBeLessThan(
    2,
  );
});
