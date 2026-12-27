import { MAX_GARDEN_MINIMUMS } from "../../platform";
import { daysThrough } from "./dueDate";
import {
  countedDays,
  DEFAULT_GARDEN_MINIMUM,
  minimumOn,
  type WritingRecord,
  withKeptDays,
} from "./gardenDays";
import type { Manuscript } from "./model";
import { wordsWrittenOn } from "./writingDays";

/** The garden stays awake this many days, the last counted one included. */
const AWAKE_DAYS = 3;

/** What the writing garden shows (T-489). It grows with every counted day and never shrinks. */
export function gardenOf(manuscript: WritingRecord, today: string) {
  const counted = countedDays(manuscript);
  let newest = "";
  for (const day of counted) if (day > newest) newest = day;
  // Anything written today wakes it, also when more was removed than added. A counted day later
  // than today comes from a clock that was wrong or a flight west; it counts as today.
  const awake =
    manuscript.writingDays?.[today] !== undefined || daysThrough(newest, today) <= AWAKE_DAYS;
  const minimum = minimumOn(manuscript, today);
  const grewToday = counted.has(today);
  return {
    grown: counted.size,
    resting: counted.size > 0 && !awake,
    wordsToday: wordsWrittenOn(manuscript, today),
    minimum,
    // What was cut today has to be written again first.
    wordsLeft: grewToday ? 0 : minimum - (manuscript.writingDays?.[today] ?? 0),
    grewToday,
  };
}

/** The minimum as the author has set it last. */
export const gardenMinimum = (manuscript: Manuscript) =>
  manuscript.writingGarden?.minimums?.at(-1)?.words ?? DEFAULT_GARDEN_MINIMUM;

/**
 * A new minimum, from today on. What has grown stays: a day it reaches that has counted is kept.
 * After an entry later than today, from a clock that was wrong, it takes that entry's place.
 */
export function withGardenMinimum(
  manuscript: Manuscript,
  words: number,
  today: string,
): Manuscript {
  if (words === gardenMinimum(manuscript)) return manuscript;
  const minimums = [...(manuscript.writingGarden?.minimums ?? [])];
  const last = minimums.at(-1);
  const from = last && last.from > today ? last.from : today;
  const leaving = [...countedDays(manuscript)].filter(
    (day) => day >= from && (manuscript.writingDays?.[day] ?? 0) < words,
  );
  if (last?.from === from) minimums[minimums.length - 1] = { ...last, words };
  else minimums.push({ from, words });
  if (minimums.length > MAX_GARDEN_MINIMUMS) {
    // The smaller of the two oldest holds for the days of both, so none of them is lost.
    const [oldest, second] = minimums;
    minimums.splice(0, 2, { ...oldest, words: Math.min(oldest.words, second.words) });
  }
  const kept = withKeptDays(manuscript, leaving);
  return { ...kept, writingGarden: { ...kept.writingGarden, minimums } };
}
