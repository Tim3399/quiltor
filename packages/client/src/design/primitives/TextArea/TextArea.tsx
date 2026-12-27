import { forwardRef, type ReactNode, type TextareaHTMLAttributes } from "react";
import { Field, type LabelledControlProps, splitFieldProps } from "../Field";
import "./TextArea.css";

export interface TextAreaProps
  extends Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "children">,
    LabelledControlProps {
  actions?: ReactNode;
}

export const TextArea = forwardRef<HTMLTextAreaElement, TextAreaProps>(function TextArea(all, ref) {
  const { field, control } = splitFieldProps(all);
  return (
    <Field {...field}>
      <textarea {...control} ref={ref} />
    </Field>
  );
});
