import { type ReactNode, useEffect, useRef, useState } from "react";
import { TextField } from "../../design";

/** A number the author types; it is taken over once it is within the range. */
export function NumberSetting({
  label,
  actions,
  value,
  onChange,
  min,
  max,
  step = 0.1,
  disabled = false,
  hint,
}: {
  label: string;
  actions?: ReactNode;
  value: number;
  onChange: (value: number) => void;
  min: number;
  max: number;
  step?: number;
  disabled?: boolean;
  hint?: string;
}) {
  const [draft, setDraft] = useState(String(value));
  const previousValue = useRef(value);
  useEffect(() => {
    if (previousValue.current === value) return;
    previousValue.current = value;
    setDraft(String(value));
  }, [value]);
  const accepts = (number: number) =>
    Number.isFinite(number) &&
    number >= min &&
    number <= max &&
    (step !== 1 || Number.isInteger(number));
  return (
    <TextField
      label={label}
      actions={actions}
      type="number"
      inputMode="decimal"
      value={draft}
      min={min}
      max={max}
      step={step}
      disabled={disabled}
      hint={hint}
      error={draft !== "" && !accepts(Number(draft)) ? tNumberRange(min, max) : undefined}
      onChange={(event) => {
        const nextDraft = event.target.value;
        setDraft(nextDraft);
        if (nextDraft !== "" && accepts(Number(nextDraft))) onChange(Number(nextDraft));
      }}
    />
  );
}

function tNumberRange(min: number, max: number) {
  return `${min}–${max}`;
}
