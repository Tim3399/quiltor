import type { Page } from "@playwright/test";
import { WORLD } from "../world/ids.generated";
import { seedExampleWorld } from "./support/example-world";
import { expect, test } from "./support/world-fixture";

/**
 * T-454: the text the owner renders comes back to the editor one render later. A key that
 * arrives in between must not be undone by it.
 *
 * React schedules renders and passive effects over a MessageChannel. Holding its messages back
 * makes the late render certain instead of a matter of the machine: without the guard, typing
 * loses and moves characters here in every browser.
 */
async function delayRenders(page: Page, milliseconds: number) {
  await page.addInitScript((delay) => {
    const post = MessagePort.prototype.postMessage;
    MessagePort.prototype.postMessage = function (this: MessagePort, ...args: unknown[]) {
      setTimeout(() => (post as (...all: unknown[]) => void).apply(this, args), delay);
    } as typeof post;
  }, milliseconds);
}

async function openChapter(page: Page, title: string) {
  const world = await seedExampleWorld(page, { include: ["base", "edge"], title, open: false });
  await page.goto(`/?world=${world.id}`);
  const editor = page.getByLabel("Kapiteltext");
  await editor.waitFor();
  // The test types into a chapter without text: the check part's empty one.
  const row = page.locator(".binder-chapter-select", { hasText: world.text("ch.x-empty.title") });
  if (!(await row.isVisible())) {
    await page.getByRole("button", { name: "Kapitel", exact: true }).click();
  }
  await row.click();
  // An empty editor's text is its placeholder; the title says it is the right chapter.
  await expect(page.getByLabel("Kapiteltitel")).toHaveValue(world.text("ch.x-empty.title"));
  await expect(editor).toHaveText("Schreib los …");
  return { world, editor };
}

async function type(page: Page, text: string) {
  for (const character of text) {
    await page.keyboard.insertText(character);
    await page.waitForTimeout(12);
  }
}

type StoredChapter = {
  body: string;
  note: string;
  marks?: Array<{ from: number; to: number }>;
};

async function stored(page: Page, worldId: string) {
  const response = await page.request.get(`/api/manuscript?world=${worldId}`);
  const { chapters } = (await response.json()).payload;
  return chapters.find(
    (chapter: { id: string }) => chapter.id === WORLD.chapters.xEmptyChapter,
  ) as StoredChapter;
}

test("typing through late renders loses and moves nothing, in the editor and on the server", async ({
  page,
}) => {
  await delayRenders(page, 35);
  const { world, editor } = await openChapter(page, "Späte Darstellung");
  await editor.click();
  const text = "Der Morgen lag still über dem Hafen, und niemand sprach ein Wort.";
  await type(page, text);
  await expect(editor).toHaveText(text);
  await expect.poll(async () => (await stored(page, world.id)).body).toBe(text);
});

test("bold behind the cursor stays where it is through late renders", async ({ page }) => {
  await delayRenders(page, 35);
  const { world, editor } = await openChapter(page, "Späte Auszeichnung");
  await editor.click();
  await page.keyboard.type("X fett");
  await page.keyboard.press("Shift+Home");
  await page.keyboard.press("ControlOrMeta+b");
  await expect(editor.locator(".text-bold")).toHaveText("X fett");
  await page.waitForTimeout(700);
  if (process.platform === "darwin") {
    // macOS convention (D-589): Home does not move the caret in a text field, it only scrolls.
    // The selection stays as it is and nothing fails; Cmd+Left is the way to the line start.
    const errors: Error[] = [];
    page.on("pageerror", (error) => errors.push(error));
    await page.keyboard.press("Home");
    await page.waitForTimeout(300);
    expect(await page.evaluate(() => window.getSelection()?.toString())).toBe("X fett");
    expect(errors, "Home raised no error").toEqual([]);
    await page.keyboard.press("Meta+ArrowLeft");
  } else {
    await page.keyboard.press("Home");
  }
  await type(page, "abcdefghij ");
  await expect(editor).toHaveText("abcdefghij X fett");
  await expect
    .poll(async () => {
      const chapter = await stored(page, world.id);
      return chapter.marks?.map((mark) => chapter.body.slice(mark.from, mark.to));
    })
    .toEqual(["X fett"]);
});

test("undo and redo reach the editor through late renders", async ({ page }) => {
  await delayRenders(page, 35);
  const { world, editor } = await openChapter(page, "Späte Rücknahme");
  await editor.click();
  await type(page, "Erster Satz.");
  await page.waitForTimeout(1200);
  await type(page, " Zweiter Satz.");
  await page.waitForTimeout(900);
  const toolbar = page.getByRole("toolbar", { name: "Manuskript" });
  await toolbar.getByRole("button", { name: "Rückgängig" }).click();
  await expect(editor).toHaveText("Erster Satz.");
  await expect.poll(async () => (await stored(page, world.id)).body).toBe("Erster Satz.");
  await toolbar.getByRole("button", { name: "Wiederholen" }).click();
  await expect(editor).toHaveText("Erster Satz. Zweiter Satz.");
  await editor.click();
  await page.keyboard.press("ControlOrMeta+End");
  await type(page, " Dritter.");
  await expect(editor).toHaveText("Erster Satz. Zweiter Satz. Dritter.");
});

test("a chapter note keeps every character typed through late renders", async ({ page }) => {
  await delayRenders(page, 35);
  const { world } = await openChapter(page, "Späte Notiz");
  const note = page.locator(".note-editor .cm-content").first();
  await note.click();
  const text = "Wer hat den Schlüssel zuletzt gesehen, und wann genau?";
  await type(page, text);
  await expect(note).toHaveText(text);
  await expect.poll(async () => (await stored(page, world.id)).note).toBe(text);
});

test("an undo that overtakes the late render of a note stays done", async ({ page }) => {
  await delayRenders(page, 250);
  const { world } = await openChapter(page, "Späte Notiz zurück");
  const note = page.locator(".note-editor .cm-content").first();
  await note.click();
  await page.keyboard.insertText("Wer");
  await page.waitForTimeout(1500);
  await page.keyboard.insertText(" war es?");
  await page.keyboard.press("ControlOrMeta+z");
  await expect(note).toHaveText("Wer");
  // Longer than the editor waits before it reports a text that did not arrive.
  await page.waitForTimeout(1500);
  await expect(note).toHaveText("Wer");
  await expect.poll(async () => (await stored(page, world.id)).note).toBe("Wer");
});
