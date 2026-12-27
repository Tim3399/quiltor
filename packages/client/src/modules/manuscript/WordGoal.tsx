import { ProgressBar, TextField } from "../../design";
import { useI18n } from "../../i18n";
import { useSettledEntry } from "./useSettledEntry";
import { wholeNumber } from "./writingGoals";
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
  const entry = useSettledEntry({
    saved: target === undefined ? "" : String(target),
    read: (draft) => {
      if (!draft.trim()) return "";
      const goal = wholeNumber(draft, locale);
      return goal !== null && goal >= 1 && goal <= max ? String(goal) : null;
    },
    onSettle: (goal) => onChange(goal ? Number(goal) : undefined),
  });

  return (
    <div className="word-goal">
      <TextField
        label={label}
        inputMode="numeric"
        autoComplete="off"
        value={entry.draft}
        error={entry.refused ? t("wordGoalRange", { max: max.toLocaleString(locale) }) : undefined}
        onChange={(event) => entry.onDraft(event.target.value)}
        onBlur={entry.onBlur}
        onKeyDown={entry.onKeyDown}
      />
      {target !== undefined && (
        <ProgressBar
          label={progressLabel}
          value={words}
          max={target}
          showValue
          valueLabel={t(target === 1 ? "wordGoalProgressOfOne" : "wordGoalProgress", {
            words: words.toLocaleString(locale),
            target: target.toLocaleString(locale),
            percent: Math.floor((words / target) * 100).toLocaleString(locale),
          })}
        />
      )}
    </div>
  );
}
