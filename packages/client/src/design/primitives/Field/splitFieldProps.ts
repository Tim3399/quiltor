import type { ReactNode } from "react";
import type { FieldMessageProps } from "./Field";

/** What a control with its own label takes for the field around it. */
export interface LabelledControlProps extends FieldMessageProps {
  label: ReactNode;
  /** Beside the label, for example the button of a `FieldHelp`. */
  actions?: ReactNode;
  labelHidden?: boolean;
  fieldId?: string;
  fieldClassName?: string;
}

/** Parts the props of a labelled control: `field` for the Field around it, `control` for itself. */
export function splitFieldProps<P extends LabelledControlProps>({
  label,
  actions,
  labelHidden,
  fieldId,
  fieldClassName,
  description,
  descriptionId,
  hint,
  hintId,
  error,
  errorId,
  ...control
}: P) {
  return {
    field: {
      id: fieldId,
      className: fieldClassName,
      label,
      actions,
      labelHidden,
      description,
      descriptionId,
      hint,
      hintId,
      error,
      errorId,
    },
    control,
  };
}
