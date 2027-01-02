import { forwardRef, type InputHTMLAttributes, type ReactNode, useId } from "react";
import { hasContent, isInvalid, mergeIds } from "../../internal/fieldState";
import "./Checkbox.css";

export interface CheckboxProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, "children" | "type"> {
  label: ReactNode;
  /** Beside the label, for example the button of a `FieldHelp`. */
  actions?: ReactNode;
  description?: ReactNode;
  descriptionId?: string;
  hint?: ReactNode;
  hintId?: string;
  error?: ReactNode;
  errorId?: string;
  containerId?: string;
  containerClassName?: string;
}

export const Checkbox = forwardRef<HTMLInputElement, CheckboxProps>(function Checkbox(
  {
    label,
    actions,
    description,
    descriptionId,
    hint,
    hintId,
    error,
    errorId,
    containerId,
    containerClassName,
    id,
    className,
    disabled = false,
    "aria-describedby": ariaDescribedBy,
    "aria-invalid": ariaInvalid,
    ...props
  },
  ref,
) {
  const generatedId = useId();
  const resolvedId = id ?? generatedId;
  const showsDescription = hasContent(description);
  const showsHint = hasContent(hint);
  const showsError = hasContent(error);
  const resolvedDescriptionId = descriptionId ?? `${resolvedId}-description`;
  const resolvedHintId = hintId ?? `${resolvedId}-hint`;
  const resolvedErrorId = errorId ?? `${resolvedId}-error`;
  const describedBy = mergeIds(
    ariaDescribedBy,
    showsDescription ? resolvedDescriptionId : undefined,
    showsHint ? resolvedHintId : undefined,
    showsError ? resolvedErrorId : undefined,
  );
  const invalid = showsError ? true : ariaInvalid;
  const action = (
    <label className="ui-checkbox__action" htmlFor={resolvedId}>
      <input
        {...props}
        ref={ref}
        id={resolvedId}
        type="checkbox"
        className={`ui-checkbox__control ${className ?? ""}`.trim()}
        disabled={disabled}
        aria-describedby={describedBy}
        aria-invalid={invalid}
      />
      <span className="ui-checkbox__label">{label}</span>
    </label>
  );
  const hasSupportingText = showsDescription || showsHint || showsError;

  return (
    <div
      id={containerId}
      className={`ui-checkbox ${containerClassName ?? ""}`.trim()}
      data-disabled={disabled || undefined}
      data-invalid={isInvalid(invalid) || undefined}
    >
      {actions ? (
        <div className="ui-checkbox__row">
          {action}
          {actions}
        </div>
      ) : (
        action
      )}
      {hasSupportingText && (
        <div className="ui-checkbox__messages">
          {showsDescription && (
            <span className="ui-checkbox__description" id={resolvedDescriptionId}>
              {description}
            </span>
          )}
          {showsHint && (
            <span className="ui-checkbox__hint" id={resolvedHintId}>
              {hint}
            </span>
          )}
          {showsError && (
            <span className="ui-checkbox__error" id={resolvedErrorId}>
              {error}
            </span>
          )}
        </div>
      )}
    </div>
  );
});
