import type { ReactNode } from "react";
import { ListboxSelect } from "../../design";
import "./GraphEdgeAppearanceSelect.css";

export type GraphEdgeAppearanceSelectProps<T extends string> = {
  label: string;
  value: T;
  optionLabels: Record<T, string>;
  disabled?: boolean;
  onChange: (value: T) => void;
};

/** The shared shell of the colour and the line-style select: a label and a list with swatches. */
export function GraphEdgeAppearanceSelect<T extends string>({
  className,
  values,
  swatch,
  label,
  value,
  optionLabels,
  disabled = false,
  onChange,
}: GraphEdgeAppearanceSelectProps<T> & {
  /** The select's own class; its parts are named after it. */
  className: string;
  values: readonly T[];
  swatch: (value: T) => ReactNode;
}) {
  return (
    <div className={`graph-edge-appearance-select ${className}`}>
      <span className={`graph-edge-appearance-select__label ${className}__label`}>{label}</span>
      <ListboxSelect
        className={`graph-edge-appearance-select__control ${className}__control`}
        label={label}
        value={value}
        options={values.map((each) => ({
          value: each,
          label: optionLabels[each],
          leading: swatch(each),
        }))}
        size="compact"
        disabled={disabled}
        onChange={onChange}
      />
    </div>
  );
}
