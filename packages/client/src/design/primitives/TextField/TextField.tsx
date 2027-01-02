import { forwardRef, type InputHTMLAttributes } from "react";
import { Field, type LabelledControlProps, splitFieldProps } from "../Field";
import "./TextField.css";

export interface TextFieldProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, "children">,
    LabelledControlProps {}

export const TextField = forwardRef<HTMLInputElement, TextFieldProps>(function TextField(all, ref) {
  const { field, control } = splitFieldProps(all);
  const { className, ...props } = control;
  return (
    <Field {...field}>
      <input {...props} ref={ref} className={`ui-text-field ${className ?? ""}`.trim()} />
    </Field>
  );
});
