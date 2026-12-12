import { Alert, Button } from "../../design";
import { useI18n } from "../../i18n";
import type { OutcomeState, OutcomeView } from "./OutcomeCheck";
import "./OutcomeNotice.css";

/** Why "Load new state" or "Compare versions" did not get through. */
export type OutcomeTrouble = "outcomeLoadFailed" | "outcomeFieldUnfinished";

/**
 * What is known after a restore or sync without a confirmation (T-447). The sentence is the
 * announced part; the time of the last check beside it changes without a word.
 */
export function OutcomeNotice({
  state,
  view,
  busy,
  trouble,
  onCheck,
  onLoad,
  onCompare,
  onClose,
}: {
  state: OutcomeState;
  view: OutcomeView;
  busy: boolean;
  trouble: OutcomeTrouble | null;
  onCheck: () => void;
  /** With the pressed button, which may be gone afterwards. */
  onLoad: (button: HTMLElement) => void;
  onCompare: (button: HTMLElement) => void;
  onClose: () => void;
}) {
  const { t, locale } = useI18n();
  const close = (
    <Button appearance="secondary" size="compact" disabled={busy} onClick={onClose}>
      {t("closeMessage")}
    </Button>
  );
  if (view === "changed-unsaved") {
    return (
      <Alert
        key="unsaved"
        tone="warning"
        action={
          <div className="outcome-actions">
            <Button
              appearance="primary"
              size="compact"
              loading={busy}
              onClick={(event) => onCompare(event.currentTarget)}
            >
              {t("outcomeCompare")}
            </Button>
            {close}
          </div>
        }
      >
        {t("outcomeChangedUnsaved")}
        {trouble && ` ${t(trouble)}`}
      </Alert>
    );
  }
  return (
    <Alert
      key="status"
      tone="warning"
      role="status"
      aria-live="off"
      action={
        <div className="outcome-actions">
          {view === "changed" ? (
            <Button
              appearance="primary"
              size="compact"
              loading={busy}
              // Leaving a field may change this message, and the click would land on nothing:
              // the field is left by the click itself.
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => onLoad(event.currentTarget)}
            >
              {t("outcomeLoad")}
            </Button>
          ) : (
            !state.unsupported && (
              <Button appearance="secondary" size="compact" onClick={onCheck}>
                {t("outcomeCheck")}
              </Button>
            )
          )}
          {close}
        </div>
      }
    >
      <span aria-live="polite" aria-atomic="true">
        {view === "changed"
          ? t("outcomeChanged")
          : t(state.attempt.kind === "sync" ? "syncOutcomeUnknown" : "restoreOutcomeUnknown")}
        {view === "unclear" && state.failed && ` ${t("outcomeCheckFailed")}`}
        {trouble && ` ${t(trouble)}`}
      </span>
      {view === "unclear" && !state.failed && state.checkedAt !== null && (
        <span>
          {" "}
          {t("outcomeUnchanged", {
            time: new Date(state.checkedAt).toLocaleTimeString(locale, {
              hour: "2-digit",
              minute: "2-digit",
            }),
          })}
        </span>
      )}
    </Alert>
  );
}

/** Said to screen readers once a new state is loaded; nothing else shows it (D-368, D-370). */
export function OutcomeAnnouncement({ loaded }: { loaded: boolean }) {
  const { t } = useI18n();
  return (
    <p className="sr-only" role="status">
      {loaded ? t("outcomeLoaded") : ""}
    </p>
  );
}
