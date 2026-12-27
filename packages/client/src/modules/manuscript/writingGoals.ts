import type { UiLocale } from "../../i18n";
import { chaptersInBook } from "./binder/manuscriptTree";
import type { Manuscript, WritingGoal } from "./model";
import { chapterWords } from "./wordCount";

/** The largest goals the contract accepts; see `domain/story_world/validation.py`. */
export const MAX_CHAPTER_WORDS = 1_000_000;
export const MAX_BOOK_WORDS = 10_000_000;
export const MAX_DAILY_WORDS = 100_000;

/**
 * A whole number as the author writes it, with or without separators between the thousands:
 * those of the interface language, or blanks. Anything else is null, so 1.5 is no 15.
 */
export function wholeNumber(entry: string, locale: UiLocale): number | null {
  const digits = entry.trim();
  const grouped =
    locale === "de"
      ? /^\d{1,3}(?:([.\s])\d{3})(?:\1\d{3})*$/
      : /^\d{1,3}(?:([,\s])\d{3})(?:\1\d{3})*$/;
  if (!/^\d+$/.test(digits) && !grouped.test(digits)) return null;
  return Number(digits.replace(/\D/g, ""));
}

/** The words of the book: chapters set aside do not count. */
export const bookWordCount = (manuscript: Manuscript) =>
  chaptersInBook(manuscript).reduce((sum, chapter) => sum + chapterWords(chapter), 0);

/** The manuscript with these goals changed; a goal set to `undefined` goes. */
export function withWritingGoal(manuscript: Manuscript, patch: Partial<WritingGoal>): Manuscript {
  const { writingGoal, ...rest } = manuscript;
  const goal = Object.fromEntries(
    Object.entries({ ...writingGoal, ...patch }).filter(([, value]) => value !== undefined),
  );
  return Object.keys(goal).length ? { ...rest, writingGoal: goal } : rest;
}
