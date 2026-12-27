import { useI18n } from "../../i18n";
import { FULL_DAYS } from "./gardenPicture";

/** The values of `gardenOf` (modules/manuscript); this module takes them as plain numbers. */
export type GardenState = {
  grown: number;
  resting: boolean;
  wordsToday: number;
  minimum: number;
  grewToday: boolean;
};

export function useGardenText({ grown, resting, wordsToday, minimum, grewToday }: GardenState) {
  const { t, locale } = useI18n();
  const number = (value: number) => value.toLocaleString(locale);
  const left = Math.max(0, minimum - wordsToday);
  return {
    grown:
      grown > FULL_DAYS
        ? t("gardenGrownMore")
        : t(grown === 1 ? "gardenGrownOne" : "gardenGrown", { days: number(grown) }),
    /** What the small garden says below the number (D-848). */
    next: resting
      ? t("gardenResting")
      : grewToday || left === 0
        ? t("gardenTodayDone")
        : t(left === 1 ? "gardenWordsLeftOne" : "gardenWordsLeft", { words: number(left) }),
    /** The one sentence of state at the head of the large garden. */
    state: resting
      ? t("gardenResting")
      : grown === 0
        ? t(minimum === 1 ? "gardenEmptyOne" : "gardenEmpty", { minimum: number(minimum) })
        : grewToday
          ? t("gardenTodayDone")
          : t(minimum === 1 ? "gardenTodayOfOne" : "gardenToday", {
              words: number(wordsToday),
              minimum: number(minimum),
            }),
  };
}
