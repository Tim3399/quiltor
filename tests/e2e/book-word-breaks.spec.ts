import type { Manuscript } from "../../packages/client/src/modules/manuscript";
import { DEFAULT_BOOK_LAYOUT } from "../../packages/client/src/modules/manuscript/bookLayout";
import { seedManuscriptWorld } from "./support/seed";
import { expect, test } from "./support/world-fixture";

/**
 * A word that runs over a page break (T-336). Each chapter repeats one long word whose only soft
 * hyphen stands before another letter; words of other lengths between them shift the lines, so
 * that many pages end inside the word.
 */
const WORDS: Array<{ letter: string; start: string; end: string; bold?: "start" | "end" }> = [
  { letter: "k", start: "Nachbarschafts", end: "katastrophenschutz" },
  { letter: "ä", start: "Nachbarschafts", end: "ärztinnenverzeichnis" },
  { letter: "ö", start: "Nachbarschafts", end: "ölheizungswartung" },
  { letter: "ü", start: "Nachbarschafts", end: "übergangswohnungen" },
  { letter: "ß", start: "Kopfsteinpflasterstra", end: "ßenbahnhaltestelle" },
  // The soft hyphen on the edge of bold text: it is the last sign before it, and its own last.
  { letter: "bold v", start: "Nachbarschafts", end: "versammlungen", bold: "end" },
  { letter: "bold ü", start: "Nachbarschafts", end: "übergangswohnungen", bold: "end" },
  { letter: "v after bold", start: "Nachbarschafts", end: "versammlungen", bold: "start" },
  { letter: "ü after bold", start: "Nachbarschafts", end: "übergangswohnungen", bold: "start" },
];
const FILLERS = ["", "am", "und dann", "auch", "in der", "noch", "bei"];

const chapters = WORDS.map(({ start, end, bold }, index) => {
  let body = "";
  const marks: Array<{ from: number; to: number; kind: "bold" }> = [];
  for (let at = 0; at < 420; at += 1) {
    // The number makes every place unique: Paged.js looks a page's text up in the paragraph.
    // No steady round of fillers, or every page could end at the same place of the round.
    const filler = FILLERS[(at * at + Math.floor(at / 3)) % FILLERS.length];
    body += `${body ? " " : ""}${at} ${filler} `.trimStart();
    const from = body.length;
    body += `${start}\u00ad${end}`;
    const edge = from + start.length + 1;
    if (bold === "start") marks.push({ from, to: edge, kind: "bold" });
    if (bold === "end") marks.push({ from: edge, to: body.length, kind: "bold" });
  }
  return { id: `chapter-${index + 1}`, title: `Wort ${index + 1}`, note: "", body, marks };
});

const manuscript: Manuscript = {
  bookLayout: {
    ...DEFAULT_BOOK_LAYOUT,
    bookTitle: "Wortumbruch",
    showDate: false,
    // Low pages, so that every chapter has many page ends.
    pageFormat: "custom",
    pageWidthMm: 152.4,
    pageHeightMm: 120,
  },
  chapters,
};

const letters = (text: string) => text.replace(/[\s\u00ad]+/g, "");

test("A word broken over two pages has one hyphen, whole syllables and all its letters", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "wide", "The book does not depend on the viewport.");
  test.setTimeout(120_000);
  const world = await seedManuscriptWorld(page, "Wortumbruch", manuscript, { open: false });
  await page.goto(`/?world=${world.id}&bookRender=1`, { waitUntil: "domcontentloaded" });
  const root = page.locator(".print-document");
  await expect(root).toHaveAttribute("data-book-ready", "true", { timeout: 110_000 });

  const pages = await root.locator(".pagedjs_page").evaluateAll((sheets) =>
    sheets.flatMap((sheet) =>
      [...sheet.querySelectorAll<HTMLElement>(".book-paragraph")].map((paragraph) => {
        const text = paragraph.textContent ?? "";
        const last = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT);
        let node: Text | undefined;
        while (last.nextNode()) node = last.currentNode as Text;
        const box = (offset: number) => {
          const range = document.createRange();
          range.setStart(node as Text, offset);
          range.setEnd(node as Text, offset + 1);
          return range.getBoundingClientRect();
        };
        const length = node?.data.length ?? 0;
        const area = (
          sheet.querySelector(".pagedjs_page_content") as HTMLElement
        ).getBoundingClientRect();
        const hyphen = box(length - 1);
        return {
          chapter: sheet.querySelector<HTMLElement>(".book-chapter")?.dataset.chapterId ?? "",
          text,
          // The last sign is on the sheet, on the line of the letter before it.
          endIsShown:
            hyphen.right <= area.right + 1 &&
            hyphen.bottom <= area.bottom + 1 &&
            Math.abs(hyphen.top - box(length - 2).top) < 1,
        };
      }),
    ),
  );

  let chaptersWithBreak = 0;
  for (const [index, { letter, start, end }] of WORDS.entries()) {
    const { id, body } = chapters[index];
    const parts = pages.filter(({ chapter }) => chapter === id);
    expect(parts.length, `pages of the chapter for ${letter}`).toBeGreaterThan(3);

    let rest = letters(body);
    let broken = 0;
    for (const [at, { text, endIsShown }] of parts.entries()) {
      const next = parts[at + 1]?.text;
      const place = `${letter}, page ${at + 1}: "${text.slice(-30)}" / "${next?.slice(0, 30)}"`;
      expect(text, place).not.toMatch(/^\u00ad/);
      const printed = letters(text).replace(/[-\u2010\u2011]+$/, "");
      expect(rest.startsWith(printed), `no letter lost or doubled -- ${place}`).toBe(true);
      rest = rest.slice(printed.length);
      if (next === undefined || /\s$/.test(text) || /^\s/.test(next)) continue;
      if (printed.endsWith(end) && !/[-\u2010\u2011\u00ad]$/.test(text)) continue;
      broken += 1;
      expect(text, place).toMatch(new RegExp(`${start}[-\\u2010\\u2011]$`));
      expect(next, place).toMatch(new RegExp(`^${end}`));
      expect(endIsShown, `the hyphen is on the page -- ${place}`).toBe(true);
    }
    expect(rest, `the whole chapter for ${letter}`).toBe("");
    if (broken > 0) chaptersWithBreak += 1;
  }
  // Line widths differ by system: on one of them no page may happen to end inside some word.
  expect(chaptersWithBreak, "words that a page ends inside").toBeGreaterThanOrEqual(6);
});
