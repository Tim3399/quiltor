import { MAX_WRITING_DAYS } from "../../platform";
import type { Manuscript } from "./model";

/** All the garden is made of. */
export type WritingRecord = Pick<Manuscript, "writingDays" | "writingGarden">;

/** Words a day needs to count until the author sets a minimum. */
export const DEFAULT_GARDEN_MINIMUM = 100;

/** The words a day needs to count (T-489): the minimum that held on that very day. */
export function minimumOn(manuscript: WritingRecord, day: string): number {
  const holds = manuscript.writingGarden?.minimums?.filter(({ from }) => from <= day).at(-1);
  return holds?.words ?? DEFAULT_GARDEN_MINIMUM;
}

/**
 * The days the garden has grown on: at the minimum of their own day, or kept.
 *
 * The server counts the same way when a version comes back (`counted_days`);
 * contracts/fixtures/writing-garden.v1.json holds both.
 */
export function countedDays(manuscript: WritingRecord): Set<string> {
  const { writingDays = {}, writingGarden } = manuscript;
  const minimums = writingGarden?.minimums ?? [];
  const counted = new Set(writingGarden?.keptDays);
  let minimum = DEFAULT_GARDEN_MINIMUM;
  let ahead = 0;
  for (const day of Object.keys(writingDays).sort()) {
    for (; ahead < minimums.length && minimums[ahead].from <= day; ahead += 1)
      minimum = minimums[ahead].words;
    if (writingDays[day] >= minimum) counted.add(day);
  }
  return counted;
}

/** The manuscript with days that have counted and would not count any more. */
export function withKeptDays(manuscript: Manuscript, days: string[]): Manuscript {
  const kept = new Set(manuscript.writingGarden?.keptDays);
  const known = kept.size;
  for (const day of days) kept.add(day);
  if (kept.size === known) return manuscript;
  const keptDays = [...kept].sort().slice(-MAX_WRITING_DAYS);
  return { ...manuscript, writingGarden: { ...manuscript.writingGarden, keptDays } };
}
