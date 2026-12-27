import { TextField } from "../../design";
import { useI18n } from "../../i18n";
import { MAX_DAILY_WORDS } from "../../platform";
import { useSettledEntry } from "./useSettledEntry";
import { wholeNumber } from "./writingGoals";

/** From how many words a day the writing garden grows (T-489). It is never empty. */
export function GardenMinimumField({
  value,
  focused,
  onChange,
}: {
  value: number;
  /** The dialog opens with the focus here. */
  focused: boolean;
  onChange: (words: number) => void;
}) {
  const { t, locale } = useI18n();
  const entry = useSettledEntry({
    saved: String(value),
    read: (draft) => {
      const words = wholeNumber(draft, locale);
      return words !== null && words >= 1 && words <= MAX_DAILY_WORDS ? String(words) : null;
    },
    onSettle: (words) => onChange(Number(words)),
  });

  return (
    <div>
      <TextField
        label={t("gardenMinimum")}
        inputMode="numeric"
        autoComplete="off"
        data-autofocus={focused || undefined}
        value={entry.draft}
        error={
          entry.refused
            ? t("gardenMinimumRange", { max: MAX_DAILY_WORDS.toLocaleString(locale) })
            : undefined
        }
        onChange={(event) => entry.onDraft(event.target.value)}
        onBlur={entry.onBlur}
        onKeyDown={entry.onKeyDown}
      />
      <p>{t("gardenMinimumHelp")}</p>
    </div>
  );
}
