import { RotateCcw, Save } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Alert, Button, ConfirmDialog, TextArea } from "../../design";
import { useI18n } from "../../i18n";
import {
  type AutomaticStoppedWire,
  applicationErrorMessage,
  type OutcomeTracking,
  quiltorClient,
  type RestoreKeys,
} from "../../platform";
import { useFlushedEffect } from "../../shared/hooks/useFlushedEffect";
import { useReloadOnLoad } from "../../shared/hooks/useReloadOnLoad";
import type { SnapshotInfo } from "./model";
import { snapshotName } from "./snapshotName";
import { ComparisonView, useVersionComparison } from "./VersionComparison";
import "./VersionsPanel.css";

const STOPPED_TEXT = {
  space: "automaticStoppedSpace",
  disk: "automaticStoppedDisk",
  size: "automaticStoppedSize",
  locks: "automaticStoppedLocks",
  data: "automaticStoppedData",
} as const satisfies Record<AutomaticStoppedWire, string>;

export function VersionsPanel({
  flush,
  autoFocusNote = false,
  onDocumentsReplaced,
  onBusyChange,
  restoreKeys,
  outcome,
}: {
  flush: () => Promise<void>;
  /** Put the cursor into the note field once it is there (the "save a version" entry points). */
  autoFocusNote?: boolean;
  /** The server now holds other documents than the open workspace; nothing may save over them. */
  onDocumentsReplaced: () => void;
  /** Reports a running or just finished restore, so the host can keep the tab from changing. */
  onBusyChange?: (busy: boolean) => void;
  /** Kept by the dialog: the confirmation closes on every failure, the key must not. */
  restoreKeys: RestoreKeys;
  /** What is known after a restore or sync without a confirmation (T-447). */
  outcome?: OutcomeTracking;
}) {
  const { t, locale } = useI18n();
  const [commits, setCommits] = useState<SnapshotInfo[]>([]);
  const [stopped, setStopped] = useState<AutomaticStoppedWire>();
  const [ready, setReady] = useState(false);
  const comparison = useVersionComparison(commits, ready);
  const { selected, setSelected, word, setWord, all, setAll } = comparison;
  const [note, setNote] = useState("");
  // What the server would call this version. Kept apart from the note: an empty note saves the
  // suggestion, so the author never edits server wording (T-85 turns it into a flag).
  const [suggestion, setSuggestion] = useState("");
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{
    tone: "success" | "info" | "danger";
    text: string;
  } | null>(null);
  const [restoreTarget, setRestoreTarget] = useState<SnapshotInfo | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [restored, setRestored] = useState(false);
  const restoreInFlight = useRef(false);
  const busy = restoring || restored;
  useEffect(() => onBusyChange?.(busy), [busy, onBusyChange]);

  const loadLog = async () => {
    const value = await quiltorClient.application.history.log();
    setCommits(value.commits);
    setStopped(value.automaticStopped);
    setReady(true);
    return value.commits;
  };
  useFlushedEffect(
    flush,
    async () => {
      await loadLog();
      // The suggestion is a convenience; without one an empty note cannot be saved.
      const status = await quiltorClient.application.backup.status().catch(() => null);
      if (status) setSuggestion(status.suggestedMessage);
    },
    (error) => comparison.fail(error),
  );
  // Another state was loaded into the page: the list and the comparison are of the one before.
  useReloadOnLoad(outcome?.loads ?? 0, () => void loadLog().catch(() => undefined));
  // Holding on to a version stays on this device: uploading belongs to the sync tab (D-57 F5).
  const holdVersion = async () => {
    setSaving(true);
    setNotice(null);
    try {
      await flush();
      const saved = await quiltorClient.application.backup.saveSnapshot(note.trim(), false);
      const latest = await loadLog();
      // Without changes the server records nothing. Only its answer can say so: the history
      // head may have moved anyway, by another tab or another author (T-167).
      if (!saved.created) {
        setNotice({ tone: "info", text: t("versionUnchanged") });
        return;
      }
      if (latest[0]) setSelected(latest[0].hash);
      setNote("");
      setNotice({ tone: "success", text: t("versionHeld") });
    } catch (error) {
      setNotice({ tone: "danger", text: applicationErrorMessage(error) });
    } finally {
      setSaving(false);
    }
  };

  const restore = async () => {
    const target = restoreTarget;
    if (restoreInFlight.current || !target) return;
    restoreInFlight.current = true;
    setRestoring(true);
    setNotice(null);
    const named = `version:${target.hash}`;
    try {
      // A failed save must not be overwritten by the restore: nothing reaches the server then.
      await flush();
      const unclear = await restoreKeys
        .attempt(named, (key) => quiltorClient.application.history.restore(target.hash, key))
        .then(
          () => false,
          (reason) => {
            if (!outcome?.failed({ kind: "restore", target: named }, reason)) throw reason;
            return true;
          },
        );
      if (unclear) {
        // The message says what is known, and goes on saying it once the dialog is closed.
        setRestoreTarget(null);
        restoreInFlight.current = false;
        // Not awaited: where the connection hangs, reading the list can take long. The dialog must
        // not stay locked meanwhile, nor a late answer unlock it during the next restore.
        void loadLog().catch(() => undefined);
        return;
      }
      onDocumentsReplaced();
      setRestoreTarget(null);
      setRestored(true);
      setSelected("WORK");
      setNotice({ tone: "success", text: t("versionRestored") });
      await loadLog().catch(() => undefined);
    } catch (error) {
      setNotice({ tone: "danger", text: applicationErrorMessage(error) });
      setRestoreTarget(null);
      restoreInFlight.current = false;
      // The server may have kept the current state as "before restore" before it failed (T-166).
      await loadLog().catch(() => undefined);
    } finally {
      setRestoring(false);
    }
  };

  const chosen = commits.find((commit) => commit.hash === selected);
  const confirm = restoreTarget && (
    <ConfirmDialog
      title={t("restoreVersionTitle")}
      description={t("restoreVersionDescription", {
        name: snapshotName(restoreTarget, t, locale),
      })}
      closeLabel={t("closeDialog")}
      cancelLabel={t("cancel")}
      confirmLabel={t("restoreVersionConfirm")}
      onConfirm={() => void restore()}
      onClose={() => {
        if (!restoreInFlight.current) setRestoreTarget(null);
      }}
    />
  );

  return (
    <div className="versions-tab">
      <p className="muted">{t("versionsIntro")}</p>
      {stopped && <Alert tone="info">{t(STOPPED_TEXT[stopped])}</Alert>}
      <section className="versions-tab__hold" aria-label={t("holdVersion")}>
        <TextArea
          label={t("snapshotMessage")}
          // The sheet claims focus after its children mounted; it hands it on to this mark.
          data-autofocus={autoFocusNote ? "" : undefined}
          value={note}
          placeholder={t("versionNotePlaceholder")}
          disabled={busy}
          onChange={(event) => setNote(event.target.value)}
        />
        <div className="versions-tab__actions">
          <Button
            appearance="primary"
            disabled={saving || busy || !(note.trim() || suggestion)}
            icon={<Save />}
            onClick={() => void holdVersion()}
          >
            {t("holdVersion")}
          </Button>
        </div>
      </section>
      {outcome?.notice}
      {notice && (
        <Alert tone={notice.tone} role="status">
          {notice.text}
          {restored && (
            <div className="versions-tab__actions">
              <Button appearance="primary" onClick={() => location.reload()}>
                {t("reloadAfterRestore")}
              </Button>
            </div>
          )}
        </Alert>
      )}
      <div className="history-toolbar">
        <span>{t("comparison")}</span>
        <div>
          {chosen && (
            <Button
              appearance="secondary"
              size="compact"
              icon={<RotateCcw />}
              disabled={busy}
              onClick={() => setRestoreTarget(chosen)}
            >
              {t("restoreVersion")}
            </Button>
          )}
          <Button
            appearance="secondary"
            size="compact"
            aria-pressed={word}
            onClick={() => setWord(!word)}
          >
            {word ? t("byWord") : t("byLine")}
          </Button>
          <Button
            appearance="secondary"
            size="compact"
            aria-pressed={all}
            onClick={() => setAll(!all)}
          >
            {all ? t("allFiles") : t("textOnly")}
          </Button>
        </div>
      </div>
      <div className="history-layout">
        <nav aria-label={t("states")}>
          <Button
            className="history-state-button"
            appearance="ghost"
            aria-pressed={selected === "WORK"}
            onClick={() => setSelected("WORK")}
          >
            <span className="history-state-copy">
              <strong>{t("currentState")}</strong>
              <small>{t("changesSinceLastVersion")}</small>
            </span>
          </Button>
          {commits.map((commit) => (
            <Button
              key={commit.hash}
              className="history-state-button"
              appearance="ghost"
              aria-pressed={selected === commit.hash}
              onClick={() => setSelected(commit.hash)}
            >
              <span className="history-state-copy">
                <strong className="history-state-name" title={snapshotName(commit, t, locale)}>
                  {snapshotName(commit, t, locale)}
                </strong>
                <small>{commit.shortHash}</small>
              </span>
            </Button>
          ))}
        </nav>
        <ComparisonView comparison={comparison} />
      </div>
      {/* Inside the sheet the dialog would be made inert with it (T-87 part 0): it goes to the body. */}
      {confirm && createPortal(confirm, document.body)}
    </div>
  );
}
