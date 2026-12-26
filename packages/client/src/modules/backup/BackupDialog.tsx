import { Archive, Copy, FileText, RotateCcw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Alert,
  Button,
  ConfirmDialog,
  Disclosure,
  EmptyState,
  IRREVERSIBLE_HOLD_MS,
  Sheet,
  SheetBody,
  SheetHeader,
} from "../../design";
import { useI18n } from "../../i18n";
import {
  applicationErrorMessage,
  type OutcomeTracking,
  quiltorClient,
  RestoreKeys,
} from "../../platform";
import { useFlushedEffect } from "../../shared/hooks/useFlushedEffect";
import { isChapterInBook } from "../manuscript";
import type { BackupPreviewDocuments, BackupStorageLocation } from "./model";
import "./BackupDialog.css";

type BackupItem = { name: string; created: string; size: number };
type PreviewState =
  | { status: "idle" }
  | { status: "loading"; name: string }
  | { status: "ready"; name: string; documents: BackupPreviewDocuments }
  | { status: "error"; name: string; message: string };

function excerpt(body: string): string {
  const text = body.replace(/\s+/g, " ").trim();
  return text.length > 180 ? `${text.slice(0, 177)}…` : text;
}

export function BackupDialog({
  onClose,
  flush,
  onDocumentsReplaced,
  embedded = false,
  onBusyChange,
  restoreKeys: hostKeys,
  outcome,
}: {
  onClose: () => void;
  flush: () => Promise<void>;
  /** Body only, without the sheet and its header: the versions dialog hosts it as a tab. */
  embedded?: boolean;
  /** Reports a running or just finished restore, so the host can keep the tab from changing. */
  onBusyChange?: (busy: boolean) => void;
  /** The server now holds other documents than the open workspace; nothing may save over them. */
  onDocumentsReplaced: () => void;
  /** Kept by the versions dialog when it hosts this one, so a change of tab keeps them. */
  restoreKeys?: RestoreKeys;
  /** What is known after a restore or sync without a confirmation (T-447). */
  outcome?: OutcomeTracking;
}) {
  const [ownKeys] = useState(() => new RestoreKeys());
  const restoreKeys = hostKeys ?? ownKeys;
  const { t, locale } = useI18n();
  const [items, setItems] = useState<BackupItem[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [storage, setStorage] = useState<BackupStorageLocation | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [preview, setPreview] = useState<PreviewState>({ status: "idle" });
  const [restoreTarget, setRestoreTarget] = useState<string | null>(null);
  const [restoreWarning, setRestoreWarning] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [copiedPath, setCopiedPath] = useState("");
  const [error, setError] = useState("");
  const previewRequest = useRef(0);
  const restoreInFlight = useRef(false);
  const busy = restoring || restoreWarning;
  useEffect(() => onBusyChange?.(busy), [busy, onBusyChange]);

  useEffect(
    () => () => {
      previewRequest.current += 1;
    },
    [],
  );
  const loadList = async () => {
    const [listResult, locationResult] = await Promise.all([
      quiltorClient.application.backup.list(),
      quiltorClient.application.backup.location(),
    ]);
    setItems(listResult.backups);
    setStorage(locationResult.storage);
    setLoaded(true);
  };
  useFlushedEffect(flush, loadList, (reason) => {
    setLoaded(true);
    setError(applicationErrorMessage(reason));
  });

  // Another state was loaded into the page: the backup made before it is the way back.
  const loads = outcome?.loads ?? 0;
  const loadsRead = useRef(loads);
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a load reads the list again.
  useEffect(() => {
    if (loads === loadsRead.current) return;
    loadsRead.current = loads;
    void loadList().catch(() => undefined);
  }, [loads]);

  const selectBackup = async (name: string) => {
    if (restoring || restoreWarning) return;
    const request = ++previewRequest.current;
    setSelected(name);
    setRestoreTarget(null);
    setError("");
    setPreview({ status: "loading", name });
    try {
      await flush();
      if (previewRequest.current !== request) return;
      const result = await quiltorClient.application.backup.preview(name);
      if (previewRequest.current !== request) return;
      setPreview({ status: "ready", name, documents: result.documents });
    } catch (reason) {
      if (previewRequest.current !== request) return;
      setPreview({ status: "error", name, message: applicationErrorMessage(reason) });
    }
  };

  const restore = async () => {
    if (
      restoreInFlight.current ||
      !restoreTarget ||
      preview.status !== "ready" ||
      preview.name !== restoreTarget
    )
      return;
    restoreInFlight.current = true;
    setRestoring(true);
    setError("");
    const named = `backup:${restoreTarget}`;
    try {
      await flush();
      const result = await restoreKeys
        .attempt(named, (key) => quiltorClient.application.backup.restore(restoreTarget, key))
        .catch((reason) => {
          if (!outcome?.failed({ kind: "restore", target: named }, reason)) throw reason;
          return null;
        });
      if (!result) {
        // The message says what is known, and goes on saying it once the dialog is closed.
        setRestoreTarget(null);
        setRestoring(false);
        restoreInFlight.current = false;
        return;
      }
      onDocumentsReplaced();
      if (result.warnings?.includes("backup.mirror_failed")) {
        setRestoreTarget(null);
        setRestoring(false);
        setRestoreWarning(true);
        return;
      }
      location.reload();
    } catch (reason) {
      setError(applicationErrorMessage(reason));
      setRestoreTarget(null);
      setRestoring(false);
      restoreInFlight.current = false;
    }
  };

  const copyPath = async (path: string) => {
    try {
      await quiltorClient.platform.clipboard.writeText(path);
      setCopiedPath(path);
    } catch (reason) {
      setError(applicationErrorMessage(reason));
    }
  };

  const selectedItem = items.find((item) => item.name === selected);
  const readyPreview = preview.status === "ready" && preview.name === selected ? preview : null;
  const manuscript = readyPreview?.documents.manuscript;
  const setAsideCount =
    manuscript?.chapters.filter((chapter) => !isChapterInBook(chapter)).length ?? 0;

  const content = (
    <div className={embedded ? undefined : "utility-sheet"}>
      {!embedded && (
        <SheetHeader
          title={t("backups")}
          closeLabel={t("closeDialog")}
          onClose={restoring || restoreWarning ? () => undefined : onClose}
        />
      )}
      <SheetBody className="utility-sheet-content">
        {storage?.intervalSeconds !== undefined && storage.keep !== undefined && (
          <p className="muted">
            {t("backupAutoSentence", {
              minutes: Math.max(1, Math.round(storage.intervalSeconds / 60)),
              keep: storage.keep,
            })}
          </p>
        )}
        {outcome?.notice}
        {error && <Alert tone="danger">{error}</Alert>}
        {restoreWarning && (
          <Alert tone="warning">
            {t("backupMirrorWarning")}
            <Button appearance="secondary" size="compact" onClick={() => location.reload()}>
              {t("reloadAfterRestore")}
            </Button>
          </Alert>
        )}
        {storage && (
          <Disclosure className="backup-storage" summary={t("backupStorageTitle")}>
            <p>{t("backupStorageScope")}</p>
            <dl>
              <div>
                <dt>{t("backupDatabasePath")}</dt>
                <dd>
                  <code>{storage.databasePath}</code>
                </dd>
              </div>
              <div>
                <dt>{t("backupDirectory")}</dt>
                <dd>
                  <code>{storage.backupDirectory}</code>
                </dd>
              </div>
              <div>
                <dt>{t("backupLastSuccessful")}</dt>
                <dd>
                  {storage.lastSuccessfulBackup
                    ? new Date(storage.lastSuccessfulBackup).toLocaleString(locale)
                    : t("backupNever")}
                </dd>
              </div>
            </dl>
            <Button
              appearance="secondary"
              size="compact"
              icon={<Copy />}
              onClick={() => void copyPath(storage.backupDirectory)}
            >
              {copiedPath === storage.backupDirectory ? t("backupPathCopied") : t("backupCopyPath")}
            </Button>
          </Disclosure>
        )}
        <div className="utility-split backup-browser">
          <nav className="backup-list" aria-label={t("backups")}>
            {items.map((item) => (
              <Button
                key={item.name}
                className="backup-list-item"
                appearance="secondary"
                icon={<Archive className="backup-list-item-icon" />}
                aria-pressed={selected === item.name}
                disabled={restoring || restoreWarning}
                onClick={() => void selectBackup(item.name)}
              >
                <span className="backup-list-item-copy">
                  <strong>{new Date(item.created).toLocaleString(locale)}</strong>
                  <small>{(item.size / 1024).toFixed(0)} KB</small>
                </span>
              </Button>
            ))}
            {!loaded && (
              <EmptyState title={t("loadingBackupStatus")} size="compact" headingLevel={3} />
            )}
            {loaded && !items.length && !error && (
              <EmptyState title={t("noBackup")} size="compact" headingLevel={3} />
            )}
          </nav>
          <section className="backup-preview" aria-live="polite">
            {selectedItem && preview.status === "loading" && preview.name === selectedItem.name && (
              <EmptyState icon={<Archive />} title={t("backupPreviewLoading")} headingLevel={3} />
            )}
            {selectedItem && preview.status === "error" && preview.name === selectedItem.name && (
              <Alert tone="danger">{preview.message}</Alert>
            )}
            {selectedItem && readyPreview && manuscript && (
              <>
                <Archive />
                <h3>{new Date(selectedItem.created).toLocaleString(locale)}</h3>
                <p>
                  {t("backupPreviewDescription", {
                    size: `${(selectedItem.size / 1024).toFixed(0)} KB`,
                  })}
                </p>
                <div className="backup-preview-counts">
                  <span>{t("backupChapterCount", { count: manuscript.chapters.length })}</span>
                  <span>{t("backupSetAsideCount", { count: setAsideCount })}</span>
                  <span>{t("backupTrashCount", { count: manuscript.trash?.length ?? 0 })}</span>
                  <span>
                    {t("backupFigureCount", {
                      count: readyPreview.documents.figures.nodes.length,
                    })}
                  </span>
                  <span>
                    {t("backupBoardCount", {
                      count: readyPreview.documents.storyboards.boards.length,
                    })}
                  </span>
                </div>
                <div className="backup-preview-chapters">
                  {manuscript.chapters.map((chapter) => (
                    <article key={chapter.id}>
                      <h4>
                        <FileText />
                        {chapter.title || t("untitled")}
                        {!isChapterInBook(chapter) && <small>{t("chapterSetAsideStatus")}</small>}
                      </h4>
                      <p>{excerpt(chapter.body) || t("backupEmptyChapter")}</p>
                    </article>
                  ))}
                </div>
                <Button
                  appearance="primary"
                  icon={<RotateCcw />}
                  disabled={restoring || restoreWarning}
                  onClick={() => setRestoreTarget(selectedItem.name)}
                >
                  {t("restoreBackup")}
                </Button>
              </>
            )}
            {!selectedItem && (
              <EmptyState icon={<Archive />} title={t("backupSelectTitle")} headingLevel={3}>
                <p>{t("backupSelectDescription")}</p>
              </EmptyState>
            )}
          </section>
        </div>
      </SheetBody>
    </div>
  );
  // Inside the tab the dialog would sit in the sheet, which a modal on top makes inert.
  const confirm = restoreTarget && (
    <ConfirmDialog
      title={t("restoreBackup")}
      description={t("restoreConfirmDescription")}
      closeLabel={t("closeDialog")}
      cancelLabel={t("cancel")}
      confirmLabel={t("restoreBackup")}
      confirmation="hold"
      holdDurationMs={IRREVERSIBLE_HOLD_MS}
      holdLabels={{
        accessible: t("holdAriaLabel", { label: t("restoreBackup") }),
        idle: t("holdToConfirm", { label: t("restoreBackup") }),
        active: t("keepHolding"),
      }}
      onConfirm={() => void restore()}
      onClose={() => setRestoreTarget(null)}
    />
  );
  return (
    <>
      {embedded ? (
        content
      ) : (
        <Sheet
          open
          label={t("backups")}
          onClose={restoring || restoreWarning ? () => undefined : onClose}
          wide
        >
          {content}
        </Sheet>
      )}
      {embedded && confirm ? createPortal(confirm, document.body) : confirm}
    </>
  );
}
