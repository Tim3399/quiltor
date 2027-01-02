import { ChevronRight, FileText, Plus, RotateCcw, Trash2, Upload, X } from "lucide-react";
import {
  Alert,
  Button,
  Dialog,
  IconButton,
  ScrollArea,
  SelectionCard,
  Sheet,
  TextField,
} from "../../../design";
import { useI18n } from "../../../i18n";
import type { WorldInfo } from "../model";

export type TrashedWorld = WorldInfo & { deletedAt: string };

/** The form for a new world. The gate keeps what was typed, so a closed sheet opens with it again. */
export function WorldCreateSheet({
  title,
  onTitle,
  backupUrl,
  busy,
  onCreate,
  onClose,
}: {
  title: string;
  onTitle: (title: string) => void;
  /** The sync address field; left out where there is no device sync. */
  backupUrl?: { value: string; onChange: (value: string) => void };
  busy: boolean;
  onCreate: () => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  return (
    <Sheet open label={t("newWorld")} onClose={onClose}>
      <form
        className="world-create-sheet"
        onSubmit={(event) => {
          event.preventDefault();
          if (title.trim()) onCreate();
        }}
      >
        <header className="world-create-header">
          <h2>{t("newWorld")}</h2>
          <IconButton label={t("close")} icon={<X />} size="regular" onClick={onClose} />
        </header>
        <p>{t("newWorldIntro")}</p>
        <TextField
          id="world-title"
          data-autofocus
          label={t("worldTitle")}
          value={title}
          maxLength={100}
          onChange={(event) => onTitle(event.target.value)}
          placeholder={t("worldExample")}
        />
        {backupUrl && (
          <TextField
            id="world-backup-endpoint"
            label={t("backupEndpoint")}
            value={backupUrl.value}
            onChange={(event) => backupUrl.onChange(event.target.value)}
            placeholder={t("backupExample")}
            hint={t("backupRecommended")}
          />
        )}
        <div className="world-create-actions">
          <Button
            type="submit"
            appearance="primary"
            icon={<Plus />}
            loading={busy}
            loadingLabel={t("createWorld")}
            disabled={!title.trim()}
          >
            {t("createWorld")}
          </Button>
        </div>
      </form>
    </Sheet>
  );
}

/** Asks whether a manuscript or a whole project is brought in. */
export function ImportChoiceDialog({
  onManuscript,
  onProject,
  onClose,
}: {
  onManuscript: () => void;
  onProject: () => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  return (
    <Dialog open title={t("importChoiceTitle")} closeLabel={t("closeDialog")} onClose={onClose}>
      <ul className="world-import-choice">
        <li>
          <SelectionCard
            label={t("importChoiceManuscript")}
            title={t("importChoiceManuscript")}
            description={t("importChoiceManuscriptHelp")}
            descriptionLayout="wrap"
            leading={<FileText />}
            indicator={<ChevronRight />}
            onSelect={onManuscript}
          />
        </li>
        <li>
          <SelectionCard
            label={t("importChoiceProject")}
            title={t("importChoiceProject")}
            description={t("importChoiceProjectHelp")}
            descriptionLayout="wrap"
            leading={<Upload />}
            indicator={<ChevronRight />}
            onSelect={onProject}
          />
        </li>
      </ul>
    </Dialog>
  );
}

/** The deleted worlds, each with its way back and its permanent removal. */
export function WorldTrashSheet({
  trash,
  error,
  busy,
  onRetry,
  onRestore,
  onPurge,
  onClose,
}: {
  /** `null` while the list is loading. */
  trash?: TrashedWorld[] | null;
  error?: string;
  busy: boolean;
  onRetry: () => void;
  onRestore: (world: TrashedWorld) => void;
  onPurge: (world: TrashedWorld) => void;
  onClose: () => void;
}) {
  const { locale, t } = useI18n();
  return (
    <Sheet open label={t("trashTitle")} onClose={onClose}>
      <section className="world-trash-sheet">
        <header className="world-create-header">
          <h2>{t("trashTitle")}</h2>
          <IconButton label={t("close")} icon={<X />} size="regular" onClick={onClose} />
        </header>
        {error && (
          <Alert
            tone="danger"
            action={
              <Button disabled={busy} onClick={onRetry}>
                {t("retryTrash")}
              </Button>
            }
          >
            {error}
          </Alert>
        )}
        {trash === null && (
          <p className="world-list-empty" role="status">
            {t("trashLoading")}
          </p>
        )}
        {trash !== undefined && trash !== null && !trash.length && !error && (
          <p className="world-list-empty">{t("trashEmpty")}</p>
        )}
        {trash && trash.length > 0 && (
          <ScrollArea as="ul" axis="y" surface="panel" className="world-list world-trash-list">
            {trash.map((world) => (
              <li key={world.id} className="world-trash-item">
                <div>
                  <h3 className="world-trash-title">{world.title}</h3>
                  <p className="world-trash-meta">
                    {t("deletedAt")} {new Date(world.deletedAt).toLocaleString(locale)}
                  </p>
                  {world.purgeStarted && (
                    <p className="world-trash-meta world-trash-interrupted">
                      {t("trashPurgeInterrupted")}
                    </p>
                  )}
                  {world.held && <p className="world-trash-meta">{t("heldWorldLabel")}</p>}
                </div>
                <div className="world-trash-actions">
                  <Button
                    icon={<RotateCcw />}
                    disabled={busy || world.held}
                    onClick={() => onRestore(world)}
                  >
                    {t("restoreWorld")}
                  </Button>
                  <Button
                    icon={<Trash2 />}
                    tone="danger"
                    disabled={busy || world.held}
                    onClick={() => onPurge(world)}
                  >
                    {t("purgeWorld")}
                  </Button>
                </div>
              </li>
            ))}
          </ScrollArea>
        )}
      </section>
    </Sheet>
  );
}
