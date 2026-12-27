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
  | { state: "reached" }
  | { state: "past"; missing: number }
  | { state: "open"; days: number; perDay: number };

/**
 * What the due date asks of today (T-204), or null without one. The share of a day is that of
 * its first moment, so it stands still while the author writes, and today's count grows towards
 * it. Today counts as a day; on the due day the share is the whole rest.
 */
export function duePlan(manuscript: Manuscript, today: string): DuePlan | null {
  const { dueDate, wordTarget } = manuscript.writingGoal ?? {};
  if (!dueDate) return null;
  if (!wordTarget) return { state: "noGoal" };
  const missing = wordTarget - bookWordCount(manuscript);
  if (missing <= 0) return { state: "reached" };
  const days = daysThrough(today, dueDate);
  if (days < 1) return { state: "past", missing };
  const missingThisMorning = missing + (manuscript.writingDays?.[today] ?? 0);
  return { state: "open", days, perDay: Math.max(1, Math.ceil(missingThisMorning / days)) };
}
