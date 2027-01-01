import { useI18n } from "../../i18n";
import { FULL_DAYS } from "./gardenPicture";

/** The values of `gardenOf` (modules/manuscript); this module takes them as plain numbers. */
export type GardenState = {
  grown: number;
  resting: boolean;
  /** Words still to write today until something grows, from the day's real sum. */
  wordsLeft: number;
  minimum: number;
  grewToday: boolean;
};

export function useGardenText({ grown, resting, wordsLeft, minimum, grewToday }: GardenState) {
  const { t, locale } = useI18n();
  const number = (value: number) => value.toLocaleString(locale);
  /** The one sentence of state, the same for both gardens (D-848). */
  const next = resting
    ? t("gardenResting")
    : grewToday
      ? t("gardenTodayDone")
      : // More was cut than written today: no sum to make up for (D-860).
        wordsLeft > minimum
        ? t("gardenRevised")
        : t(wordsLeft === 1 ? "gardenWordsLeftOne" : "gardenWordsLeft", {
            words: number(wordsLeft),
          });
  return {
    grown:
      grown > FULL_DAYS
        ? t("gardenGrownMore")
        : t(grown === 1 ? "gardenGrownOne" : "gardenGrown", { days: number(grown) }),
    next,
    /** At the head of the large garden: before the first day, what makes it grow. */
    state:
      grown === 0 && !resting
        ? t(minimum === 1 ? "gardenEmptyOne" : "gardenEmpty", { minimum: number(minimum) })
        : next,
  };
}
