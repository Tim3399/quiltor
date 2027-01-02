import type { Page } from "@playwright/test";
import { seedManuscriptWorld } from "./support/seed";
import { expect, test } from "./support/world-fixture";

// T-455: a text from outside, an undo above all, leaves the caret at its words and in sight.

const LINES = Array.from({ length: 120 }, (_, at) => `Zeile ${at} liegt still am Wasser.`);
const BODY = LINES.join("\n");
const text = (page: Page) => page.getByLabel("Kapiteltext");
const line = (page: Page, at: number) =>
  text(page).locator(".cm-line", { hasText: `Zeile ${at} ` });
const undo = (page: Page) => page.keyboard.press("ControlOrMeta+z");
const scrolled = (page: Page) =>
  page.locator(".editor-scroll").evaluate((element) => element.scrollTop);
/** Waits out the time in which typing shares one step of the history. */
const nextStep = (page: Page) => page.waitForTimeout(800);

/** Whether the caret stands inside the visible part of the text. */
const caretInSight = (page: Page) =>
  page.evaluate(() => {
    const range = window.getSelection()?.getRangeAt(0);
    const start = range?.startContainer;
    const element = start instanceof Element ? start : start?.parentElement;
    const box = range?.getClientRects()[0] ?? element?.getBoundingClientRect();
    const room = document.querySelector(".editor-scroll")?.getBoundingClientRect();
    return (
      !!element?.closest(".cm-content") &&
      !!box &&
      !!room &&
      box.top >= room.top &&
      box.bottom <= Math.min(room.bottom, window.innerHeight)
    );
  });

async function open(page: Page) {
  await seedManuscriptWorld(page, "Schreibmarke", {
    chapters: [{ id: "c1", title: "Lang", body: BODY, note: "" }],
  });
  await expect(line(page, 0)).toBeVisible();
}

/** Puts the caret behind the text of a line in the middle of the chapter. */
async function caretBehind(page: Page, at: number) {
  await text(page).click();
  await expect(async () => {
    await page.locator(".editor-scroll").evaluate((element, share) => {
      element.scrollTop = element.scrollHeight * share;
    }, at / LINES.length);
    // At the right end of the line, behind its last word: End only scrolls on macOS.
    const box = await line(page, at).boundingBox({ timeout: 500 });
    if (!box) throw new Error("the line is not drawn yet");
    const position = { x: box.width - 2, y: box.height - 4 };
    await line(page, at).click({ position, timeout: 500 });
  }).toPass();
}

const scrollTo = (page: Page, share: number) =>
  page.locator(".editor-scroll").evaluate((element, part) => {
    element.scrollTop = element.scrollHeight * part;
  }, share);

test("Typing goes on where it was taken back, and the page stays where it is", async ({ page }) => {
  await open(page);
  await caretBehind(page, 60);
  // In one piece: typed letters share a step only on a quick machine.
  await nextStep(page);
  await page.keyboard.insertText(" Kern");
  await nextStep(page);
  await page.keyboard.insertText(" und Lau warten");
  await expect(line(page, 60)).toHaveText(`${LINES[60]} Kern und Lau warten`);
  const before = await scrolled(page);
  await undo(page);
  await expect(line(page, 60)).toHaveText(`${LINES[60]} Kern`);
  await page.keyboard.insertText(" ging.");
  await expect(line(page, 60)).toHaveText(`${LINES[60]} Kern ging.`);
  expect(Math.abs((await scrolled(page)) - before)).toBeLessThan(2);
});

test("An undo shows its place to an author who has scrolled away", async ({ page }) => {
  await open(page);
  await caretBehind(page, 60);
  await nextStep(page);
  await page.keyboard.insertText("!");
  await expect(line(page, 60)).toHaveText(`${LINES[60]}!`);
  await scrollTo(page, 0);
  await expect.poll(() => scrolled(page)).toBe(0);
  await expect(line(page, 0)).toBeVisible();
  await undo(page);
  await expect(line(page, 60)).toHaveText(LINES[60]);
  await expect.poll(() => caretInSight(page)).toBe(true);
});

test("An undo elsewhere leaves the page where the author reads", async ({ page }) => {
  await open(page);
  await caretBehind(page, 20);
  await nextStep(page);
  await page.keyboard.insertText("!");
  await expect(line(page, 20)).toHaveText(`${LINES[20]}!`);
  await caretBehind(page, 60);
  await scrollTo(page, 0);
  await expect(line(page, 0)).toBeVisible();
  await expect.poll(() => scrolled(page)).toBe(0);
  await undo(page);
  await expect(text(page)).not.toContainText("Wasser.!");
  await page.waitForTimeout(500);
  expect(await scrolled(page)).toBe(0);
});

test("The caret is in sight after a passage longer than the window is taken back", async ({
  page,
}) => {
  await open(page);
  await caretBehind(page, 60);
  await nextStep(page);
  const passage = Array.from({ length: 80 }, (_, at) => `Eingefügt ${at}.`).join("\n");
  await page.evaluate((pasted) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", pasted);
    document.activeElement?.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
    );
  }, passage);
  await expect(text(page)).toContainText("Eingefügt 79.");
  await expect.poll(() => caretInSight(page)).toBe(true);
  await nextStep(page);
  await undo(page);
  await expect(text(page)).not.toContainText("Eingefügt");
  await expect.poll(() => caretInSight(page)).toBe(true);
  await page.keyboard.insertText(" Hier.");
  await expect(line(page, 60)).toHaveText(`${LINES[60]} Hier.`);
});

// The lines above shrink from several rows to one. How far the page then moves on under the caret
// depends on the line and the width: line 30 went out of sight in the compact window on Linux,
// line 60 on macOS and Windows.
for (const at of [30, 60])
  test(`The caret in line ${at} is in sight after all replacements of a chapter are taken back`, async ({
    page,
  }) => {
    await open(page);
    await caretBehind(page, at);
    const apple = await page.evaluate(() => /Mac/i.test(navigator.platform));
    await page.keyboard.press(apple ? "Meta+Shift+h" : "Control+h");
    const bar = page.getByRole("search", { name: "Suchen und ersetzen" });
    await bar.getByRole("textbox", { name: "Suchen", exact: true }).fill("still");
    await bar
      .getByRole("textbox", { name: "Ersetzen durch" })
      .fill("so still, dass man die Möwen weit draußen über der Mole rufen hört, und schwer");
    await bar.getByRole("button", { name: `Alle im Kapitel ersetzen (${LINES.length})` }).click();
    await expect(text(page)).toContainText("Möwen");
    // Closes the bar and gives the text the focus back.
    await page.keyboard.press("Escape");
    await expect(text(page)).toBeFocused();
    await expect.poll(() => caretInSight(page)).toBe(true);
    await undo(page);
    await expect(text(page)).not.toContainText("Möwen");
    await expect.poll(() => caretInSight(page)).toBe(true);
  });
