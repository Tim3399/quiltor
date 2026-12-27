import { AlertCircle, Check, LoaderCircle } from "lucide-react";
import { useId, type HTMLAttributes } from "react";
import { Button } from "../../primitives/Button";
import { Tooltip } from "../Tooltip";
import "./SaveStatus.css";

export type SaveStatusPhase = "idle" | "dirty" | "saving" | "saved" | "error";

export interface SaveStatusProps extends Omit<HTMLAttributes<HTMLDivElement>, "title"> {
  phase: SaveStatusPhase;
  label: string;
  /**
   * `always` shows the word, `attention` only while saving or failing. `responsive` is
   * `always` on a wide window and below 720px leaves the icon alone in view, the word kept
   * for screen readers rather than cut off at the window's edge (T-373).
   */
  labelVisibility?: "always" | "attention" | "responsive";
  error?: string;
  /** Server request id of the failure. Shown only in the error phase, selectable as a whole. */
  errorId?: string;
  /** Localized line that contains `errorId`, e.g. "Fehler-ID: {id}". Defaults to the bare id. */
  errorIdLabel?: string;
  retryLabel?: string;
  onRetry?: () => void;
  /**
   * The save failed because the session ended. Shown in the error phase before retry: signing
   * in again somewhere else keeps the unsaved text on this page, and retry saves it.
   */
  signInLabel?: string;
  onSignIn?: () => void;
}

export function SaveStatus({
  phase,
  label,
  labelVisibility = "always",
  error,
  errorId,
  errorIdLabel,
  retryLabel,
  onRetry,
  signInLabel,
  onSignIn,
  className = "",
  ...props
}: SaveStatusProps) {
  const Icon =
    phase === "error"
      ? AlertCircle
      : phase === "saving"
        ? LoaderCircle
        : phase === "dirty"
          ? AlertCircle
          : Check;
  const idLine = phase === "error" && errorId ? (errorIdLabel ?? errorId) : "";
  const detailId = useId();
  // The explanation stands once for screen readers: in this detail while the toggletip is
  // closed, in the toggletip while it is open (F-R2-1-4).
  const detail = (shownElsewhere: boolean) =>
    (error || idLine) && (
      <span
        id={detailId}
        className="save-status-component__detail"
        aria-hidden={shownElsewhere || undefined}
      >
        {error}
        {error && idLine && <br />}
        {idLine}
      </span>
    );
  const idAt = idLine ? idLine.indexOf(errorId ?? "") : -1;
  return (
    <div
      {...props}
      className={`save-status-component save-status-component--${phase} ${className}`.trim()}
      data-phase={phase}
      data-label-visibility={labelVisibility}
      data-error-id={idLine ? "" : undefined}
      role={phase === "error" ? "alert" : "status"}
      aria-live={phase === "error" ? "assertive" : "polite"}
      aria-busy={phase === "saving" || undefined}
    >
      {phase === "error" && error ? (
        // The explanation of a failure is otherwise only read out. The label is its one trigger,
        // for pointer, keyboard focus and touch alike; a tap on it saves nothing (A6a).
        // The open toggletip stands in for the detail, so it carries the same: the sentence and,
        // where there is one, the error id (F-R2-1-7).
        <Tooltip
          content={
            <>
              {error}
              {idLine && <br />}
              {idLine}
            </>
          }
          toggletip
        >
          {(trigger) => (
            <>
              <Button
                {...trigger}
                aria-describedby={trigger["aria-expanded"] ? trigger["aria-describedby"] : detailId}
                className="save-status-component__state save-status-component__toggletip"
                appearance="ghost"
                tone="danger"
                size="compact"
                icon={<Icon />}
              >
                {label}
              </Button>
              {detail(Boolean(trigger["aria-expanded"]))}
            </>
          )}
        </Tooltip>
      ) : (
        <span
          className="save-status-component__state"
          // Where only the icon is in view, the pointer finds the word here.
          title={labelVisibility === "responsive" ? label : undefined}
        >
          <Icon aria-hidden="true" />
          <span>{label}</span>
        </span>
      )}
      {!(phase === "error" && error) && detail(false)}
      {idLine && (
        <span className="save-status-component__error-id" title={idLine} aria-hidden="true">
          {idAt < 0 ? (
            <span className="save-status-component__error-id-value">{idLine}</span>
          ) : (
            <>
              {idLine.slice(0, idAt)}
              <span className="save-status-component__error-id-value">{errorId}</span>
              {idLine.slice(idAt + (errorId ?? "").length)}
            </>
          )}
        </span>
      )}
      {phase === "error" && onSignIn && signInLabel && (
        <Button
          className="save-status-component__sign-in"
          appearance="secondary"
          size="compact"
          onClick={onSignIn}
        >
          {signInLabel}
        </Button>
      )}
      {phase === "error" && onRetry && retryLabel && (
        <Button
          className="save-status-component__retry"
          appearance="ghost"
          tone="danger"
          size="compact"
          onClick={onRetry}
        >
          {retryLabel}
        </Button>
      )}
    </div>
  );
}
