import { readFileSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";
import type { Manuscript } from "../../packages/client/src/modules/manuscript";
import { DEFAULT_BOOK_LAYOUT } from "../../packages/client/src/modules/manuscript/bookLayout";
import { bookParagraphs, brokenLines } from "./support/book-text";
import { seedManuscriptWorld } from "./support/seed";
import { openToolbarOverflow } from "./support/toolbar-overflow";
import { expect, test } from "./support/world-fixture";

const paragraph =
  "Der Morgen lag still über dem Hafen. Zwischen den Häusern zog Nebel auf, und am Kai wartete Anna auf das erste Schiff. Sie hörte Schritte hinter sich und wandte sich langsam um. ";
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
      body:
        "Startpunkt am Hafen.\n\n" +
        Array.from({ length: 65 }, (_, i) => `${paragraph.repeat(3)} Absatz ${i + 1}.`).join(
          "\n\n",
        ),
    },
    {
      id: "c2",
      title: "Das Versprechen",
      note: "",
      body: `${paragraph.repeat(8)}\n\n⁂\n\n${paragraph.repeat(8)}`,
    },
    { id: "c3", title: "Aufbruch", note: "", body: paragraph.repeat(4) },
  ],
};

function seed(page: Page, book = manuscript) {
  return seedManuscriptWorld(page, "Buchsatzprüfung", book);
}

const documentStartKey = process.platform === "darwin" ? "Meta+ArrowUp" : "Control+Home";

async function placeCaretAtDocumentOffset(page: Page, editor: Locator, offset: number) {
  await editor.click();
  await page.keyboard.press(documentStartKey);
  await expect(editor.locator(".cm-line").first()).toHaveText("Startpunkt am Hafen.");
  for (let index = 0; index < offset; index += 1) await page.keyboard.press("ArrowRight");
  await expectCaretAtDocumentOffset(editor, offset);
}

/**
 * Waits until the browser's own selection is a caret at this offset of the editor's text.
 *
 * A key typed right after the editor is focused again lands wherever the selection is at
 * that moment, and CodeMirror writes a restored one into the DOM only after it has measured
 * (macOS, T-340: "@" went in after "Sta" instead of "Star"). Typing is therefore tied to
 * this state, not to the editor merely being focused.
 */
async function expectCaretAtDocumentOffset(editor: Locator, offset: number) {
  await expect
    .poll(() =>
      editor.evaluate((root) => {
        const selection = document.getSelection();
        if (
          !selection?.isCollapsed ||
          !selection.anchorNode ||
          !root.contains(selection.anchorNode)
        ) {
          return null;
        }
        const range = document.createRange();
        range.selectNodeContents(root);
        range.setEnd(selection.anchorNode, selection.anchorOffset);
        return range.toString().length;
      }),
    )
    .toBe(offset);
}

