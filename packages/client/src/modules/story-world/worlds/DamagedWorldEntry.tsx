import { FileWarning, RotateCcw, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  Alert,
  ConfirmDialog,
  Dialog,
  IconButton,
  IRREVERSIBLE_HOLD_MS,
  SelectableRow,
  SelectionCard,
} from "../../../design";
import { useI18n } from "../../../i18n";
import type { DamagedWorldSource, DamagedWorldSources, WorldInfo } from "../model";

/** The way back to a world whose file cannot be read (T-439-2); the session supplies it. */
export interface DamagedWorldActions {
  sources(id: string): Promise<DamagedWorldSources>;
  /** Restores and refreshes the world list; rejects with what went wrong. */
  restore(id: string, source: DamagedWorldSource, ref: string, requestKey: string): Promise<void>;
  /** Removes for good and refreshes the world list. */
  purge(id: string): Promise<void>;
  requestKey(): string;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * A damaged world in the world list. It never opens: choosing it shows what it can be
 * restored from. Removing it skips the trash, which lives in the file that cannot be read.
 */
export function DamagedWorldEntry({
  world,
  busy,
  actions,
  onRestored,
}: {
  world: WorldInfo;
  busy: boolean;
  actions: DamagedWorldActions;
  onRestored: (title: string) => void;
}) {
  const { locale, t } = useI18n();
  const [restoreOpen, setRestoreOpen] = useState(false);
  const [purgeOpen, setPurgeOpen] = useState(false);
  const [purgeError, setPurgeError] = useState("");
  const title = world.title || t("untitledWorld");
  return (
    <>
      <SelectionCard
        className="damaged-world"
        label={`${title} – ${t("damagedWorldLabel")} – ${t("damagedWorldRestoreAction")}`}
        title={title}
        description={`${t("damagedWorldLabel")} · ${t(
          world.restorable ? "damagedWorldRestorable" : "damagedWorldKept",
        )}`}
        descriptionLayout="wrap"
        leading={<FileWarning />}
        indicator={<RotateCcw />}
        disabled={busy}
        onSelect={() => setRestoreOpen(true)}
        actionsLabel={`${title} – ${t("menuActions")}`}
        actions={
          <IconButton
            disabled={busy}
            tone="danger"
            size="regular"
            label={`${title} – ${t("damagedWorldPurgeAction")}`}
            icon={<Trash2 />}
            title={t("damagedWorldPurgeAction")}
            onClick={() => setPurgeOpen(true)}
          />
        }
      />
      {purgeError && (
        <Alert tone="danger" role="alert">
          {purgeError}
        </Alert>
      )}
      {restoreOpen && (
        <DamagedWorldRestoreDialog
          world={world}
          title={title}
          actions={actions}
          locale={locale}
          onClose={() => setRestoreOpen(false)}
          onRestored={() => {
            setRestoreOpen(false);
            onRestored(title);
          }}
        />
      )}
      {purgeOpen && (
        <ConfirmDialog
          title={t("purgeWorldTitle")}
          description={t("damagedWorldPurgeDescription").replace("{title}", title)}
          closeLabel={t("closeDialog")}
          cancelLabel={t("cancel")}
          confirmLabel={t("purgeWorld")}
          confirmation="hold"
          holdDurationMs={IRREVERSIBLE_HOLD_MS}
          holdLabels={{
            accessible: t("holdAriaLabel", { label: t("purgeWorld") }),
            idle: t("holdToConfirm", { label: t("purgeWorld") }),
            active: t("keepHolding"),
          }}
          onConfirm={() => {
            setPurgeError("");
            actions.purge(world.id).catch((error: unknown) => setPurgeError(message(error)));
          }}
          onClose={() => setPurgeOpen(false)}
        />
      )}
    </>
  );
}

type Choice = { source: DamagedWorldSource; ref: string; label: string; detail: string };

function DamagedWorldRestoreDialog({
  world,
  title,
  actions,
  locale,
  onClose,
  onRestored,
}: {
  world: WorldInfo;
  title: string;
  actions: DamagedWorldActions;
  locale: string;
  onClose: () => void;
  onRestored: () => void;
}) {
  const { t } = useI18n();
  const [sources, setSources] = useState<DamagedWorldSources | null>(null);
  const [loadError, setLoadError] = useState("");
  const [restoreError, setRestoreError] = useState("");
  const [running, setRunning] = useState(false);
  // One key per chosen state: a repeat after a lost answer gets the same answer (T-436).
  const keys = useRef(new Map<string, string>());
  useEffect(() => {
    let current = true;
    actions.sources(world.id).then(
      (found) => current && setSources(found),
      (error: unknown) => current && setLoadError(message(error)),
    );
    return () => {
      current = false;
    };
  }, [actions, world.id]);
  const date = (value: string) => {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? value : new Date(parsed).toLocaleString(locale);
  };
  const restore = async (choice: Choice) => {
    const id = `${choice.source}:${choice.ref}`;
    const key = keys.current.get(id) ?? actions.requestKey();
    keys.current.set(id, key);
    setRunning(true);
    setRestoreError("");
    try {
      await actions.restore(world.id, choice.source, choice.ref, key);
      onRestored();
    } catch (error) {
      setRestoreError(message(error));
    } finally {
      setRunning(false);
    }
  };
  const groups: Array<{ heading: string; choices: Choice[] }> = sources
    ? [
        {
          heading: t("damagedWorldVersions"),
          choices: sources.versions.map((entry) => ({
            source: "version",
            ref: entry.id,
            // An automatic version's stored name carries the server's wall clock, so the
            // dialog names it from `created`, which carries the offset (F-R2-2-1).
            label:
              entry.kind === "automatic"
                ? t("automaticBackupName", { date: date(entry.created) })
                : entry.message || date(entry.created),
            detail: date(entry.created),
          })),
        },
        {
          heading: t("damagedWorldLocalBackups"),
          choices: sources.local.map((entry) => ({
            source: "local",
            ref: entry.name,
            label: date(entry.created),
            detail: "",
          })),
        },
        ...(sources.remote
          ? [
              {
                heading: t("damagedWorldBackupServer"),
                choices: sources.remote.snapshots.map((entry) => ({
                  source: "server" as const,
                  ref: entry.id,
                  label: date(entry.created),
                  detail: entry.title,
                })),
              },
            ]
          : []),
      ]
    : [];
  // An unreadable history is no proof that there is no state (F-49612601438-8).
  const nothing =
    sources?.historyAvailable !== false && groups.every((group) => group.choices.length === 0);
  return (
    <Dialog
      title={t("damagedWorldRestoreTitle").replace("{title}", title)}
      closeLabel={t("closeDialog")}
      closeDisabled={running}
      onClose={onClose}
      size="wide"
      className="damaged-world-restore"
    >
      <p>{t("damagedWorldRestoreIntro")}</p>
      {restoreError && (
        <Alert tone="danger" role="alert">
          {restoreError}
        </Alert>
      )}
      {!sources && !loadError && <p role="status">{t("damagedWorldLoading")}</p>}
      {loadError && (
        <Alert tone="danger" role="alert">
          {loadError}
        </Alert>
      )}
      {sources && nothing && <p role="status">{t("damagedWorldNothing")}</p>}
      {sources?.historyAvailable === false && (
        <p role="status">{t("damagedWorldVersionsUnreadable")}</p>
      )}
      {groups.map(
        (group) =>
          group.choices.length > 0 && (
            <section
              key={group.heading}
              className="damaged-world-sources"
              aria-label={group.heading}
            >
              <h3>{group.heading}</h3>
              <ul className="damaged-world-sources__list">
                {group.choices.map((choice) => (
                  <li key={`${choice.source}:${choice.ref}`}>
                    <SelectableRow
                      density="regular"
                      label={`${group.heading}: ${choice.label} – ${t("restoreWorld")}`}
                      title={choice.label}
                      metadata={
                        choice.detail && choice.detail !== choice.label ? choice.detail : undefined
                      }
                      indicator={
                        <span className="damaged-world-sources__action">
                          {t("restoreWorld")}
                          <RotateCcw />
                        </span>
                      }
                      indicatorVisibility="always"
                      disabled={running}
                      onSelect={() => void restore(choice)}
                    />
                  </li>
                ))}
              </ul>
            </section>
          ),
      )}
      {sources?.remote && !sources.remote.available && (
        <p role="status">{t("damagedWorldServerSignIn")}</p>
      )}
    </Dialog>
  );
}
