import { useRef } from "react";
import { TextField } from "../../design";
import { type MessageKey, useI18n } from "../../i18n";
import type { DuePlan } from "./dueDate";
import { useSettledEntry } from "./useSettledEntry";

/** The day the book has to be done, and what that asks of today. */
export function DueDateField({
  value = "",
  plan,
  onChange,
}: {
  value?: string;
  plan: DuePlan | null;
  /** `undefined` takes the date away. */
  onChange: (dueDate: string | undefined) => void;
}) {
  const { t, locale } = useI18n();
  const input = useRef<HTMLInputElement>(null);
  const entry = useSettledEntry({
    saved: value,
    // A date that is half typed reads as empty; it must not take the due date away.
    read: (draft) => (draft === "" && input.current?.validity.badInput ? null : draft),
    onSettle: (dueDate) => onChange(dueDate || undefined),
  });
  // One word has a sentence of its own.
  const text = (one: MessageKey, more: MessageKey, words: number, days = 0) =>
    t(words === 1 ? one : more, {
      words: words.toLocaleString(locale),
      days: days.toLocaleString(locale),
    });

  return (
    <div>
      <TextField
        ref={input}
        label={t("dueDate")}
        type="date"
        max="9999-12-31"
        value={entry.draft}
        error={entry.refused ? t("dueDateIncomplete") : undefined}
        onChange={(event) => entry.onDraft(event.target.value)}
        onBlur={entry.onBlur}
        onKeyDown={entry.onKeyDown}
      />
      <p role="status">
        {plan?.state === "noGoal" && t("dueWithoutGoal")}
        {plan?.state === "reached" && t("dueReached")}
        {plan?.state === "past" && text("duePastOne", "duePast", plan.missing)}
        {plan?.state === "open" &&
          (plan.days === 1
            ? text("dueTodayOne", "dueToday", plan.perDay)
            : text("dueOpenOne", "dueOpen", plan.perDay, plan.days))}
      </p>
    </div>
  );
}
