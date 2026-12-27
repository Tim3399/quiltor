import type { Locator, Page } from "@playwright/test";
import type { Manuscript } from "../../packages/client/src/modules/manuscript";
import { DEFAULT_BOOK_LAYOUT } from "../../packages/client/src/modules/manuscript/bookLayout";
import { seedManuscriptWorld } from "./support/seed";
import { openToolbarOverflow } from "./support/toolbar-overflow";
import { expect, test } from "./support/world-fixture";

// T-570 (F-570-1): a writing hint drawn while the chapter text has no focus collapses the
// selection the browser left behind to the start of the line. That is a redraw, not the author:
// the print preview has to keep the caret the author left.

const body = "Hallo Wlt und mehr";

function manuscript(grammarMode: "manual" | "automatic"): Manuscript {
  return {
    bookLayout: { ...DEFAULT_BOOK_LAYOUT, bookTitle: "Probe", author: "Anna Beispiel" },
    grammarMode,
    chapters: [{ id: "c1", title: "Ankunft", note: "", body }],
  };
}

/** Answers the grammar check with one issue on "Wlt", once `answer` has resolved. */
async function mockGrammar(page: Page, answer: Promise<void> = Promise.resolve()) {
  await page.route("**/api/writing-assistance/status", (route) =>
    route.fulfill({
      json: {
        ok: true,
        installed: true,
        stale: false,
        version: "test",
        sources: {},
        grammar: {
          supported: true,
          unsupportedReason: "",
          available: true,
          installed: true,
          running: true,
          version: "6.6",
          javaVersion: 17,
          javaRequired: 17,
          externalConfigured: false,
          externalEnabled: false,
          download: { url: "", checksum: "", license: "LGPL" },
        },
      },
    }),
  );
  await page.route("**/api/writing-assistance/check", async (route) => {
    await answer;
    await route.fulfill({
      json: {
        ok: true,
        language: "de-DE",
        issues: [
          {
            id: "wlt",
            from: 6,
            to: 9,
            ruleId: "SPELL",
            category: "Rechtschreibung",
            message: "Möglicher Tippfehler",
            replacements: ["Welt"],
          },
        ],
      },
    });
  });
}

function collectPageErrors(page: Page) {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  return errors;
}

async function setCaret(page: Page, offset: number) {
  const editor = page.getByRole("textbox", { name: "Kapiteltext", exact: true });
  await expect(editor).toHaveText(body);
  await editor.click();
  await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowUp" : "Control+Home");
  for (let index = 0; index < offset; index += 1) await page.keyboard.press("ArrowRight");
  return editor;
}

/** The browser's own caret as an offset in the chapter text, or null outside it. */
function nativeCaret(root: Element) {
  const selection = document.getSelection();
  if (!selection?.anchorNode || !root.contains(selection.anchorNode)) return null;
  const range = document.createRange();
  range.selectNodeContents(root);
  range.setEnd(selection.anchorNode, selection.anchorOffset);
  return range.toString().length;
}

/** What the hint cases are about: no focus, and the redraw moved the caret to the line start. */
async function expectCaretMovedByRedraw(editor: Locator) {
  await expect(editor).not.toBeFocused();
  await expect.poll(() => editor.evaluate(nativeCaret)).toBe(0);
}

/** Opens the print preview, closes it again and types at the caret that came back. */
async function typeAfterPreview(page: Page, editor: Locator) {
  await page.getByRole("menuitem", { name: "Druckansicht", exact: true }).click();
  await expect(page.locator(".print-document")).toHaveAttribute("data-book-ready", "true", {
    timeout: 60_000,
  });
  await openToolbarOverflow(page, "Manuskript", "Druckansicht");
  await expect(editor).toBeFocused();
  await page.keyboard.type("@");
}

const typedAt = (offset: number) => `${body.slice(0, offset)}@${body.slice(offset)}`;

test.beforeEach(({ browserName: _ }, testInfo) => {
  test.skip(testInfo.project.name !== "wide", "The writing aid sits beside the text when wide.");
  test.setTimeout(90_000);
});

for (const offset of [2, 8, 12]) {
  test(`a hint of a manual check does not move the caret at ${offset}`, async ({ page }) => {
    const errors = collectPageErrors(page);
    await mockGrammar(page);
    await seedManuscriptWorld(page, `Hint ${crypto.randomUUID()}`, manuscript("manual"));
    const editor = await setCaret(page, offset);
    await page.getByRole("radio", { name: "Schreibhilfe", exact: true }).click();
    await page.getByRole("tab", { name: "Grammatik", exact: true }).click();
    await page.getByRole("button", { name: "Text prüfen", exact: true }).click();
    await expect(editor.locator(".writing-issue")).toHaveText("Wlt");
    await openToolbarOverflow(page, "Manuskript");
    await expectCaretMovedByRedraw(editor);
    await typeAfterPreview(page, editor);
    await expect(editor).toHaveText(typedAt(offset));
    expect(errors).toEqual([]);
  });
}

for (const offset of [2, 8]) {
  test(`a hint drawn while the menu is open does not move the caret at ${offset}`, async ({
    page,
  }) => {
    const errors = collectPageErrors(page);
    let answer = () => {};
    await mockGrammar(page, new Promise<void>((resolve) => (answer = resolve)));
    await seedManuscriptWorld(page, `Hint ${crypto.randomUUID()}`, manuscript("automatic"));
    const editor = await setCaret(page, offset);
    await openToolbarOverflow(page, "Manuskript");
    answer();
    await expect(editor.locator(".writing-issue")).toHaveText("Wlt", { timeout: 30_000 });
    await expectCaretMovedByRedraw(editor);
    await typeAfterPreview(page, editor);
    await expect(editor).toHaveText(typedAt(offset));
    expect(errors).toEqual([]);
  });
}

test("the caret stays without a hint", async ({ page }) => {
  const errors = collectPageErrors(page);
  await seedManuscriptWorld(page, `Hint ${crypto.randomUUID()}`, manuscript("manual"));
  const editor = await setCaret(page, 8);
  await openToolbarOverflow(page, "Manuskript");
  await typeAfterPreview(page, editor);
  await expect(editor).toHaveText(typedAt(8));
  expect(errors).toEqual([]);
});

test("a hint drawn while the text has focus leaves the caret where it is", async ({ page }) => {
  const errors = collectPageErrors(page);
  let answer = () => {};
  await mockGrammar(page, new Promise<void>((resolve) => (answer = resolve)));
  await seedManuscriptWorld(page, `Hint ${crypto.randomUUID()}`, manuscript("automatic"));
  const editor = await setCaret(page, 8);
  answer();
  await expect(editor.locator(".writing-issue")).toHaveText("Wlt", { timeout: 30_000 });
  await expect(editor).toBeFocused();
  await openToolbarOverflow(page, "Manuskript");
  await typeAfterPreview(page, editor);
  await expect(editor).toHaveText(typedAt(8));
  expect(errors).toEqual([]);
});