test("Print preview preserves editor position and shares physical pages with the PDF", async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await seed(page);
  const editor = page.getByRole("textbox", { name: "Kapiteltext", exact: true });
  await placeCaretAtDocumentOffset(page, editor, 4);
  await page.locator(".editor-scroll").evaluate((element) => {
    element.scrollTop = 460;
  });
  await openToolbarOverflow(page, "Manuskript");
  const previewToggle = page.getByRole("menuitem", { name: "Druckansicht", exact: true });
  // CodeMirror can finish caret anchoring between the direct scroll and the click.
  // Capture the position actually left at activation, before React opens the preview.
  await previewToggle.evaluate((button) => {
    button.addEventListener(
      "click",
      () => {
        const scroller = document.querySelector<HTMLElement>(".editor-scroll");
        if (!scroller) throw new Error("Expected a mounted editor scroller");
        document.body.setAttribute("data-test-scroll-at-open", String(scroller.scrollTop));
      },
      { capture: true, once: true },
    );
  });
  await previewToggle.click();
  const scrollTop = Number(await page.locator("body").getAttribute("data-test-scroll-at-open"));
  expect(scrollTop).toBeGreaterThan(0);
  const root = page.locator(".print-document");
  await expect(root).toHaveAttribute("data-book-ready", "true", { timeout: 60_000 });
  const sheets = root.locator(".pagedjs_page");
  const count = await sheets.count();
  expect(count).toBeGreaterThan(10);
  const chapterStarts = await root
    .locator('[data-chapter-start="true"]')
    .evaluateAll((elements) =>
      elements.map((element) => Number((element as HTMLElement).dataset.pageNumber)),
    );
  expect(chapterStarts).toHaveLength(3);
  expect(chapterStarts.every((number) => number % 2 === 1)).toBe(true);
  const originalText = await sheets.allTextContents();
  await page.getByRole("spinbutton", { name: "Zoom", exact: true }).fill("137");
  await page.getByRole("spinbutton", { name: "Zoom", exact: true }).press("Tab");
  await expect(sheets).toHaveCount(count);
  expect(await sheets.allTextContents()).toEqual(originalText);
  await page.getByRole("button", { name: "Ganze Seite", exact: true }).click();
  await page.screenshot({ path: testInfo.outputPath("print-preview.png") });
  const previewText = await sheets.allTextContents();
  // A dedicated export view uses the same DOM renderer, without preview zoom or editor chrome.
  const renderPage = await page.context().newPage();
  await renderPage.goto(`${page.url()}&bookRender=1`);
  await expect(renderPage.locator(".print-document")).toHaveAttribute("data-book-ready", "true", {
    timeout: 60_000,
  });
  expect(await renderPage.locator(".pagedjs_page").allTextContents()).toEqual(previewText);
  const pdf = await renderPage.pdf({ preferCSSPageSize: true, printBackground: true });
  await testInfo.attach("book.pdf", { body: pdf, contentType: "application/pdf" });
  await renderPage.emulateMedia({ media: "print" });
  await testInfo.attach("print-geometry.json", {
    body: JSON.stringify(
      await renderPage
        .locator(
          "body, #root, .app-frame, .workspace, .text-workspace, .print-document, .pagedjs_pages, .pagedjs_page",
        )
        .evaluateAll((elements) =>
          elements.map((element) => ({
            selector: element.className || element.tagName,
            top: element.getBoundingClientRect().top,
            height: element.getBoundingClientRect().height,
            margin: getComputedStyle(element).margin,
            padding: getComputedStyle(element).padding,
            gap: getComputedStyle(element).gap,
          })),
        ),
    ),
    contentType: "application/json",
  });
  const pdfSource = pdf.toString("latin1");
  expect((pdfSource.match(/\/Type \/Page\b/g) || []).length).toBe(count);
  expect(pdfSource).toMatch(/\/MediaBox \[0 0 432(?:\.\d+)? 648(?:\.\d+)?\]/);
  await renderPage.close();
  await openToolbarOverflow(page, "Manuskript", "Druckansicht");
  await expect(editor).toBeVisible();
  await expect
    .poll(() => page.locator(".editor-scroll").evaluate((element) => element.scrollTop))
    .toBeCloseTo(scrollTop, 0);
  await expect(editor).toBeFocused();
  await expectCaretAtDocumentOffset(editor, 4);
  await page.keyboard.type("@");
  await expect.poll(() => editor.textContent()).toContain("Star@tpunkt");
  expect(errors).toEqual([]);
});

test("Leaving Text from print preview preserves the editor session", async ({ page }, testInfo) => {
  test.skip(
    testInfo.project.name !== "wide",
    "Editor session persistence is independent of viewport width.",
  );
  test.setTimeout(120_000);
  await seed(page);
  const editor = page.getByRole("textbox", { name: "Kapiteltext", exact: true });
  const scroller = page.locator(".editor-scroll");
  await placeCaretAtDocumentOffset(page, editor, 4);
  const scrollTop = await scroller.evaluate((element) => {
    element.scrollTop = 460;
    element.dispatchEvent(new Event("scroll"));
    return element.scrollTop;
  });
  expect(scrollTop).toBeGreaterThan(0);

  await openToolbarOverflow(page, "Manuskript", "Druckansicht");
  await expect(page.locator(".print-document")).toHaveAttribute("data-book-ready", "true", {
    timeout: 60_000,
  });
  const binder = page.getByRole("complementary", { name: "Kapitel" });
  await binder.getByText("Das Versprechen", { exact: true }).click();

  await page.getByRole("button", { name: "Figuren", exact: true }).click();
  await expect(page.getByLabel("Figuren und Beziehungen")).toBeVisible();
  await page.getByRole("button", { name: "Text", exact: true }).click();
  await page.getByRole("toolbar", { name: "Manuskript" }).waitFor();

  await expect(page.getByLabel("Kapiteltitel")).toHaveValue("Ankunft");
  await expect(editor).toBeFocused();
  await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBe(scrollTop);
  await expectCaretAtDocumentOffset(editor, 4);
  await page.keyboard.type("@");
  await expect.poll(() => editor.textContent()).toContain("Star@tpunkt");
});

