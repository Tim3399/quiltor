import type { Manuscript } from "./model";
import { bookWordCount } from "./writingGoals";

const DAY_MS = 86_400_000;

/**
 * From one calendar day (YYYY-MM-DD) to another, both counted; 0 or less when `last` is over.
 * Counted on the calendar: a local day has 23 or 25 hours when the clocks change.
 */
export function daysThrough(first: string, last: string): number {
  return (Date.parse(`${last}T00:00:00Z`) - Date.parse(`${first}T00:00:00Z`)) / DAY_MS + 1;
}

export type DuePlan =
  | { state: "noGoal" }
  | { state: "reached"; share?: number }
  | { state: "past"; missing: number }
  | { state: "open"; days: number; perDay: number; share: number };

/**
 * What the due date asks for (T-204), or null without one. Today counts as a day; on the due
 * day all that is missing is asked for.
 *
 * `perDay` is what is missing now, divided among the days: it stands alone in a sentence.
 * `share` is the same from the first moment of today, so it stands still while the author
 * writes, and today's count grows towards it, also past the goal of the book.
 */
export function duePlan(manuscript: Manuscript, today: string): DuePlan | null {
  const { dueDate, wordTarget } = manuscript.writingGoal ?? {};
  if (!dueDate) return null;
  if (!wordTarget) return { state: "noGoal" };
  const missing = wordTarget - bookWordCount(manuscript);
  const days = daysThrough(today, dueDate);
  const missingThisMorning = missing + (manuscript.writingDays?.[today] ?? 0);
  // Nothing was missing this morning: then the text was cut today, or came from elsewhere.
  const share = missingThisMorning > 0 ? Math.ceil(missingThisMorning / days) : undefined;
  if (missing <= 0) return days < 1 ? { state: "reached" } : { state: "reached", share };
  if (days < 1) return { state: "past", missing };
  const perDay = Math.ceil(missing / days);
  return { state: "open", days, perDay, share: share ?? perDay };
}
