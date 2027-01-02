import type { Locator } from "@playwright/test";

export interface BookParagraph {
  /** The text as written: without what the typesetting adds at its line and page breaks. */
  text: string;
  /** The text as it stands on its lines, over all its pages. */
  lines: string[];
}

/**
 * The paragraphs of a finished book, each one whole, although a page break may split it (T-336).
 *
 * Of the text only two things are taken away: soft hyphens, and the one hyphen at the end of a
 * page that breaks a word. A hyphen of the author's stays.
 */
export function bookParagraphs(root: Locator): Promise<BookParagraph[]> {
  return root.locator(".book-paragraph").evaluateAll((fragments) => {
    const paragraphs: Array<{ text: string; lines: string[] }> = [];
    for (const fragment of fragments as HTMLElement[]) {
      let written = "";
      const lines = [""];
      let top = Number.NaN;
      const walker = document.createTreeWalker(fragment, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const node = walker.currentNode as Text;
        written += node.data;
        for (let at = 0; at < node.length; at += 1) {
          const letter = document.createRange();
          letter.setStart(node, at);
          letter.setEnd(node, at + 1);
          // After a soft hyphen, Chromium lists the hyphen's box before the letter's own.
          const box = [...letter.getClientRects()].at(-1);
          const place = box?.width && node.data[at] !== "\u00ad" ? box : undefined;
          if (place && !(Math.abs(place.bottom - top) < place.height / 2)) {
            if (!Number.isNaN(top)) lines.push("");
            top = place.bottom;
          }
          lines[lines.length - 1] += node.data[at];
        }
      }
      written = written.replaceAll("\u00ad", "");
      if (fragment.classList.contains("pagedjs_hyphen"))
        written = written.replace(/[-\u2011]$/, "");
      const before = paragraphs.at(-1);
      if (before && fragment.dataset.splitFrom) {
        before.text += written;
        before.lines.push(...lines);
      } else paragraphs.push({ text: written, lines });
    }
    return paragraphs;
  });
}

/** The lines that end inside a word, at one of its break places. */
export const brokenLines = (paragraphs: BookParagraph[]) =>
  paragraphs.flatMap(({ lines }) =>
    lines.slice(0, -1).filter((line) => /\p{L}(\u00ad|[-\u2011])$/u.test(line)),
  );