test("Book settings survive reload and the PDF endpoint uses A5 pages", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "wide",
    "The export contract is independent of viewport width.",
  );
  test.setTimeout(120_000);
  const world = await seed(page, { ...manuscript, chapters: manuscript.chapters.slice(1) });
  await openToolbarOverflow(page, "Manuskript", "Druckansicht");
  await expect(page.locator(".print-document")).toHaveAttribute("data-book-ready", "true", {
    timeout: 60_000,
  });
  await page.getByLabel("Seitenformat", { exact: true }).selectOption("a5");
  await expect(page.locator(".print-document")).toHaveAttribute("data-book-width-mm", "148");
  await expect(page.locator(".print-document")).toHaveAttribute("data-book-ready", "true", {
    timeout: 60_000,
  });
  await expect
    .poll(
      async () =>
        (await (await page.request.get(`/api/manuscript?world=${world.id}`)).json()).payload
          .bookLayout.pageFormat,
    )
    .toBe("a5");
  await page.reload();
  await openToolbarOverflow(page, "Manuskript", "Druckansicht");
  await expect(page.getByLabel("Seitenformat", { exact: true })).toHaveValue("a5");
  await expect(page.locator(".print-document")).toHaveAttribute("data-book-ready", "true", {
    timeout: 60_000,
  });
  const count = await page.locator(".print-document .pagedjs_page").count();
  const response = await page.request.post("/api/book.pdf", {
    data: { worldId: world.id },
    timeout: 90_000,
  });
  expect(response.ok(), response.ok() ? "" : await response.text()).toBe(true);
  const pdf = await response.body();
  expect((pdf.toString("latin1").match(/\/Type \/Page\b/g) || []).length).toBe(count);
  const mediaBox = pdf.toString("latin1").match(/\/MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/);
  expect(mediaBox).not.toBeNull();
  // Chromium quantizes CSS millimetres to printer units, within one PDF point.
  expect(Math.abs(Number(mediaBox?.[1]) - (148 * 72) / 25.4)).toBeLessThan(1);
  expect(Math.abs(Number(mediaBox?.[2]) - (210 * 72) / 25.4)).toBeLessThan(1);
  await testInfo.attach("a5-book.pdf", { body: pdf, contentType: "application/pdf" });
});

// The export's own session is answered on named routes alone (T-555). A test of its own, without
// a PDF: the gate container cannot make one.
test("Everything the print page asks for is a route the export's session may read", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "wide", "The routes are independent of viewport width.");
  test.setTimeout(120_000);
  const world = await seed(page, { ...manuscript, chapters: manuscript.chapters.slice(1) });
  // The page seeded with is left first: none of its late requests count as the print page's.
  await page.goto("about:blank");
  const routes = readFileSync("src/quiltor/delivery/http/routes/__init__.py", "utf8");
  const named = /RENDER_READS = frozenset\(\s*\{([^}]*)\}/.exec(routes)?.[1] ?? "";
  const allowed = new Set([...named.matchAll(/"([^"]+)"/g)].map((match) => `GET ${match[1]}`));
  allowed.add("POST /api/worlds/open");
  const asked = new Set<string>();
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith("/api/")) asked.add(`${request.method()} ${pathname}`);
  });
  await page.goto(`/?world=${world.id}&bookRender=1`);
  await expect(page.locator(".print-document")).toHaveAttribute("data-book-ready", "true", {
    timeout: 60_000,
  });
  await page.waitForTimeout(2000); // longer than the grammar check's pause
  expect(asked).toContain("GET /api/manuscript");
  expect([...asked].filter((request) => !allowed.has(request))).toEqual([]);
});

test("Every bundled book font loads and preserves the manuscript text", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "wide", "Font loading is independent of viewport width.");
  test.setTimeout(90_000);
  await seed(page, { ...manuscript, chapters: [manuscript.chapters[2]] });
  await openToolbarOverflow(page, "Manuskript", "Druckansicht");
  const root = page.locator(".print-document");
  const normalize = (text: string) => text.replace(/\s+/g, " ").trim();
  for (const [value, family] of [
    ["eb-garamond", "EB Garamond Variable"],
    ["literata", "Literata Variable"],
    ["source-serif-4", "Source Serif 4 Variable"],
    ["crimson-pro", "Crimson Pro Variable"],
    ["libre-baskerville", "Libre Baskerville"],
  ]) {
    await page.getByLabel("Schrift", { exact: true }).selectOption(value);
    await expect(root).toHaveAttribute("data-book-ready", "true", { timeout: 30_000 });
    await expect
      .poll(() =>
        root
          .locator(".book-paragraph")
          .first()
          .evaluate((p) => getComputedStyle(p).fontFamily),
      )
      .toContain(family);
    await expect(root).toHaveAttribute("data-book-ready", "true", { timeout: 30_000 });
    expect(
      await page.evaluate((name) => document.fonts.check(`12pt "${name}"`, "ÄÖÜäöüß"), family),
    ).toBe(true);
    const printed = (await bookParagraphs(root)).map(({ text }) => text).join(" ");
    expect(normalize(printed)).toBe(normalize(manuscript.chapters[2].body));
  }
});

