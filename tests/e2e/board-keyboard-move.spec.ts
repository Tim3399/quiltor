// T-698: a card moved with the arrow keys keeps its place like a dragged one, on every board.
import type { Page } from "@playwright/test";
import { WORLD } from "../world/ids.generated";
import { seedExampleWorld } from "./support/example-world";
import { expect, test } from "./support/world-fixture";

test.skip(({ viewport }) => (viewport?.width ?? 0) < 1200, "The boards fill the wide canvas.");

type StoredCard = { id: string; x: number; y: number; mapX?: number; mapY?: number };
type Board = {
  name: string;
  tab: string;
  surface: string;
  endpoint: string;
  card: string;
  /** Where the board keeps a card's place. */
  place: (card: StoredCard) => { x: number; y: number };
};
const own = ({ x, y }: StoredCard) => ({ x, y });
const BOARDS: Board[] = [
  {
    name: "figure board",
    tab: "Figuren",
    surface: ".figure-workspace",
    endpoint: "state",
    card: WORLD.figures.mara,
    place: own,
  },
  {
    name: "place board",
    tab: "Orte",
    surface: ".places-workspace",
    endpoint: "state",
    card: WORLD.figures.leuchtturm,
    place: ({ mapX = Number.NaN, mapY = Number.NaN }) => ({ x: mapX, y: mapY }),
  },
  {
    name: "storyboard",
    tab: "Storyboard",
    surface: ".storyboard-flow",
    endpoint: "storyboards",
    card: WORLD.cards.noteArrival,
    place: own,
  },
];

const show = (page: Page, board: Board) =>
  page.getByRole("button", { name: board.tab, exact: true }).click();

async function openBoard(page: Page, board: Board) {
  const world = await seedExampleWorld(page);
  await page.goto(`/?world=${world.id}`);
  await show(page, board);
  const card = (id = board.card) =>
    page.locator(`${board.surface} .react-flow__node[data-id="${id}"]`);
  await expect(card()).toBeVisible();
  const stored = async (id = board.card) => {
    const answer = await page.request.get(`/api/${board.endpoint}?world=${world.id}`);
    const nodes = (await answer.json()).payload.nodes as StoredCard[];
    const node = nodes.find((candidate) => candidate.id === id);
    if (!node) throw new Error("the stored world has lost the card");
    return board.place(node);
  };
  return { card, stored };
}

/** A held key: the browser repeats it. */
async function hold(page: Page, key: string, pause = 0) {
  await page.keyboard.down(key);
  for (let repeat = 0; repeat < 4; repeat += 1) {
    if (repeat === 2) await page.waitForTimeout(pause);
    await page.keyboard.down(key);
  }
  await page.keyboard.up(key);
}
const LONGER_THAN_ONE_STEP = 700; // what the history joins into one step of undo ends at 650 ms

for (const board of BOARDS) {
  test(`A card moved with the arrow keys is saved and stays: ${board.name}`, async ({ page }) => {
    const { card, stored } = await openBoard(page, board);
    const before = await stored();
    await card().focus();
    await page.keyboard.press("Enter");
    await hold(page, "ArrowRight");
    await expect.poll(async () => (await stored()).x).toBeGreaterThan(before.x + 20);
    const held = await stored();

    // The card still has the focus and the selection, so the next press moves it on.
    await expect(card()).toBeFocused();
    await page.waitForTimeout(LONGER_THAN_ONE_STEP);
    await page.keyboard.press("ArrowDown");
    await expect.poll(async () => (await stored()).y).toBeGreaterThan(held.y);
    const moved = await stored();
    const place = async () =>
      /translate\([^)]*\)/.exec((await card().getAttribute("style")) ?? "")?.[0];
    const shown = await place();

    await page.reload();
    await show(page, board);
    await expect(card()).toBeVisible();
    expect(await stored()).toEqual(moved);
    expect(await place()).toBe(shown);
  });

  test(`A held key is one step of undo, and so is a later press: ${board.name}`, async ({
    page,
  }) => {
    const { card, stored } = await openBoard(page, board);
    const before = await stored();
    await card().focus();
    await page.keyboard.press("Enter");
    await hold(page, "ArrowRight", LONGER_THAN_ONE_STEP);
    await expect.poll(async () => (await stored()).x).toBeGreaterThan(before.x + 20);
    const held = await stored();
    await page.waitForTimeout(LONGER_THAN_ONE_STEP);
    await page.keyboard.press("ArrowDown");
    await expect.poll(async () => (await stored()).y).toBeGreaterThan(held.y);

    const undo = page.getByRole("button", { name: "Rückgängig", exact: true });
    await undo.click();
    await expect.poll(stored).toEqual(held);
    await undo.click();
    await expect.poll(stored).toEqual(before);
  });
}

test("A storyboard group moved with the arrow keys takes its cards along", async ({ page }) => {
  const { card, stored } = await openBoard(page, BOARDS[2]);
  const group = WORLD.cards.groupActOne;
  const before = { group: await stored(group), note: await stored() };
  await card(group).focus();
  await page.keyboard.press("Enter");
  await hold(page, "ArrowRight");
  await expect.poll(async () => (await stored(group)).x).toBeGreaterThan(before.group.x + 20);
  const moved = (await stored(group)).x - before.group.x;
  expect(await stored()).toEqual({ x: before.note.x + moved, y: before.note.y });
});
