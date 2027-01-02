import type { UiLocale } from "../../i18n";
import type { Chapter } from "./model";

export const wordCount = (value = "") => (value.trim() ? value.trim().split(/\s+/).length : 0);

const counted = new WeakMap<object, number>();

/**
 * The words of a chapter, counted once for each state of it. A key press makes one new chapter
 * object and keeps all others, so a long book is not counted again with every letter.
 */
export function chapterWords(chapter: Readonly<Pick<Chapter, "body">>): number {
  let words = counted.get(chapter);
  if (words === undefined) {
    words = wordCount(chapter.body);
    counted.set(chapter, words);
  }
  return words;
}

/** Standard pages of 250 words, with one decimal, the way the interface language writes it. */
export const standardPages = (words: number, locale: UiLocale) =>
  (words / 250).toLocaleString(locale, {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
    useGrouping: false,
  });
