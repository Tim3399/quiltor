import { useState } from "react";
import { ProgressBar, TextField } from "../../design";
import { useI18n } from "../../i18n";
import "./WordGoal.css";

interface WordGoalProps {
  label: string;
  progressLabel: string;
  target?: number;
  max: number;
  /** How many words there are now. */
  words: number;
  /** `undefined` takes the goal away. */
  onChange: (target: number | undefined) => void;
}

/** A goal in words and how far the text has come: for a chapter and for the book (T-204). */
export function WordGoal({ label, progressLabel, target, max, words, onChange }: WordGoalProps) {
  const { t, locale } = useI18n();
  const saved = target === undefined ? "" : String(target);
  const [field, setField] = useState({ draft: saved, saved, valid: true });
  // Undo, or another place that sets the same goal: the field follows.
  if (field.saved !== saved) setField({ draft: saved, saved, valid: true });

  return (
    <div className="word-goal">
      <TextField
        label={label}
        type="number"
        inputMode="numeric"
        min={1}
        max={max}
        step={1}
        value={field.draft}
        error={field.valid ? undefined : t("wordGoalRange", { max: max.toLocaleString(locale) })}
        onChange={({ target: input }) => {
          const next = Number(input.value);
          // An entry that is no number reads as empty; it must not take the goal away.
          const empty = input.value === "" && !input.validity.badInput;
          const valid = empty || (Number.isInteger(next) && next >= 1 && next <= max);
          setField({
            draft: input.value,
            saved: valid ? (empty ? "" : String(next)) : saved,
            valid,
          });
          if (valid) onChange(empty ? undefined : next);
        }}
      />
      {target !== undefined && (
        <ProgressBar
          label={progressLabel}
          value={words}
          max={target}
          showValue
          valueLabel={t("wordGoalProgress", {
            words: words.toLocaleString(locale),
            target: target.toLocaleString(locale),
            percent: Math.floor((words / target) * 100).toLocaleString(locale),
          })}
        />
      )}
    </div>
  );
}
