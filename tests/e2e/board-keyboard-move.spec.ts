// T-698: a card moved with the arrow keys keeps its place like a dragged one, on every board.
import type { Page } from "@playwright/test";
import { WORLD } from "../world/ids.generated";
import { seedExampleWorld } from "./support/example-world";
import { waitForMapViewport } from "./support/expanded-map-fixture";
import { expect, test } from "./support/world-fixture";

test.skip(({ viewport }) => (viewport?.width ?? 0) < 1200, "The boards fill the wide canvas.");

type StoredCard = { id: string; x: number; y: number; mapX?: number; mapY?: number };
type Board = {
  name: string;
  tab: string;
  surface: string;
  endpoint: string;
  card: string;
  undo: string;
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
    undo: "Figurenboard rückgängig",
    place: own,
  },
  {
    name: "place board",
    tab: "Orte",
    surface: ".places-workspace",
    endpoint: "state",
    card: WORLD.figures.leuchtturm,
    undo: "Orte rückgängig",
    place: ({ mapX = Number.NaN, mapY = Number.NaN }) => ({ x: mapX, y: mapY }),
  },
  {
    name: "storyboard",
    tab: "Storyboard",
    surface: ".storyboard-flow",
    endpoint: "storyboards",
    card: WORLD.cards.noteArrival,
    undo: "Rückgängig",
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

    const undo = page.getByRole("button", { name: board.undo, exact: true });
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
  const shown = () => card().evaluate((element) => element.style.transform);
  const shownBefore = await shown();
  await card(group).focus();
  await page.keyboard.press("Enter");
  // The cards of the group go along while the key is still held.
  await page.keyboard.down("ArrowRight");
  await page.keyboard.down("ArrowRight");
  await expect.poll(shown).not.toBe(shownBefore);
  expect(await stored()).toEqual(before.note);
  await page.keyboard.up("ArrowRight");
  await expect.poll(async () => (await stored(group)).x).toBeGreaterThan(before.group.x + 20);
  // The group stands off the grid at first, so the first step also moves it down onto it.
  const after = await stored(group);
  expect(await stored()).toEqual({
    x: before.note.x + after.x - before.group.x,
    y: before.note.y + after.y - before.group.y,
  });
});

test("On the storyboard the keys act on the card selected with Enter, not on the one clicked before", async ({
  page,
}) => {
  const { card, stored } = await openBoard(page, BOARDS[2]);
  const clicked = WORLD.cards.referenceMara;
  const before = { clicked: await stored(clicked), note: await stored() };
  await card(clicked).click({ position: { x: 8, y: 8 } });
  await expect(card(clicked)).toHaveClass(/\bselected\b/);
  await card().focus();
  await page.keyboard.press("Enter");
  await expect(card(clicked)).not.toHaveClass(/\bselected\b/);
  await page.keyboard.press("ArrowRight");
  await expect.poll(async () => (await stored()).x).toBeGreaterThan(before.note.x);
  const first = await stored();
  await page.keyboard.press("ArrowRight");
  await expect.poll(async () => (await stored()).x).toBeGreaterThan(first.x);
  expect(await stored(clicked)).toEqual(before.clicked);

  await page.keyboard.press("Delete");
  await expect(card()).toHaveCount(0);
  await expect(card(clicked)).toBeVisible();
});

test("On the storyboard Delete removes the card selected with Enter, not the one clicked before", async ({
  page,
}) => {
  const { card } = await openBoard(page, BOARDS[2]);
  const clicked = WORLD.cards.referenceMara;
  await card(clicked).click({ position: { x: 8, y: 8 } });
  await expect(card(clicked)).toHaveClass(/\bselected\b/);
  await card().focus();
  await page.keyboard.press("Enter");
  await expect(card()).toHaveClass(/\bselected\b/);
  await page.keyboard.press("Delete");
  await expect(card()).toHaveCount(0);
  await expect(card(clicked)).toBeVisible();
});

test("An opened-out map stays where it is under the arrow keys, and nothing is there to undo", async ({
  page,
}) => {
  const board = BOARDS[1];
  const { card } = await openBoard(page, board);
  const map = WORLD.figures.nordhafen;
  await page.getByRole("button", { name: "Nordhafen aufklappen", exact: true }).first().click();
  await expect(page.locator(`.react-flow__node-placeMap[data-id="${map}"]`)).toBeVisible();
  await waitForMapViewport(page);
  const shown = () => card(map).evaluate((element) => element.style.transform);
  const before = await shown();
  await card(map).focus();
  await page.keyboard.press("Enter");
  await expect(card(map)).toHaveClass(/\bselected\b/);
  // A step of the keys any sooner would join the opening of the map.
  await page.waitForTimeout(LONGER_THAN_ONE_STEP);
  for (let press = 0; press < 3; press += 1) await page.keyboard.press("ArrowRight");
  await hold(page, "ArrowRight");
  expect(await shown()).toBe(before);
  await expect(card(map)).toHaveClass(/\bselected\b/);
  // One step back closes the map: the keys have added none.
  await page.getByRole("button", { name: board.undo, exact: true }).click();
  await expect(page.locator(`.react-flow__node-placeMap[data-id="${map}"]`)).toHaveCount(0);
});

test("Places dragged by their selection frame keep their arrangement", async ({ page }) => {
  const { card, stored } = await openBoard(page, BOARDS[1]);
  const ids = [WORLD.figures.nordhafen, WORLD.figures.leuchtturm];
  const before = await Promise.all(ids.map(stored));
  const boxes = await Promise.all(ids.map((id) => card(id).boundingBox()));
  const [a, b] = boxes;
  if (!a || !b) throw new Error("a place has no box");
  const corner = (box: typeof a) => ({ x: box.x + box.width, y: box.y + box.height });
  await page.keyboard.down("Shift");
  await page.mouse.move(Math.min(a.x, b.x) - 20, Math.min(a.y, b.y) - 20);
  await page.mouse.down();
  await page.mouse.move(
    Math.max(corner(a).x, corner(b).x) + 20,
    Math.max(corner(a).y, corner(b).y) + 20,
    { steps: 5 },
  );
  await page.mouse.up();
  await page.keyboard.up("Shift");
  const frame = await page.locator(".react-flow__nodesselection-rect").boundingBox();
  if (!frame) throw new Error("the selection has no frame");
  const grab = { x: frame.x + 30, y: frame.y + frame.height - 6 };
  await page.mouse.move(grab.x, grab.y);
  await page.mouse.down();
  await page.mouse.move(grab.x + 40, grab.y + 30, { steps: 5 });
  await page.mouse.up();
  await expect.poll(async () => (await stored(ids[0])).x).toBeGreaterThan(before[0].x);
  const after = await Promise.all(ids.map(stored));
  expect(after[1].x - after[0].x).toBeCloseTo(before[1].x - before[0].x, 3);
  expect(after[1].y - after[0].y).toBeCloseTo(before[1].y - before[0].y, 3);
});
