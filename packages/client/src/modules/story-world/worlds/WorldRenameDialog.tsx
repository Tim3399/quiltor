import { useState } from "react";
import { Alert, Button, Dialog, TextField } from "../../../design";
import { useI18n } from "../../../i18n";
import { applicationErrorMessage } from "../../../platform";
import type { WorldInfo } from "../model";
import "./WorldGate.css";

/** Another title for a world, from the world list and from inside the open world (T-655). */
export function WorldRenameDialog({
  world,
  onRename,
  onClose,
}: {
  world: WorldInfo;
  onRename: (id: string, title: string) => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [title, setTitle] = useState(world.title);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const wanted = title.trim();
  const rename = async () => {
    if (!wanted || busy) return;
    if (wanted === world.title) return onClose();
    setBusy(true);
    setError("");
    try {
      await onRename(world.id, wanted);
      onClose();
    } catch (reason) {
      setError(applicationErrorMessage(reason));
      setBusy(false);
    }
  };
  return (
    <Dialog open title={t("renameWorld")} closeLabel={t("closeDialog")} onClose={onClose}>
      <form
        className="world-rename-form"
        onSubmit={(event) => {
          event.preventDefault();
          void rename();
        }}
      >
        <TextField
          id="world-rename-title"
          data-autofocus
          label={t("worldTitle")}
          value={title}
          maxLength={100}
          onChange={(event) => setTitle(event.target.value)}
        />
        {error && <Alert tone="danger">{error}</Alert>}
        <div className="world-create-actions">
          <Button appearance="ghost" disabled={busy} onClick={onClose}>
            {t("cancel")}
          </Button>
          <Button
            type="submit"
            appearance="primary"
            loading={busy}
            loadingLabel={t("renameWorldAction")}
            disabled={!wanted}
          >
            {t("renameWorldAction")}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
