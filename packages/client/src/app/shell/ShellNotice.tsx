import type { ReactNode } from "react";
import { Alert, Button } from "../../design";
import { useI18n } from "../../i18n";

/** Why leaving the world or signing out did not happen; each one is its own message. */
export type BlockedAction =
  | "exitWorldSaveFailed"
  | "exitWorldUnsaved"
  | "logoutSaveFailed"
  | "loggedOutUnsaved"
  | "examplePreviewUnsaved"
  | "logoutFailed";

/**
 * The row under the bar that says what the bar has no room for (T-425): an action that did not
 * happen, that the latest changes do not fit on this device (F-427-1), or that the connection is
 * lost and where they are kept. One message at a time, the most urgent one.
 */
export function ShellNotice({
  blocked,
  connectionLost,
  slowSave = null,
  draftKept,
  noSpace,
  roomMade,
  adoptedLate = false,
  outcome = null,
  onDismiss,
}: {
  blocked: BlockedAction | null;
  connectionLost: boolean;
  /** A manuscript save has no answer for a while, or was given up unconfirmed (D-F-R2-5). */
  slowSave?: "waiting" | "given-up" | null;
  /** Everything unsaved is kept as a draft in this browser. */
  draftKept: boolean;
  /** It does not fit: what else takes up the space, and what the author can do about it. */
  noSpace: { others: boolean; onManage: () => void; onRescue: () => void } | null;
  /** It did not fit, and by now it does. */
  roomMade: boolean;
  /** A draft whose takeover was given up has been saved after all; the page shows the text without it. */
  adoptedLate?: boolean;
  /** What is known after a restore or sync without a confirmation (T-447). */
  outcome?: ReactNode;
  onDismiss: () => void;
}) {
  const { t } = useI18n();
  if (blocked) {
    return (
      <Alert
        tone="danger"
        action={
          <Button appearance="secondary" size="compact" onClick={onDismiss}>
            {t("closeMessage")}
          </Button>
        }
      >
        {t(blocked)}
        {blocked === "logoutSaveFailed" && draftKept && ` ${t("logoutSaveFailedDraftKept")}`}
      </Alert>
    );
  }
  if (noSpace) {
    return (
      <Alert
        key="no-space"
        tone="warning"
        role="status"
        action={
          <Button
            appearance="secondary"
            size="compact"
            onClick={noSpace.others ? noSpace.onManage : noSpace.onRescue}
          >
            {t(noSpace.others ? "draftNoSpaceManage" : "recoveryOpen")}
          </Button>
        }
      >
        {t("draftNoSpace")}
        {noSpace.others && ` ${t("draftNoSpaceOthers")}`}
      </Alert>
    );
  }
  if (adoptedLate) {
    return (
      <Alert
        key="adopted-late"
        tone="info"
        role="status"
        action={
          <Button appearance="secondary" size="compact" onClick={onDismiss}>
            {t("closeMessage")}
          </Button>
        }
      >
        {t("draftAdoptedLate")}
      </Alert>
    );
  }
  if (roomMade) {
    return (
      <Alert key="room-made" tone="success" role="status">
        {t("draftSpaceFreed")}
      </Alert>
    );
  }
  if (slowSave && !connectionLost) {
    return (
      // While the save is out the status only says "Speichert …": this is announced, once, politely
      // (F-R2-5-3). Given up, the status announces the same sentence with "Nicht gespeichert".
      <Alert
        key="slow"
        tone="warning"
        role="status"
        aria-live={slowSave === "waiting" ? "polite" : "off"}
      >
        {t(draftKept ? "saveSlow" : "saveSlowNotKept")}
      </Alert>
    );
  }
  if (!connectionLost) return outcome;
  return (
    // The save status announces the same sentence; here it is only to be read.
    <Alert key="connection" tone="warning" role="status" aria-live="off">
      {t(draftKept ? "saveUnreachable" : "saveUnreachableNotKept")}
    </Alert>
  );
}