/** Long words in bold, italic and plain text, in a narrow column of justified lines. */
const longWords: Manuscript = {
  ...manuscript,
  bookLayout: { ...manuscript.bookLayout, dropCap: false } as Manuscript["bookLayout"],
  chapters: [
    {
      id: "c1",
      title: "Lange Wörter",
      note: "",
      body: Array.from(
        { length: 24 },
        (_, at) =>
          `${"Das Gezeitenarchiv der Hafenbehörde verzeichnet Nachbarschaftsübungen, Treppenhausöffnungen und die Übergangslösung am Straßenübergang. ".repeat(4)}Absatz ${at + 1}.`,
      ).join("\n\n"),
      marks: [{ from: 6, to: 14, kind: "bold" }],
    },
  ],
};

test("Preview and printed book break the same words, and no soft hyphen is copied", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "wide", "The book does not depend on the viewport.");
  test.setTimeout(90_000);
  await seed(page, longWords);
  await openToolbarOverflow(page, "Manuskript", "Druckansicht");
  const root = page.locator(".print-document");
  await expect(root).toHaveAttribute("data-book-ready", "true", { timeout: 60_000 });
  const preview = await bookParagraphs(root);
  expect(brokenLines(preview).length).toBeGreaterThan(20);

  const copied = await root.evaluate((book) => {
    const selection = document.getSelection();
    selection?.selectAllChildren(book);
    const clipboardData = new DataTransfer();
    const event = new ClipboardEvent("copy", { clipboardData, bubbles: true, cancelable: true });
    book.querySelector(".book-paragraph")?.dispatchEvent(event);
    return {
      selected: selection?.toString() ?? "",
      plain: clipboardData.getData("text/plain"),
      html: clipboardData.getData("text/html"),
    };
  });
  expect(copied.selected).toContain("\u00ad");
  expect(copied.plain).toBe(copied.selected.replaceAll("\u00ad", ""));
  expect(copied.html).not.toContain("\u00ad");
  expect(copied.html).toMatch(/<strong[^>]*>/);
  expect(copied.html).toContain("Nachbarschaftsübungen");

  const printed = await page.context().newPage();
  await printed.goto(`${page.url()}&bookRender=1`);
  const book = printed.locator(".print-document");
  await expect(book).toHaveAttribute("data-book-ready", "true", { timeout: 60_000 });
  expect((await bookParagraphs(book)).map(({ lines }) => lines)).toEqual(
    preview.map(({ lines }) => lines),
  );
});

test("A soft hyphen stays only where a line breaks, and taking the others away moves no line", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "wide", "The book does not depend on the viewport.");
  test.setTimeout(90_000);
  const world = await seedManuscriptWorld(page, "Weiche Trennzeichen", longWords, { open: false });
  // What each text of the book was before its soft hyphens were taken away.
  await page.addInitScript(() => {
    const before = new Map<Node, string>();
    Object.assign(window, { __before: before });
    new MutationObserver((records) => {
      for (const { target, oldValue } of records) before.set(target, oldValue ?? "");
    }).observe(document, { subtree: true, characterData: true, characterDataOldValue: true });
  });
  await page.goto(`/?world=${world.id}&bookRender=1`, { waitUntil: "domcontentloaded" });
  const root = page.locator(".print-document");
  await expect(root).toHaveAttribute("data-book-ready", "true", { timeout: 60_000 });
  const after = await bookParagraphs(root);
  for (const { lines } of after) for (const line of lines) expect(line).not.toMatch(/\u00ad(?!$)/);

  const restored = await page.evaluate(() => {
    const { __before } = window as unknown as { __before: Map<Text, string> };
    let count = 0;
    for (const [node, old] of __before) {
      if (!node.isConnected || !old.includes("\u00ad")) continue;
      if (old.replaceAll("\u00ad", "") !== node.data.replaceAll("\u00ad", "")) continue;
      node.data = old;
      count += 1;
    }
    return count;
  });
  expect(restored).toBeGreaterThan(20);
  const withAll = await bookParagraphs(root);
  const letters = ({ lines }: { lines: string[] }) => lines.map((l) => l.replaceAll("\u00ad", ""));
  expect(withAll.map(letters)).toEqual(after.map(letters));
});
