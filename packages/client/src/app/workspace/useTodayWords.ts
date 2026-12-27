import { useState } from "react";
import { type Manuscript, wordsWrittenOn } from "../../modules/manuscript";
import { useToday } from "../../shared/hooks/useToday";

/** Today's count for the status line (T-204): what was written, and what it is set against. */
export function useTodayWords(manuscript: Manuscript | null | undefined, worldId?: string) {
  const today = useToday();
  const target = manuscript?.writingGoal?.dailyWords;
  const written = manuscript?.writingDays?.[today] !== undefined;
  // Once shown it stays for the day, at 0 too: an undo must not make the line jump.
  const [shownFor, setShownFor] = useState("");
  const thisDay = `${worldId} ${today}`;
  if (written && shownFor !== thisDay) setShownFor(thisDay);

  return {
    today,
    target,
    words: manuscript ? wordsWrittenOn(manuscript, today) : 0,
    shown: target !== undefined || written || shownFor === thisDay,
  };
}
