import { isWholeWord } from "./mentions";
import type { Chapter } from "./model";

export type ManuscriptSearchMatch = {
  chapterId: string;
  from: number;
  to: number;
};

function escapedExpression(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Finds an umlaut in either of its two spellings, one character or a letter and a mark, and no
 * letter whose mark is not asked for. The places stay those of the text as it is.
 */
function eitherSpelling(value: string) {
  const characters = Array.from(value.normalize("NFC"), (character) => {
    const apart = character.normalize("NFD");
    return apart === character
      ? escapedExpression(character)
      : `(?:${escapedExpression(character)}|${escapedExpression(apart)})`;
  });
  return `${characters.join("")}(?!\\p{M})`;
}

export interface TextSearchOptions {
  /** What was typed, blanks at the ends included; otherwise they are cut off. */
  exact?: boolean;
  matchCase?: boolean;
  /** Without effect for a text with a blank at an end: its last word already ends there. */
  wholeWord?: boolean;
}

export const hasOuterBlank = (query: string) => query !== query.trim();

/**
 * Literal ranges in document coordinates, case-insensitive unless asked otherwise. An umlaut is
 * found in either spelling, by every search alike.
 */
export function textSearchRanges(
  value: string,
  query: string,
  { exact = false, matchCase = false, wholeWord = false }: TextSearchOptions = {},
) {
  const needle = exact ? query : query.trim();
  if (!needle) return [];
  const words = wholeWord && !hasOuterBlank(needle);
  const expression = new RegExp(eitherSpelling(needle), matchCase ? "gu" : "giu");
  const ranges: Array<{ from: number; to: number }> = [];
  for (let match = expression.exec(value); match; match = expression.exec(value)) {
    const from = match.index;
    const to = from + match[0].length;
    if (!words || isWholeWord(value, from, to)) ranges.push({ from, to });
    // The next whole word may begin inside this hit: "a a" in "la a a".
    else expression.lastIndex = from + ((value.codePointAt(from) ?? 0) > 0xffff ? 2 : 1);
  }
  return ranges;
}

export function manuscriptSearchMatches(
  chapters: Chapter[],
  query: string,
  options?: TextSearchOptions,
) {
  // Asked with every key press, also while nothing is searched for: no chapter is read then.
  if (!query) return [];
  return chapters.flatMap<ManuscriptSearchMatch>((chapter) =>
    textSearchRanges(chapter.body, query, options).map((range) => ({
      chapterId: chapter.id,
      ...range,
    })),
  );
}
