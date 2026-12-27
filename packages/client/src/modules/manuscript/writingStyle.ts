import type { Manuscript, WritingIssue } from "./model";

/** The categories of the style run, in the order of the list. The server sorts LanguageTool's
 * rules into them (`grammar/style.py`). */
export const STYLE_CATEGORIES = [
  "longSentence",
  "fillerWord",
  "passive",
  "repeatedWord",
  "phrase",
  "other",
] as const;

/** The rule groups of the grammar check (`grammar/groups.py`). */
export const GRAMMAR_GROUPS = ["grammar", "spelling", "punctuation", "style"] as const;

export type StyleCategory = (typeof STYLE_CATEGORIES)[number];

/** Only where LanguageTool takes a number, with its range and its preset. */
export const STYLE_THRESHOLDS: Partial<
  Record<StyleCategory, { min: number; max: number; preset: number }>
> = {
  longSentence: { min: 5, max: 100, preset: 40 },
  fillerWord: { min: 0, max: 100, preset: 8 },
  passive: { min: 0, max: 100, preset: 8 },
  repeatedWord: { min: 0, max: 5, preset: 1 },
  phrase: { min: 0, max: 100, preset: 8 },
};

/** A category of a later server is shown among the other findings. */
export function styleCategory(issue: WritingIssue): StyleCategory {
  return STYLE_CATEGORIES.find((category) => category === issue.category) ?? "other";
}

/** The list with `name` switched on or off; names this version does not know stay. */
export function withGroup(off: string[] | undefined, name: string, on: boolean): string[] {
  const rest = (off ?? []).filter((entry) => entry !== name);
  return on ? rest : [...rest, name];
}

export function styleSettings(manuscript: Manuscript) {
  return {
    groupsOff: manuscript.styleGroupsOff ?? [],
    thresholds: manuscript.styleThresholds ?? {},
  };
}

/** The findings of `before` at their places in `after`; one the edit reached into is dropped. */
export function carryFindings(
  issues: WritingIssue[],
  before: string,
  after: string,
): WritingIssue[] {
  const shorter = Math.min(before.length, after.length);
  let head = 0;
  while (head < shorter && before.charCodeAt(head) === after.charCodeAt(head)) head++;
  let tail = 0;
  while (
    tail < shorter - head &&
    before.charCodeAt(before.length - 1 - tail) === after.charCodeAt(after.length - 1 - tail)
  )
    tail++;
  const shift = after.length - before.length;
  return issues.flatMap((issue) => {
    if (issue.to <= head) return [issue];
    if (issue.from < before.length - tail) return [];
    return [{ ...issue, from: issue.from + shift, to: issue.to + shift }];
  });
}
