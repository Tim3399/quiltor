// T-698: a card of the figure board moved with the arrow keys keeps its place like a dragged one.
import type { Page } from "@playwright/test";
import type { FigureNode } from "../../packages/client/src/modules/story-world";
import { seedExampleWorld } from "./support/example-world";
import { expect, test } from "./support/world-fixture";

test.skip(({ viewport }) => (viewport?.width ?? 0) < 1200, "The board fills the wide canvas.");

const showFigures = (page: Page) =>
  page.getByRole("button", { name: "Figuren", exact: true }).click();

async function openBoard(page: Page) {
  const world = await seedExampleWorld(page);
  await page.goto(`/?world=${world.id}`);
  await showFigures(page);
  const id = world.ids.figures.mara;
  const card = page.locator(`.figure-workspace .react-flow__node[data-id="${id}"]`);
  await expect(card).toBeVisible();
  const stored = async () => {
    const answer = await page.request.get(`/api/state?world=${world.id}`);
    const nodes = (await answer.json()).payload.nodes as FigureNode[];
    const node = nodes.find((candidate) => candidate.id === id);
    if (!node) throw new Error("the stored world has lost the card");
    return { x: node.x, y: node.y };
  };
  return { card, stored };
}

test("A card moved with the arrow keys is saved, undone as one step, and stays", async ({
  page,
}) => {
  const { card, stored } = await openBoard(page);
  const before = await stored();
  await card.focus();
  await page.keyboard.press("Enter");

  // Held: the browser repeats the key.
  await page.keyboard.down("ArrowRight");
  for (let repeat = 0; repeat < 4; repeat += 1) await page.keyboard.down("ArrowRight");
  await page.keyboard.up("ArrowRight");
  await expect.poll(async () => (await stored()).x).toBeGreaterThan(before.x + 40);
  const held = await stored();

  // The card still has the focus and the selection, so the next press moves it on.
  await expect(card).toBeFocused();
  await page.waitForTimeout(700); // longer than what the history takes for one step
  await page.keyboard.press("ArrowDown");
  await expect.poll(async () => (await stored()).y).toBeGreaterThan(held.y);
  const moved = await stored();
  const shown = await card.getAttribute("style");

  await page.reload();
  await showFigures(page);
  await expect(card).toBeVisible();
  expect(await stored()).toEqual(moved);
  const place = (style: string | null) => /translate\([^)]*\)/.exec(style ?? "")?.[0];
  expect(place(await card.getAttribute("style"))).toBe(place(shown));
});

test("Each press or held key is one step of undo", async ({ page }) => {
  const { card, stored } = await openBoard(page);
  const before = await stored();
  await card.focus();
  await page.keyboard.press("Enter");
  await page.keyboard.down("ArrowRight");
  for (let repeat = 0; repeat < 4; repeat += 1) await page.keyboard.down("ArrowRight");
  await page.keyboard.up("ArrowRight");
  await expect.poll(async () => (await stored()).x).toBeGreaterThan(before.x + 40);
  const held = await stored();
  await page.waitForTimeout(700); // longer than what the history takes for one step
  await page.keyboard.press("ArrowDown");
  await expect.poll(async () => (await stored()).y).toBeGreaterThan(held.y);

  const undo = page.getByRole("button", { name: "Figurenboard rückgängig", exact: true });
  await undo.click();
  await expect.poll(stored).toEqual(held);
  await undo.click();
  await expect.poll(stored).toEqual(before);
});
