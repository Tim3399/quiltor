import { MAX_DAY_WORDS, MAX_WRITING_DAYS } from "../../platform";
import { isChapterInBook } from "./binder/manuscriptTree";
import { minimumOn, type WritingRecord, withKeptDays } from "./gardenDays";
import type { Chapter, Manuscript } from "./model";
import { chapterWords } from "./wordCount";

/**
 * The words the author has just added to a chapter, or removed, on the day they did it (T-204).
 * Only for what comes from the editor: import, trash, rename, replace and versions change the
 * text without anybody writing. A chapter set aside does not count.
 *
 * An edit that leaves the number of words as it is notes the day at 0: it has been written on it.
 * A day the garden has grown on stays with it, also when its words go or its place (T-489).
 */
export function withWordsWritten(
  manuscript: Manuscript,
  before: Chapter,
  after: Chapter,
  day: string,
): Manuscript {
  if (before.body === after.body || !isChapterInBook(after)) return manuscript;
  const written = chapterWords(after) - chapterWords(before);
  const days = manuscript.writingDays ?? {};
  if (!written && days[day] !== undefined) return manuscript;
  const minimum = minimumOn(manuscript, day);
  const sum = (days[day] ?? 0) + written;
  const next = { ...days, [day]: Math.max(-MAX_DAY_WORDS, Math.min(MAX_DAY_WORDS, sum)) };
  const grown = days[day] >= minimum && next[day] < minimum ? [day] : [];
  const known = Object.keys(next);
  if (known.length > MAX_WRITING_DAYS)
    for (const oldest of known.sort().slice(0, known.length - MAX_WRITING_DAYS)) {
      if (next[oldest] >= minimumOn(manuscript, oldest)) grown.push(oldest);
      delete next[oldest];
    }
  return { ...withKeptDays(manuscript, grown), writingDays: next };
}

/** What to show for a day: more removed than added is no negative achievement. */
export const wordsWrittenOn = (manuscript: WritingRecord, day: string) =>
  Math.max(0, manuscript.writingDays?.[day] ?? 0);
