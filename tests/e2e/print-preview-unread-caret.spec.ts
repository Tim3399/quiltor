import type { Locator, Page } from "@playwright/test";
import type { Manuscript } from "../../packages/client/src/modules/manuscript";
import { DEFAULT_BOOK_LAYOUT } from "../../packages/client/src/modules/manuscript/bookLayout";
import { seedManuscriptWorld } from "./support/seed";
import { openToolbarOverflow } from "./support/toolbar-overflow";
import { expect, test } from "./support/world-fixture";

// T-570: an arrow key moves the browser's caret at once, and CodeMirror takes it over a moment
// later. When the print preview opened inside that moment, it kept CodeMirror's older position
// and the caret came back one character early (macOS since 3.26.2). The moment is stretched
// here by holding CodeMirror's reader of the native selection until the preview is open.

const paragraph =
  "Der Morgen lag still über dem Hafen. Zwischen den Häusern zog Nebel auf, und am Kai wartete Anna auf das erste Schiff. ";
const manuscript: Manuscript = {
  bookLayout: {
    ...DEFAULT_BOOK_LAYOUT,
    bookTitle: "Die Stadt am Wasser",
    author: "Anna Beispiel",
    showDate: false,
    showVersion: false,
  },
  chapters: [
    {
      id: "c1",
      title: "Ankunft",
      note: "",
      body: `Startpunkt am Hafen.\n\n${paragraph.repeat(6)}`,
    },
    { id: "c2", title: "Das Versprechen", note: "", body: paragraph.repeat(4) },
  ],
};

const documentStartKey = process.platform === "darwin" ? "Meta+ArrowUp" : "Control+Home";

type HeldView = {
  state: { selection: { main: { head: number } } };
  observer: { readSelectionRange?: () => boolean };
};
type ViewHost = Element & {
  cmTile?: { root?: { view?: HeldView }; view?: HeldView };
  cmView?: { view?: HeldView };
};

// Both run in the page, so each finds the view itself: the CodeMirror view behind the chapter
// text, through the back-reference CodeMirror keeps on its content node.

/** Where the editor's own state holds the caret. */
function editorHead(root: Element) {
  const content = (
    root.matches(".cm-content") ? root : root.querySelector(".cm-content")
  ) as ViewHost | null;
  const view = content?.cmTile?.root?.view ?? content?.cmTile?.view ?? content?.cmView?.view;
  if (!view) throw new Error("Expected a CodeMirror view behind the chapter text");
  return view.state.selection.main.head;
}

/**
 * Holds every read of the native selection by CodeMirror until `window.releaseSelectionReads`.
 * observer.readSelectionRange is the one path by which the view reads it (selectionchange,
 * keys, measures); it is private and touched only by this test.
 */
function holdSelectionReads(root: Element) {
  const content = (
    root.matches(".cm-content") ? root : root.querySelector(".cm-content")
  ) as ViewHost | null;
  const view = content?.cmTile?.root?.view ?? content?.cmTile?.view ?? content?.cmView?.view;
  if (typeof view?.observer.readSelectionRange !== "function") {
    throw new Error("Expected CodeMirror's reader of the native selection");
  }
  const observer = view.observer;
  observer.readSelectionRange = () => false;
  (window as Window & { releaseSelectionReads?: () => void }).releaseSelectionReads = () => {
    delete observer.readSelectionRange;
  };
}

/** Where the browser's own caret stands in the editor's text, or null outside it. */
function nativeCaret(root: Element) {
  const selection = document.getSelection();
  if (!selection?.isCollapsed || !selection.anchorNode || !root.contains(selection.anchorNode)) {
    return null;
  }
  const range = document.createRange();
  range.selectNodeContents(root);
  range.setEnd(selection.anchorNode, selection.anchorOffset);
  return range.toString().length;
}

async function expectNativeCaret(editor: Locator, offset: number) {
  await expect.poll(() => editor.evaluate(nativeCaret)).toBe(offset);
}

/**
 * Puts the caret at `offset` with arrow keys, the last of them while CodeMirror may not read
 * the native selection: the browser shows the caret at `offset`, the editor state still one
 * before. The hold stays until `releaseSelectionReads`.
 */
