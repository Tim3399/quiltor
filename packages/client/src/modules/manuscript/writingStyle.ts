import type { Manuscript, WritingIssue } from "./model";

/** The categories of the style run, in the order of the list. The server sorts LanguageTool's
 * rules into them (`grammar/style.py`). */
export const STYLE_CATEGORIES = [
  "longSentence",
  "fillerWord",
  "passive",
  "repeatedWord",
  "phrase",
  "repeatedBeginning",
  "overusedWord",
  "weakVerb",
  "modalVerb",
  "indefiniteMan",
  "conjunctionBeginning",
  "simpleText",
  "shortSentences",
] as const;

/** Off until the author switches them on: what they find is a matter of style and often meant, not a
 * fault. A stored list takes the place of this one. */
export const STYLE_OFF_AT_FIRST: string[] = [
  "fillerWord",
  "passive",
  "repeatedBeginning",
  "overusedWord",
  "weakVerb",
  "modalVerb",
  "indefiniteMan",
  "conjunctionBeginning",
  "simpleText",
];

/** The rule groups of the grammar check (`grammar/groups.py`). */
export const GRAMMAR_GROUPS = ["grammar", "spelling", "punctuation", "style"] as const;

/** The author's own words stand first; Quiltor looks for them itself. The last takes what a later
 * server names and this version does not, so it has no switch. */
export const SHOWN_CATEGORIES = ["ownWord", ...STYLE_CATEGORIES, "other"] as const;

export type StyleCategory = (typeof SHOWN_CATEGORIES)[number];

/** Only where LanguageTool takes a number, with its range. The preset is Quiltor's own and is always
 * sent: with LanguageTool's share of 8 for filler words, passive and phrases, prose shows none of
 * them; with 0 every place is shown. */
export const STYLE_THRESHOLDS: Partial<
  Record<StyleCategory, { min: number; max: number; preset: number }>
> = {
  longSentence: { min: 5, max: 100, preset: 40 },
  fillerWord: { min: 0, max: 100, preset: 0 },
  passive: { min: 0, max: 100, preset: 0 },
  repeatedWord: { min: 0, max: 5, preset: 1 },
  phrase: { min: 0, max: 100, preset: 0 },
};

/** A category of a later server is shown among the other findings. */
export function styleCategory(issue: WritingIssue): StyleCategory {
  return SHOWN_CATEGORIES.find((category) => category === issue.category) ?? "other";
}

/** The list with `name` switched on or off; names this version does not know stay. */
export function withGroup(off: string[] | undefined, name: string, on: boolean): string[] {
  const rest = (off ?? []).filter((entry) => entry !== name);
  return on ? rest : [...rest, name];
}

/** The categories that are off in this world. */
export function styleGroupsOff({ styleGroupsOff: stored }: Manuscript): string[] {
  return stored ?? STYLE_OFF_AT_FIRST;
}

/** What a run is asked with. */
export function styleSettings(manuscript: Manuscript) {
  const thresholds = Object.entries(STYLE_THRESHOLDS).map(([category, { preset }]) => [
    category,
    manuscript.styleThresholds?.[category] ?? preset,
  ]);
  return {
    // In an order of its own: a rule switched on and off again is no other setting.
    groupsOff: [...styleGroupsOff(manuscript)].sort(),
    thresholds: Object.fromEntries(thresholds) as Record<string, number>,
  };
}

/** The limits of a word list, those of the document contract. */
export const STYLE_WORDS = { most: 500, longest: 100 };

export type StyleWordField = "styleWords" | "styleIgnoredWords";

/** The form in which two words are the same: spelling counts, case does not. */
export function foldWord(word: string): string {
  return word.trim().replace(/\s+/g, " ").toLocaleLowerCase("de-DE");
}

/** Adds a word to one of the two lists and takes it out of the other: it is never both. */
export function withStyleWord(
  manuscript: Manuscript,
  field: StyleWordField,
  word: string,
): Pick<Manuscript, StyleWordField> {
  const other = field === "styleWords" ? "styleIgnoredWords" : "styleWords";
  const added = word.trim().replace(/\s+/g, " ");
  const list = manuscript[field] ?? [];
  if (!added || added.length > STYLE_WORDS.longest || list.length >= STYLE_WORDS.most) return {};
  const same = (entry: string) => foldWord(entry) === foldWord(added);
  const patch: Pick<Manuscript, StyleWordField> = {};
  if (!list.some(same)) patch[field] = [...list, added];
  if (manuscript[other]?.some(same))
    patch[other] = manuscript[other].filter((entry) => !same(entry));
  return patch;
}

const WORD_CHARACTER = "[\\p{L}\\p{M}\\p{N}]";
const ENDS_IN_WORD = new RegExp(`${WORD_CHARACTER}$`, "u");
const STARTS_IN_WORD = new RegExp(`^${WORD_CHARACTER}`, "u");

/** Whether `at` lies inside a word of the text. */
function insideWord(text: string, at: number): boolean {
  return (
    ENDS_IN_WORD.test(text.slice(Math.max(0, at - 2), at)) &&
    STARTS_IN_WORD.test(text.slice(at, at + 2))
  );
}

/** The places of `words` in the text, each as a whole word and in any case. */
export function findWords(
  text: string,
  words: string[] | undefined,
): { from: number; to: number }[] {
  const sought = (words ?? [])
    .map((word) => word.trim())
    .filter(Boolean)
    // The longest first, so that "eben noch" is found where "eben" is sought too.
    .sort((first, second) => second.length - first.length)
    .map((word) => word.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&").replace(/\s+/g, "\\s+"));
  if (!sought.length) return [];
  const pattern = new RegExp(
    `(^|(?!${WORD_CHARACTER})[^])(${sought.join("|")})(?!${WORD_CHARACTER})`,
    "giu",
  );
  return Array.from(text.matchAll(pattern), (match) => {
    const from = match.index + (match[1] ?? "").length;
    return { from, to: from + (match[2] ?? "").length };
  });
}

/**
 * The findings of `before` at their places in `after`. One the edit reached into is dropped, and
 * so is one whose first or last word the edit made longer: "eben so" is not "ebenso".
 */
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
    const unchanged = issue.to <= head;
    if (!unchanged && issue.from < before.length - tail) return [];
    const from = unchanged ? issue.from : issue.from + shift;
    const to = unchanged ? issue.to : issue.to + shift;
    const grown =
      (issue.to === head && !insideWord(before, issue.to) && insideWord(after, to)) ||
      (issue.from === before.length - tail &&
        !insideWord(before, issue.from) &&
        insideWord(after, from));
    return grown ? [] : [unchanged ? issue : { ...issue, from, to }];
  });
}
