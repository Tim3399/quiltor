import { useState } from "react";
import { TextField } from "../../design";
import { useI18n } from "../../i18n";
import type { DuePlan } from "./dueDate";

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
  const [field, setField] = useState({ draft: value, saved: value });
  // Undo: the field follows.
  if (field.saved !== value) setField({ draft: value, saved: value });
  const number = (words: number) => words.toLocaleString(locale);

  return (
    <div>
      <TextField
        label={t("dueDate")}
        type="date"
        max="9999-12-31"
        value={field.draft}
        onChange={({ target: input }) => {
          // A date that is half typed reads as empty; it must not take the due date away.
          const keeps = input.value === "" && input.validity.badInput;
          setField({ draft: input.value, saved: keeps ? value : input.value });
          if (!keeps) onChange(input.value || undefined);
        }}
      />
      <p role="status">
        {plan?.state === "noGoal" && t("dueWithoutGoal")}
        {plan?.state === "reached" && t("dueReached")}
        {plan?.state === "past" && t("duePast", { words: number(plan.missing) })}
        {plan?.state === "open" &&
          (plan.days === 1
            ? t("dueToday", { words: number(plan.perDay) })
            : t("dueOpen", { days: number(plan.days), words: number(plan.perDay) }))}
      </p>
    </div>
  );
}