async function moveCaretUnread(page: Page, editor: Locator, offset: number) {
  await editor.click();
  await page.keyboard.press(documentStartKey);
  await expect(editor.locator(".cm-line").first()).toHaveText("Startpunkt am Hafen.");
  for (let index = 0; index < offset - 1; index += 1) await page.keyboard.press("ArrowRight");
  await expect.poll(() => editor.evaluate(editorHead)).toBe(offset - 1);
  await editor.evaluate(holdSelectionReads);
  await page.keyboard.press("ArrowRight");
  await expectNativeCaret(editor, offset);
  // The state the task names: the author sees the caret at `offset`, the editor holds one less.
  expect(await editor.evaluate(editorHead)).toBe(offset - 1);
}

async function releaseSelectionReads(page: Page) {
  await page.evaluate(() =>
    (window as Window & { releaseSelectionReads?: () => void }).releaseSelectionReads?.(),
  );
}

const pageErrors: string[] = [];
test.beforeEach(({ page }) => {
  pageErrors.length = 0;
  page.on("pageerror", (error) => pageErrors.push(error.message));
});
test.afterEach(() => expect(pageErrors).toEqual([]));

test("Print preview keeps the caret the author sees, read or not", async ({ page }) => {
  test.setTimeout(90_000);
  await seedManuscriptWorld(page, "Buchsatzprüfung", manuscript);
  const editor = page.getByRole("textbox", { name: "Kapiteltext", exact: true });
  await moveCaretUnread(page, editor, 4);

  await openToolbarOverflow(page, "Manuskript", "Druckansicht");
  await expect(page.locator(".print-document")).toHaveAttribute("data-book-ready", "true", {
    timeout: 60_000,
  });
  await releaseSelectionReads(page);
  await openToolbarOverflow(page, "Manuskript", "Druckansicht");

  await expect(editor).toBeFocused();
  await expectNativeCaret(editor, 4);
  await page.keyboard.type("@");
  await expect.poll(() => editor.textContent()).toContain("Star@tpunkt");
});

test("Leaving Text from print preview keeps the caret the author sees", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "wide",
    "Editor session persistence is independent of viewport width.",
  );
  test.setTimeout(90_000);
  await seedManuscriptWorld(page, "Buchsatzprüfung", manuscript);
  const editor = page.getByRole("textbox", { name: "Kapiteltext", exact: true });
  await moveCaretUnread(page, editor, 4);

  await openToolbarOverflow(page, "Manuskript", "Druckansicht");
  await expect(page.locator(".print-document")).toHaveAttribute("data-book-ready", "true", {
    timeout: 60_000,
  });
  await releaseSelectionReads(page);
  const binder = page.getByRole("complementary", { name: "Kapitel" });
  await binder.getByText("Das Versprechen", { exact: true }).click();
  await page.getByRole("button", { name: "Figuren", exact: true }).click();
  await expect(page.getByLabel("Figuren und Beziehungen")).toBeVisible();
  await page.getByRole("button", { name: "Text", exact: true }).click();
  await page.getByRole("toolbar", { name: "Manuskript" }).waitFor();

  await expect(page.getByLabel("Kapiteltitel")).toHaveValue("Ankunft");
  await expect(editor).toBeFocused();
  await expectNativeCaret(editor, 4);
  await page.keyboard.type("@");
  await expect.poll(() => editor.textContent()).toContain("Star@tpunkt");
});

test("Leaving Text directly keeps the caret the author sees", async ({ page }, testInfo) => {
  test.skip(
    testInfo.project.name !== "wide",
    "Editor session persistence is independent of viewport width.",
  );
  test.setTimeout(90_000);
  await seedManuscriptWorld(page, "Buchsatzprüfung", manuscript);
  const editor = page.getByRole("textbox", { name: "Kapiteltext", exact: true });
  await moveCaretUnread(page, editor, 4);

  await page.getByRole("button", { name: "Figuren", exact: true }).click();
  await expect(page.getByLabel("Figuren und Beziehungen")).toBeVisible();
  await releaseSelectionReads(page);
  await page.getByRole("button", { name: "Text", exact: true }).click();
  await page.getByRole("toolbar", { name: "Manuskript" }).waitFor();

  await expect(page.getByLabel("Kapiteltitel")).toHaveValue("Ankunft");
  await expect(editor).toBeFocused();
  await expectNativeCaret(editor, 4);
  await page.keyboard.type("@");
  await expect.poll(() => editor.textContent()).toContain("Star@tpunkt");
});
