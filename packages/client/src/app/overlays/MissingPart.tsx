import { CloudOff } from "lucide-react";
import { createContext, useContext, useId, useState } from "react";
import { flushSync } from "react-dom";
import { Button, Dialog, EmptyState } from "../../design";
import { type MessageKey, useI18n } from "../../i18n";
import type { MissingPartProps } from "./preloadable";

/** How long a reload waits for what is unsaved. After that the browser asks before it leaves. */
const SAVE_BEFORE_RELOAD_MS = 3000;

/** Saves what is unsaved, for the button that reloads the page. */
export const SaveBeforeReload = createContext<() => Promise<void>>(async () => {});

function MissingPartActions({ onRetry }: MissingPartProps) {
  const { t } = useI18n();
  const save = useContext(SaveBeforeReload);
  const [busy, setBusy] = useState<"retry" | "reload" | null>(null);
  const during = (what: "retry" | "reload", work: () => Promise<void>) => {
    const button = document.activeElement as HTMLElement | null;
    setBusy(what);
    // Failed again, or the author chose to stay: the message stays as it is.
    const over = () => {
      flushSync(() => setBusy(null));
      // A button at work takes no focus and has let go of it.
      if (document.activeElement === document.body && button?.isConnected) button.focus();
    };
    void work()
      .catch(() => {})
      .then(over);
  };
  const retry = () => during("retry", onRetry);
  const reload = () =>
    during("reload", async () => {
      const waited = new Promise((resolve) => setTimeout(resolve, SAVE_BEFORE_RELOAD_MS));
      await Promise.race([save().catch(() => {}), waited]);
      location.reload();
    });
  return (
    <>
      <Button loading={busy === "reload"} disabled={busy === "retry"} onClick={reload}>
        {t("partMissingReload")}
      </Button>
      <Button
        appearance="primary"
        data-autofocus
        loading={busy === "retry"}
        disabled={busy === "reload"}
        onClick={retry}
      >
        {t("retry")}
      </Button>
    </>
  );
}

/** In the place of a dialog whose files did not arrive. */
export function missingDialog(name: MessageKey) {
  return function MissingDialog({ onClose, onRetry }: MissingPartProps & { onClose: () => void }) {
    const { t } = useI18n();
    const helpId = useId();
    return (
      <Dialog
        title={t("partMissingTitle", { name: t(name) })}
        closeLabel={t("closeDialog")}
        describedById={helpId}
        onClose={onClose}
        footer={<MissingPartActions onRetry={onRetry} />}
      >
        <p id={helpId}>{t("partMissingHelp")}</p>
      </Dialog>
    );
  };
}

const AssistantMissing = missingDialog("assistant");

/** A closed assistant that only takes up its job again says nothing. */
export function missingAssistant({
  open,
  ...props
}: MissingPartProps & { open: boolean; onClose: () => void }) {
  return open ? <AssistantMissing {...props} /> : null;
}

/** In the place of a view whose files did not arrive. */
export function missingView(name: MessageKey) {
  return function MissingView({ onRetry }: MissingPartProps) {
    const { t } = useI18n();
    return (
      <EmptyState
        role="alert"
        icon={<CloudOff />}
        title={t("partMissingTitle", { name: t(name) })}
        actions={<MissingPartActions onRetry={onRetry} />}
      >
        <p>{t("partMissingHelp")}</p>
      </EmptyState>
    );
  };
}
