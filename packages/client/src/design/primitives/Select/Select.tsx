import { forwardRef, type SelectHTMLAttributes } from "react";
import { Field, type LabelledControlProps, splitFieldProps } from "../Field";
import "./Select.css";

export interface SelectProps
  extends SelectHTMLAttributes<HTMLSelectElement>,
    LabelledControlProps {}

export const Select = forwardRef<HTMLSelectElement, SelectProps>(function Select(all, ref) {
  const { field, control } = splitFieldProps(all);
  const { children, className, ...props } = control;
  return (
    <Field {...field}>
      <select {...props} ref={ref} className={`ui-select ${className ?? ""}`.trim()}>
        {children}
      </select>
    </Field>
  );
});
