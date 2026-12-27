import { useMemo } from "react";
import { gardenOf, type Manuscript } from "../../modules/manuscript";

/** The writing garden of the open book; it changes with its days, not with every letter. */
export function useGarden(manuscript: Manuscript | null | undefined, today: string) {
  const { writingDays, writingGarden } = manuscript ?? {};
  return useMemo(
    () => gardenOf({ writingDays, writingGarden }, today),
    [writingDays, writingGarden, today],
  );
}
