import { useEffect, useId, useState } from "react";
import { Alert, Button, Dialog } from "../../design";
import { type MessageKey, useI18n } from "../../i18n";
import { FileSaveError } from "../../platform";
import { useLatest } from "../../shared/hooks/useLatest";
import { downloadDraft } from "./draftDownload";
import type { DocumentFamily } from "./documentFamilies";
import type { PageDraft } from "./draftStore";
import { whenVisible } from "./whenVisible";

/** How many affected names the offer spells out before it says "and n more". */
const NAMED_ITEMS = 5;

export const DRAFT_FAMILY_LABELS: Readonly<Record<DocumentFamily, MessageKey>> = {
  manuscript: "draftFamilyManuscript",
  figures: "draftFamilyFigures",
  storyboards: "draftFamilyStoryboards",
};

/**
 * Offers a draft that was kept on this device because a save was not confirmed (T-58 P7b,
 * T-427). The author adopts it -- saved through the normal path, against the revision it was
 * written on -- or discards it. Closing decides nothing: it is offered again next time. A draft
 * this version cannot send is not adopted; its text can be downloaded.
 */
export function DraftOfferDialog({
  family,
  draft,
  unreadable,
  expired = false,
  items,
  busy,
  overdue = false,
  error,
  onAdopt,
  onDiscard,
  onClose,
  onSeen,
}: {
  family: DocumentFamily;
  draft: PageDraft;
  unreadable: boolean;
  /** Past its lifetime: closing deletes it, which the offer says (T-528). */
  expired?: boolean;
  items: readonly string[];
  busy: boolean;
  /** Taken over a while ago and not answered: it may be closed now, the outcome is unclear. */
  overdue?: boolean;
  error: string;
  onAdopt: () => void;
  onDiscard: () => void;
  onClose: () => void;
  /** The offer is on the screen, not only rendered in a background tab (T-528). */
  onSeen?: () => void;
}) {
  const seenRef = useLatest(onSeen);
  useEffect(() => whenVisible(() => seenRef.current?.()), []);
  const { t, locale } = useI18n();
  const descriptionId = useId();
  const [downloadError, setDownloadError] = useState("");
  const familyLabel = t(DRAFT_FAMILY_LABELS[family]);
  const named = items.slice(0, NAMED_ITEMS).join(", ") || familyLabel;
  const rest = items.length - NAMED_ITEMS;
  const affected = rest > 0 ? `${named} ${t("draftOfferMore", { n: rest })}` : named;
  const time = new Date(draft.savedAt).toLocaleString(locale);
  const download = () => {
    setDownloadError("");
    downloadDraft(family, draft, t).catch((reason) =>
      setDownloadError(
        reason instanceof FileSaveError ? reason.message : t("recoveryExportFailed"),
      ),
    );
  };
  const message = error || downloadError;
  return (
    <Dialog
      title={`${t("draftOfferTitle")}: ${familyLabel}`}
      closeLabel={t("closeDialog")}
      describedById={descriptionId}
      onClose={onClose}
      closeDisabled={busy && !overdue}
      footer={
        <>
          <Button appearance="secondary" disabled={busy} onClick={onDiscard}>
            {t("draftOfferDiscard")}
          </Button>
          {unreadable ? (
            <Button appearance="primary" onClick={download}>
              {t("draftListDownload")}
            </Button>
          ) : (
            <Button appearance="primary" disabled={busy} onClick={onAdopt}>
              {t("draftOfferAdopt")}
            </Button>
          )}
        </>
      }
    >
      <p id={descriptionId}>
        {unreadable ? t("draftOfferUnreadable") : t("draftOfferBody", { time, items: affected })}
      </p>
      {expired && <p>{t("draftOfferExpired")}</p>}
      {busy && overdue && (
        <Alert tone="warning" role="status">
          {t("draftAdoptUnclear")}
        </Alert>
      )}
      {message && (
        <Alert tone="danger" role="alert">
          {message}
        </Alert>
      )}
    </Dialog>
  );
}
