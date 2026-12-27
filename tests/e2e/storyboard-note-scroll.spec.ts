import type { Page } from "@playwright/test";
import { mockExampleWorld } from "./support/example-world";
import { presetGermanInterface } from "./support/interface";
import { waitForSettledLayout } from "./support/layout-settled";
import { expect, test } from "./support/world-fixture";

// T-373, F-373s1-5: a note past its card's cap scrolls while it is written in, by wheel and by
// finger, and the board under it stays where it is.

const LINES = Array.from({ length: 40 }, (_, line) => `Zeile ${line}`).join("\n");

async function writeLongNote(page: Page) {
  await presetGermanInterface(page);
  const world = await mockExampleWorld(page);
  await page.goto("/?world=example-world");
  await page.getByRole("button", { name: "Storyboard", exact: true }).click();
  await waitForSettledLayout(page);
  const card = page.locator(`.react-flow__node[data-id="${world.ids.cards.referenceMara}"]`);
  const scroller = card.locator(".cm-scroller");
  const measure = () =>
    card.evaluate((node) => {
      const inner = node.querySelector<HTMLElement>(".cm-scroller");
      const selection = window.getSelection();
      const caret = selection?.rangeCount
        ? selection.getRangeAt(0).getBoundingClientRect()
        : undefined;
      const frame = inner?.getBoundingClientRect();
      return {
        card: (node as HTMLElement).offsetHeight,
        hidden: (inner?.scrollHeight ?? 0) - (inner?.clientHeight ?? 0),
        shown: inner?.clientHeight ?? 0,
        top: inner?.scrollTop ?? 0,
        caretInside: Boolean(
          caret && frame && caret.top >= frame.top - 1 && caret.bottom <= frame.bottom + 1,
        ),
      };
    });
  const before = await measure();
  await card.locator(".cm-content").click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.insertText("!");
  // Written in, the note holds the wheel, also after the card measured itself again (F-373s4-8).
  await expect(card.locator(".storyboard-node__note")).toHaveClass(/nowheel/);
  await page.keyboard.insertText(`\n${LINES}`);
  await expect.poll(async () => (await measure()).hidden).toBeGreaterThan(100);
  const view = page.locator(".storyboard-flow .react-flow__viewport");
  return { card, scroller, measure, before, view };
}

test("a long note scrolls with the wheel while it is written in", async ({ page }) => {
  const { scroller, measure, before, view } = await writeLongNote(page);
  const writing = await measure();
  expect(writing.card).toBeGreaterThanOrEqual(before.card);
  expect(writing.shown, "the written text has room").toBeGreaterThan(100);
  expect(writing.caretInside).toBe(true);
  expect(writing.top).toBeGreaterThan(0);
  const board = await view.getAttribute("style");
  await scroller.hover();
  await page.mouse.wheel(0, -4000);
  await expect.poll(async () => (await measure()).top).toBe(0);
  expect(await view.getAttribute("style"), "the board stays").toBe(board);
  await page.locator(".storyboard-toolbar__title").click();
  await expect.poll(async () => (await measure()).card).toBe(writing.card);
});

test.describe("by finger", () => {
  test.use({ hasTouch: true });

  test("a long note scrolls under a finger while it is written in", async ({ page }) => {
    const { scroller, measure, view } = await writeLongNote(page);
    const writing = await measure();
    const box = await scroller.boundingBox();
    if (!box) throw new Error("no scroller");
    const board = await view.getAttribute("style");
    const client = await page.context().newCDPSession(page);
    const x = Math.round(box.x + box.width / 2);
    const touch = (type: "touchStart" | "touchMove" | "touchEnd", y?: number) =>
      client.send("Input.dispatchTouchEvent", {
        type,
        touchPoints: y === undefined ? [] : [{ x, y }],
      });
    // The finger goes down the text, which brings the lines above into view.
    await touch("touchStart", Math.round(box.y + 10));
    for (let step = 1; step <= 8; step += 1) {
      await touch("touchMove", Math.round(box.y + 10 + ((box.height - 20) * step) / 8));
    }
    await touch("touchEnd");
    await expect.poll(async () => (await measure()).top).toBeLessThan(writing.top);
    expect(await view.getAttribute("style"), "the board stays").toBe(board);
  });
});
