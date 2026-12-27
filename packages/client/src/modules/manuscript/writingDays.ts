import { isChapterInBook } from "./binder/manuscriptTree";
import type { Chapter, Manuscript } from "./model";
import { chapterWords } from "./wordCount";

/** Eleven years. The server refuses more; see `domain/story_world/validation.py`. */
const MAX_WRITING_DAYS = 4_000;
const MAX_DAY_WORDS = 10_000_000;

/**
 * The words the author has just added to a chapter, or removed, on the day they did it (T-204).
 * Only for what comes from the editor: import, trash, rename, replace and versions change the
 * text without anybody writing. A chapter set aside does not count.
 */
export function withWordsWritten(
  manuscript: Manuscript,
  before: Chapter,
  after: Chapter,
  day: string,
): Manuscript {
  if (before.body === after.body || !isChapterInBook(after)) return manuscript;
  const written = chapterWords(after) - chapterWords(before);
  if (!written) return manuscript;
  const days = manuscript.writingDays ?? {};
  const sum = (days[day] ?? 0) + written;
  const next = { ...days, [day]: Math.max(-MAX_DAY_WORDS, Math.min(MAX_DAY_WORDS, sum)) };
  const known = Object.keys(next);
  if (known.length > MAX_WRITING_DAYS)
    for (const oldest of known.sort().slice(0, known.length - MAX_WRITING_DAYS))
      delete next[oldest];
  return { ...manuscript, writingDays: next };
}

/** What to show for a day: more removed than added is no negative achievement. */
export const wordsWrittenOn = (manuscript: Manuscript, day: string) =>
  Math.max(0, manuscript.writingDays?.[day] ?? 0);
