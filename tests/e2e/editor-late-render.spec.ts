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
  noteMarks?: Array<{ from: number; to: number }>;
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
  // Each sentence in one piece: on a slow machine typed letters are more than one step to take back.
  await page.keyboard.insertText("Erster Satz.");
  // Longer than the pause that begins a new step of the history (650 ms).
  await page.waitForTimeout(1200);
  await page.keyboard.insertText(" Zweiter Satz.");
  await expect(editor).toHaveText("Erster Satz. Zweiter Satz.");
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

test("a chapter clicked right after the world opens is opened (T-714)", async ({ page }) => {
  // Long enough that the click always comes before the effects of the first picture.
  await delayRenders(page, 1000);
  const { editor } = await openChapter(page, "Früher Klick");
  await page.waitForTimeout(1500);
  await expect(editor).toHaveText("Schreib los …");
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

test("an undo right after typing in a note stays done", async ({ page }) => {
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

/**
 * T-711: the editor reads a moved caret with `selectionchange`, with its next frame or at an
 * ordinary key press. The first two come late here, as they do on a busy machine: the frame later
 * than any test takes, or a slow run would read the caret in time and prove nothing.
 */
async function readCaretsLate(page: Page) {
  await page.evaluate(() => {
    const stop = (event: Event) => event.stopImmediatePropagation();
    window.addEventListener("selectionchange", stop, { capture: true });
    const frame = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (callback) =>
      window.setTimeout(() => frame(callback), 30_000) as unknown as number;
  });
}

// Home does not move the caret on macOS (D-589).
const lineStart = process.platform === "darwin" ? "Meta+ArrowLeft" : "Home";

const wordRight =
  process.platform === "darwin" ? "Alt+Shift+ArrowRight" : "Control+Shift+ArrowRight";

/** What a phone's keyboard or an accent key sends: code 229, at which the editor reads nothing. */
async function pressUnnamedKey(page: Page, commands: string[] = []) {
  const browser = await page.context().newCDPSession(page);
  await browser.send("Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    windowsVirtualKeyCode: 229,
    commands,
  });
}

/** An accent, and then the letter it becomes. */
async function compose(page: Page) {
  const browser = await page.context().newCDPSession(page);
  await browser.send("Input.imeSetComposition", {
    text: "´",
    selectionStart: 1,
    selectionEnd: 1,
  });
  await browser.send("Input.insertText", { text: "é" });
}

/** The ways to change the text at a caret, with "fett" as the bold word the caret has left. */
const INPUTS: Record<
  string,
  { leave: string; put: (page: Page) => Promise<unknown>; text: string; bold: string }
> = {
  "a dictated word": {
    leave: lineStart,
    put: (page) => page.keyboard.insertText("a "),
    text: "a fett",
    bold: "fett",
  },
  "a composed letter": {
    leave: lineStart,
    put: async (page) => {
      await pressUnnamedKey(page);
      await compose(page);
    },
    text: "éfett",
    bold: "fett",
  },
  "a composition without any key": {
    leave: lineStart,
    put: compose,
    text: "éfett",
    bold: "fett",
  },
  "a pasted word": {
    leave: lineStart,
    put: (page) =>
      page.evaluate(() => {
        const clipboardData = new DataTransfer();
        clipboardData.setData("text/plain", "a ");
        document.activeElement?.dispatchEvent(
          new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
        );
      }),
    text: "a fett",
    bold: "fett",
  },
  "the Delete key": {
    leave: lineStart,
    put: (page) => page.keyboard.press("Delete"),
    text: "ett",
    bold: "ett",
  },
  "the Backspace key": {
    leave: "ArrowRight",
    put: (page) => page.keyboard.press("Backspace"),
    text: "fet",
    bold: "fet",
  },
  "a phone's deletion forwards": {
    leave: lineStart,
    put: (page) => pressUnnamedKey(page, ["deleteForward"]),
    text: "ett",
    bold: "ett",
  },
  "a phone's deletion backwards": {
    leave: "ArrowRight",
    put: (page) => pressUnnamedKey(page, ["deleteBackward"]),
    text: "fet",
    bold: "fet",
  },
};

/** The ways to put in text without an ordinary key press. */
const KEYLESS: Record<string, { put: (page: Page) => Promise<unknown>; text: string }> = {
  "a dictated word": { put: (page) => page.keyboard.insertText("neu"), text: "neu" },
  "a composed letter": { put: compose, text: "é" },
};

/** Saving waits for a pause in typing, and a busy machine takes its time. */
const SAVED = { timeout: 20_000 };

const EDITORS = {
  "the chapter": { content: ".chapter-editor .cm-content", bold: ".text-bold" },
  "a note": { content: ".note-editor .cm-content", bold: ".note-mark--bold" },
} as const;

for (const [where, { content, bold }] of Object.entries(EDITORS)) {
  const boldWord = async (page: Page, title: string) => {
    const { world } = await openChapter(page, title);
    const editor =
      where === "a note" ? page.locator(content).first() : page.getByLabel("Kapiteltext");
    await editor.click();
    await page.keyboard.type("fett");
    await page.keyboard.press("Shift+Home");
    await page.keyboard.press("ControlOrMeta+b");
    await expect(editor.locator(bold)).toHaveText("fett");
    const saved = async () => {
      const chapter = await stored(page, world.id);
      return where === "a note"
        ? { text: chapter.note, marks: chapter.noteMarks }
        : { text: chapter.body, marks: chapter.marks };
    };
    // The marks that come back to the editor would bring the caret along.
    await expect.poll(async () => (await saved()).marks?.length, SAVED).toBe(1);
    return { editor, saved };
  };

  for (const [name, input] of Object.entries(INPUTS))
    test(`${name} right after a bold selection was left takes no mark in ${where}`, async ({
      page,
    }) => {
      const { editor, saved } = await boldWord(page, "Schnell vor dem Fetten");
      await readCaretsLate(page);
      await page.keyboard.press(input.leave);
      await input.put(page);
      await expect(editor).toHaveText(input.text);
      await expect(editor.locator(bold)).toHaveText(input.bold);
      await expect.poll(async () => (await saved()).text, SAVED).toBe(input.text);
      const { text, marks } = await saved();
      expect(marks?.map((mark) => text.slice(mark.from, mark.to))).toEqual([input.bold]);
    });

  test(`a bold word stays bold when a wider selection was left just before in ${where}`, async ({
    page,
  }) => {
    const { editor, saved } = await boldWord(page, "Fett in der Auswahl");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.type(" gedruckt");
    await expect.poll(async () => (await saved()).text, SAVED).toBe("fett gedruckt");
    await expect(editor.locator(bold)).toHaveText("fett");
    await page.keyboard.press("Shift+Home");
    await expect.poll(() => page.evaluate(() => getSelection()?.toString())).toBe("fett gedruckt");
    await readCaretsLate(page);
    await page.keyboard.press(lineStart);
    await page.keyboard.insertText("a ");
    await expect(editor).toHaveText("a fett gedruckt");
    await expect(editor.locator(bold)).toHaveText("fett");
    await expect.poll(async () => (await saved()).text, SAVED).toBe("a fett gedruckt");
    const { text, marks } = await saved();
    expect(marks?.map((mark) => text.slice(mark.from, mark.to))).toEqual(["fett"]);
  });

  for (const [name, input] of Object.entries(KEYLESS)) {
    test(`a bold word stays bold when ${name} replaces a selection just made smaller in ${where}`, async ({
      page,
    }) => {
      const { editor, saved } = await boldWord(page, "Kleinere Auswahl");
      await page.keyboard.press("ArrowRight");
      await page.keyboard.type(" gedruckt");
      await expect.poll(async () => (await saved()).text, SAVED).toBe("fett gedruckt");
      await page.keyboard.press("Shift+Home");
      const selected = () => page.evaluate(() => getSelection()?.toString() ?? "");
      await expect.poll(selected).toBe("fett gedruckt");
      await readCaretsLate(page);
      await page.keyboard.press(wordRight);
      // Windows goes to the start of the next word, the others to the end of this one.
      const rest = await selected();
      expect(rest.trim()).toBe("gedruckt");
      await input.put(page);
      const text = `${"fett gedruckt".slice(0, -rest.length)}${input.text}`;
      await expect(editor).toHaveText(text);
      await expect(editor.locator(bold)).toHaveText("fett");
      await expect.poll(async () => (await saved()).text, SAVED).toBe(text);
      const { marks } = await saved();
      expect(marks?.map((mark) => text.slice(mark.from, mark.to))).toEqual(["fett"]);
    });

    test(`${name} over a selection that still stands replaces it in ${where}`, async ({ page }) => {
      const { editor, saved } = await boldWord(page, "Über die Auswahl");
      await readCaretsLate(page);
      await input.put(page);
      await expect(editor).toHaveText(input.text);
      await expect.poll(async () => (await saved()).text, SAVED).toBe(input.text);
    });
  }
}
