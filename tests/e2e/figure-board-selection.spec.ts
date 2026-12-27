import { drawnFigures, exampleWorldDocuments, mockExampleWorld } from "./support/example-world";
import { expect, test } from "./support/transient-network";

/**
 * T-393: the ring on the figure board stands on the figure the inspector shows, or on none
 * (F-393s3-1), and a click that takes one card out of several leaves the others chosen (F-393s3-2).
 */
// The device calls itself Windows everywhere, and React Flow takes the key from that name. On a Mac
// it has to say Mac: there Control+click opens a context menu, and Command is the key.
test.use({
  userAgent: async ({ userAgent }, use) => {
    const mac = process.platform === "darwin";
    await use(
      mac ? userAgent?.replace(/\(.*?\)/, "(Macintosh; Intel Mac OS X 10_15_7)") : userAgent,
    );
  },
});
test.skip(({ viewport }) => (viewport?.width ?? 0) < 1200, "The board fills the wide canvas.");

test("The ring stands where the inspector says, after a drag and after a click with the modifier", async ({
  page,
}) => {
  await mockExampleWorld(page);
  await page.goto("/?world=example-world");
  await page.getByRole("button", { name: "Figuren", exact: true }).click();
  const [a, b, c] = drawnFigures(exampleWorldDocuments().storyWorld);
  const card = (id: string) => page.locator(`.figure-stage .react-flow__node[data-id="${id}"]`);
  const ringed = () =>
    page
      .locator(".figure-stage .react-flow__node.selected")
      .evaluateAll((cards) => cards.map((element) => element.getAttribute("data-id")).sort());
  const several = (...figures: { id: string }[]) => figures.map(({ id }) => id).sort();
  // The list marks the figure the inspector shows.
  const shown = page.locator(".world-overview__item[aria-current]");
  const shows = (name: string) => expect(shown).toHaveText(name);
  const position = { x: 8, y: 8 };
  const drag = async (id: string) => {
    const place = () => card(id).evaluate((element) => element.style.transform);
    const before = await place();
    const box = await card(id).boundingBox();
    if (!box) throw new Error("the card is not rendered");
    await page.mouse.move(box.x + position.x, box.y + position.y);
    await page.mouse.down();
    await page.mouse.move(box.x + position.x + 30, box.y + position.y + 20, { steps: 5 });
    await page.mouse.up();
    await expect.poll(place).not.toBe(before);
  };
  await expect(card(a.id)).toBeVisible();

  await drag(b.id);
  await expect.poll(ringed).toEqual([]);
  await card(a.id).click({ position });
  await expect.poll(ringed).toEqual([a.id]);
  await drag(b.id);
  await expect.poll(ringed).toEqual([a.id]);
  await shows(a.name);

  const key = "ControlOrMeta";
  const modifiers: (typeof key)[] = [key];
  await card(b.id).click({ position, modifiers });
  await card(c.id).click({ position, modifiers });
  await expect.poll(ringed).toEqual(several(a, b, c));
  await card(b.id).click({ position, modifiers });
  await expect.poll(ringed).toEqual(several(a, c));
  await shows(c.name);
  // The one the inspector shows is taken out: it goes on to one that is still chosen.
  await card(c.id).click({ position, modifiers });
  await expect.poll(ringed).toEqual([a.id]);
  await shows(a.name);

  // The same with a hand that slips: too far for a click, and the snap to the grid
  // moves both cards by 16 (F-393s4-1, F-393s7-3).
  await card(b.id).click({ position, modifiers });
  await expect.poll(ringed).toEqual(several(a, b));
  await shows(b.name);
  const box = await card(b.id).boundingBox();
  if (!box) throw new Error("the card is not rendered");
  await page.keyboard.down(key);
  await page.mouse.move(box.x + position.x, box.y + position.y);
  await page.mouse.down();
  await page.mouse.move(box.x + position.x + 3, box.y + position.y);
  await expect.poll(ringed).toEqual([a.id]);
  await page.mouse.up();
  await page.keyboard.up(key);
  await expect.poll(ringed).toEqual([a.id]);
  await shows(a.name);

  // The last one taken out closes the inspector (F-393s7-1).
  await card(a.id).click({ position, modifiers });
  await expect.poll(ringed).toEqual([]);
  await expect(shown).toHaveCount(0);

  // The keys on a focused card choose as a click does; Escape lets go (F-393s5-2).
  await card(b.id).press("Enter");
  await expect.poll(ringed).toEqual([b.id]);
  await shows(b.name);
  await card(c.id).press("Space");
  await expect.poll(ringed).toEqual([c.id]);
  await shows(c.name);
  await card(c.id).press("Escape");
  await expect.poll(ringed).toEqual([]);
  await expect(shown).toHaveCount(0);
});
