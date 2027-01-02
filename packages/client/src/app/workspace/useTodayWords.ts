import { useMemo, useState } from "react";
import { duePlan, type Manuscript, wordsWrittenOn } from "../../modules/manuscript";
import { useToday } from "../../shared/hooks/useToday";

/** Today's count for the status line (T-204): what was written, and what it is set against. */
export function useTodayWords(manuscript: Manuscript | null | undefined, worldId?: string) {
  const today = useToday();
  const due = useMemo(() => (manuscript ? duePlan(manuscript, today) : null), [manuscript, today]);
  // The author's own goal of a day goes before the share the due date asks for.
  const target =
    manuscript?.writingGoal?.dailyWords ??
    (due?.state === "open" || due?.state === "reached" ? due.share : undefined);
  // A day at 0 has been written on, but no word came or went: nothing to say yet.
  const written = Boolean(manuscript?.writingDays?.[today]);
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
