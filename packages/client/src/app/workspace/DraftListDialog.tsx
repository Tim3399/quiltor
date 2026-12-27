import { Download, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Alert, Button, ConfirmDialog, Dialog } from "../../design";
import { useI18n } from "../../i18n";
import { FileSaveError } from "../../platform";
import { DRAFT_FAMILY_LABELS } from "./DraftOfferDialog";
import { downloadDraft } from "./draftDownload";
import { type DraftHolder, type FoundDraft, listDrafts, removeFoundDraft } from "./draftStore";
import { openPages } from "./openPages";
import "./DraftListDialog.css";

/**
 * The drafts this person has on this device, in every world, for when there is no room for
 * another (F-427-1). Each can be downloaded and deleted; taking one over belongs to the world it
 * was written in, which offers it. The draft of a page that is still open stays: it is as
 * unsaved as the one that does not fit.
 */
export function DraftListDialog({
  holder,
  page,
  worlds,
  freed,
  only,
  body,
  onDeleted,
  onClose,
}: {
  holder: DraftHolder;
  /** This very page; its own earlier state is replaced, not deleted. */
  page: string;
  worlds: readonly { id: string; title: string }[];
  /** There was room in the end: what did not fit is kept by now. */
  freed: boolean;
  /** Only drafts of these worlds. */
  only?: ReadonlySet<string>;
  body?: string;
  onDeleted: () => void;
  onClose: () => void;
}) {
  const { t, locale } = useI18n();
  const list = () => listDrafts(holder).filter((draft) => only?.has(draft.worldId) ?? true);
  const [found, setFound] = useState(list);
  // Null until the browser has answered: then every page counts as open.
  const [open, setOpen] = useState<ReadonlySet<string> | null>(null);
  const [toDelete, setToDelete] = useState<FoundDraft | null>(null);
  // The button that had the focus is gone with its row.
  const listRef = useRef<HTMLDivElement>(null);
  const [deleted, setDeleted] = useState(0);
  useEffect(() => {
    if (deleted > 0) listRef.current?.focus();
  }, [deleted]);
  const [downloadError, setDownloadError] = useState("");
  useEffect(() => {
    let current = true;
    void openPages().then((pages) => {
      if (current) setOpen(pages);
    });
    return () => {
      current = false;
    };
  }, []);
  const label = ({ family, worldId, draft }: FoundDraft) => {
    const item = {
      family: t(DRAFT_FAMILY_LABELS[family]),
      time: new Date(draft.savedAt).toLocaleString(locale),
    };
    const world = worlds.find(({ id }) => id === worldId)?.title ?? draft.worldTitle;
    return world ? t("draftListItem", { ...item, world }) : t("draftListItemUnknownWorld", item);
  };
  const download = ({ family, draft }: FoundDraft) => {
    setDownloadError("");
    const fallback = t("recoveryExportFailed");
    downloadDraft(family, draft, fallback).catch((reason) =>
      setDownloadError(reason instanceof FileSaveError ? reason.message : fallback),
    );
  };
  return (
    <>
      <Dialog
        title={t("draftListTitle")}
        closeLabel={t("closeDialog")}
        onClose={onClose}
        size="wide"
      >
        <div ref={listRef} className="draft-list" tabIndex={-1}>
          <p>{body ?? t("draftListBody")}</p>
          {freed && (
            <Alert tone="success" role="status">
              {t("draftSpaceFreed")}
            </Alert>
          )}
          {downloadError && <Alert tone="danger">{downloadError}</Alert>}
          <ul className="draft-list__items">
            {found.map((draft) => (
              <li key={draft.key} className="draft-list__item">
                <strong>{label(draft)}</strong>
                <div className="draft-list__actions">
                  <Button
                    appearance="secondary"
                    icon={<Download />}
                    aria-label={`${t("draftListDownload")}: ${label(draft)}`}
                    onClick={() => download(draft)}
                  >
                    {t("draftListDownload")}
                  </Button>
                  {open && draft.page !== page && !open.has(draft.page) && (
                    <Button
                      tone="danger"
                      icon={<Trash2 />}
                      aria-label={`${t("draftListDelete")}: ${label(draft)}`}
                      onClick={() => setToDelete(draft)}
                    >
                      {t("draftListDelete")}
                    </Button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </div>
      </Dialog>
      {toDelete && (
        <ConfirmDialog
          title={t("draftListDelete")}
          description={label(toDelete)}
          supportingText={t("draftListDeleteConfirm")}
          confirmLabel={t("draftListDelete")}
          closeLabel={t("closeDialog")}
          cancelLabel={t("cancel")}
          onClose={() => setToDelete(null)}
          onConfirm={() => {
            removeFoundDraft(toDelete);
            onDeleted();
            setFound(list());
            setDeleted((count) => count + 1);
          }}
        />
      )}
    </>
  );
}
