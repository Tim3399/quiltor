import { X } from "lucide-react";
import { Alert, IconButton } from "../../design";
import { useI18n } from "../../i18n";

/** Why leaving the world or signing out did not happen; each one is its own message. */
export type BlockedAction =
  | "exitWorldSaveFailed"
  | "exitWorldUnsaved"
  | "logoutSaveFailed"
  | "logoutUnsaved"
  | "logoutFailed";

/**
 * The row under the bar that says what the bar has no room for (T-425): an action that did not
 * happen, or that the connection is lost and the latest changes are only in this window. One
 * message at a time; the action the author just took is the more urgent one.
 */
export function ShellNotice({
  blocked,
  connectionLost,
  onDismiss,
}: {
  blocked: BlockedAction | null;
  connectionLost: boolean;
  onDismiss: () => void;
}) {
  const { t } = useI18n();
  if (blocked) {
    return (
      <Alert
        tone="danger"
        action={
          <IconButton
            label={t("closeMessage")}
            icon={<X />}
            appearance="ghost"
            size="compact"
            onClick={onDismiss}
          />
        }
      >
        {t(blocked)}
      </Alert>
    );
  }
  if (!connectionLost) return null;
  return (
    // The save status announces the same sentence; here it is only to be read.
    <Alert tone="warning" role="status" aria-live="off">
      {t("saveUnreachable")}
    </Alert>
  );
}
