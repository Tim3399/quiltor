import { BookOpen, ChevronRight, CircleHelp, Pencil, Plus, Trash2, Upload } from "lucide-react";
import { type ReactNode, useState } from "react";
import { BrandMark } from "../../../config/BrandMark";
import { PRODUCT_NAME } from "../../../config/branding";
import {
  Alert,
  Button,
  ConfirmDialog,
  DropdownMenu,
  IconButton,
  IRREVERSIBLE_HOLD_MS,
  MenuItem,
  ScrollArea,
  SegmentedControl,
  SelectionCard,
  TextField,
} from "../../../design";
import { availableLocales, useI18n } from "../../../i18n";
import type { ThemePreference } from "../../../shared";
import { ManuscriptImportDialog } from "../../manuscript-import";
import { ProjectImportDialog } from "../../project-transfer";
import type { WorldInfo } from "../model";
import { type DamagedWorldActions, DamagedWorldEntry } from "./DamagedWorldEntry";
import {
  ImportChoiceDialog,
  type TrashedWorld,
  WorldCreateSheet,
  WorldTrashSheet,
} from "./WorldGateSheets";
import { WorldRenameDialog } from "./WorldRenameDialog";
import "./WorldGate.css";

export function WorldGate({
  compact = false,
  worlds,
  onOpen,
  onOpenExample,
  onCreate,
  onDelete,
  onRename,
  trash,
  trashError,
  onLoadTrash,
  onRestore,
  onPurge,
  onProjectImported,
  theme,
  onTheme,
  error,
  syncAvailable = false,
  damagedWorld,
  notice,
}: {
  compact?: boolean;
  worlds: WorldInfo[];
  onOpen: (id: string) => Promise<void>;
  /** Opens a fresh preview of the example world in the interface language (D-127). */
  onOpenExample?: (lang: string) => Promise<void>;
  onCreate: (title: string, backupUrl: string) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  /** Rejects when the server refuses the title; the dialog says why. */
  onRename?: (id: string, title: string) => Promise<void>;
  trash?: TrashedWorld[] | null;
  trashError?: string;
  onLoadTrash?: () => Promise<void>;
  /** Resolves with `purgeInterrupted` when the restore took a begun permanent removal back. */
  onRestore?: (id: string) => Promise<{ purgeInterrupted: boolean } | undefined>;
  /** `deletedAt`: the trash entry meant, so a late request leaves a newer one alone (D-410). */
  onPurge?: (id: string, deletedAt?: string) => Promise<void>;
  onProjectImported?: (world: WorldInfo) => Promise<void>;
  theme: ThemePreference;
  onTheme: (theme: ThemePreference) => void;
  error?: string;
  /** Offers the sync address field; a hosted server has no device sync (D-61). */
  syncAvailable?: boolean;
  /** The way back to a world whose file cannot be read (T-439-2). */
  damagedWorld?: DamagedWorldActions;
  notice?: ReactNode;
}) {
  const [title, setTitle] = useState(""),
    [backupUrl, setBackupUrl] = useState(""),
    [busy, setBusy] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<WorldInfo | null>(null);
  const [renameTarget, setRenameTarget] = useState<WorldInfo | null>(null);
  const [purgeTarget, setPurgeTarget] = useState<(WorldInfo & { deletedAt?: string }) | null>(null);
  const [recentlyDeleted, setRecentlyDeleted] = useState<WorldInfo | null>(null);
  const [restoredAfterPurgeBegan, setRestoredAfterPurgeBegan] = useState(false);
  const [damagedRestored, setDamagedRestored] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [trashOpen, setTrashOpen] = useState(false);
  const [importChoiceOpen, setImportChoiceOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [manuscriptImportOpen, setManuscriptImportOpen] = useState(false);
  const [worldQuery, setWorldQuery] = useState("");
  const [helpOpen, setHelpOpen] = useState(false);
  const { locale, setLocale, t } = useI18n();
  // On a phone the title needs the room of the mark (T-655).
  const mark = compact ? undefined : <BookOpen />;
  const normalizedQuery = worldQuery.trim().toLocaleLowerCase(locale);
  const visibleWorlds = normalizedQuery
    ? worlds.filter((world) => world.title.toLocaleLowerCase(locale).includes(normalizedQuery))
    : worlds;
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await action();
      return true;
    } catch {
      return false;
    } finally {
      setBusy(false);
    }
  };
  // Restoring, from the undo notice or the trash: the one answer that says the permanent
  // removal had begun shows the notice, until the author leaves the list (T-435).
  const restore = async (id: string) => {
    let begun = false;
    const restored = await run(async () => {
      begun = (await onRestore?.(id))?.purgeInterrupted === true;
    });
    if (restored && begun) setRestoredAfterPurgeBegan(true);
    if (restored && recentlyDeleted?.id === id) setRecentlyDeleted(null);
    return restored;
  };
  return (
    <ScrollArea as="main" axis="y" surface="canvas" className="world-gate">
      <section>
        <div className="gate-preferences">
          <SegmentedControl
            label={t("themeChoice")}
            value={theme}
            onChange={onTheme}
            options={[
              { value: "system", label: t("themeSystem") },
              { value: "light", label: t("themeLight") },
              { value: "dark", label: t("themeDark") },
            ]}
          />
          <SegmentedControl
            label={t("languageChoice")}
            value={locale}
            onChange={setLocale}
            options={availableLocales.map((candidate) => ({
              value: candidate.locale,
              label: candidate.name,
            }))}
          />
          {onOpenExample && (
            <DropdownMenu
              label={t("help")}
              open={helpOpen}
              onOpenChange={setHelpOpen}
              renderTrigger={({ ref, ...triggerProps }) => (
                <IconButton
                  {...triggerProps}
                  ref={ref}
                  className="world-help"
                  label={t("help")}
                  title={t("help")}
                  icon={<CircleHelp />}
                  appearance="ghost"
                  size="regular"
                />
              )}
            >
              <MenuItem
                icon={<BookOpen />}
                label={t("openExampleWorld")}
                onSelect={() => void run(() => onOpenExample(locale))}
              />
            </DropdownMenu>
          )}
        </div>
        <header>
          <span className="world-mark" aria-hidden="true">
            <BrandMark />
          </span>
          <div>
            <small>
              {PRODUCT_NAME} · {t("authorWorkshop")}
            </small>
            <h1>{t("openWorld")}</h1>
            <p>{t("worldIntro")}</p>
          </div>
        </header>
        {error && (
          <Alert className="world-gate-error" tone="danger">
            {error}
          </Alert>
        )}
        {notice}
        {damagedRestored && (
          <Alert className="world-trash-undo" tone="success" role="status">
            {t("damagedWorldRestored")}
          </Alert>
        )}
        {restoredAfterPurgeBegan && (
          <Alert className="world-trash-undo" tone="info" role="status">
            {t("worldRestoredAfterPurgeBegan")}
          </Alert>
        )}
        {recentlyDeleted && onRestore && (
          <Alert
            className="world-trash-undo"
            tone="info"
            action={
              <Button
                disabled={busy}
                onClick={() => {
                  void restore(recentlyDeleted.id);
                }}
              >
                {t("undoTrash")}
              </Button>
            }
          >
            {t("worldMovedToTrash", { title: recentlyDeleted.title })}
          </Alert>
        )}
        <div className="world-list-panel" data-long={worlds.length > 8 || undefined}>
          <header>
            <h2>{t("existingWorlds")}</h2>
            <div className="world-list-actions">
              {onProjectImported && (
                <Button
                  icon={<Upload />}
                  labelOverflow={compact ? "wrap" : undefined}
                  onClick={() => setImportChoiceOpen(true)}
                >
                  {t("importChoiceButton")}
                </Button>
              )}
              {onLoadTrash && onRestore && onPurge && (
                <Button
                  icon={<Trash2 />}
                  labelOverflow={compact ? "wrap" : undefined}
                  onClick={() => {
                    setTrashOpen(true);
                    void onLoadTrash();
                  }}
                >
                  {t("trash")}
                </Button>
              )}
              <Button
                appearance="primary"
                icon={<Plus />}
                labelOverflow={compact ? "wrap" : undefined}
                onClick={() => setCreateOpen(true)}
              >
                {t("newWorld")}
              </Button>
            </div>
          </header>
          {worlds.length > 8 && (
            <TextField
              id="world-search"
              fieldClassName="world-filter"
              type="search"
              label={t("search")}
              placeholder={t("searchTerm")}
              value={worldQuery}
              onChange={(event) => setWorldQuery(event.target.value)}
            />
          )}
          <ScrollArea
            as="ul"
            axis="y"
            surface="panel"
            className="world-list"
            data-long={worlds.length > 8 || undefined}
          >
            {visibleWorlds.map((world) => (
              <li key={world.id}>
                {world.damaged && damagedWorld ? (
                  <DamagedWorldEntry
                    world={world}
                    busy={busy}
                    actions={damagedWorld}
                    onRestored={() => setDamagedRestored(true)}
                  />
                ) : world.held ? (
                  // Another program holds its file (T-522): opening may work by now, and nothing
                  // that would replace or remove the world is offered.
                  <SelectionCard
                    dashed={world.origin === "example"}
                    label={`${world.title || t("untitledWorld")} – ${t("heldWorldLabel")} – ${t("openWorld")}`}
                    title={world.title || t("untitledWorld")}
                    description={t("heldWorldLabel")}
                    descriptionLayout="wrap"
                    leading={mark}
                    indicator={<ChevronRight />}
                    disabled={busy}
                    onSelect={() => void run(() => onOpen(world.id))}
                  />
                ) : (
                  <SelectionCard
                    dashed={world.origin === "example"}
                    label={
                      world.origin === "example"
                        ? `${world.title} – ${t("exampleWorldLabel")} – ${t("openWorld")}`
                        : `${world.title} – ${t("openWorld")}`
                    }
                    title={world.title}
                    description={`${world.origin === "example" ? `${t("exampleWorldLabel")} · ` : ""}${t(
                      "lastChanged",
                    )} ${new Date(world.updated).toLocaleDateString(locale)}`}
                    // The date is information, not decoration: at 360px with a two-digit day and
                    // month it no longer fits one line beside the 10px the list keeps for its
                    // scrollbar, and an ellipsis cut it to "1.12..." (T-444). It breaks instead.
                    descriptionLayout="wrap"
                    leading={mark}
                    indicator={<ChevronRight />}
                    disabled={busy}
                    onSelect={() => void run(() => onOpen(world.id))}
                    actionsLabel={`${world.title} – ${t("menuActions")}`}
                    actions={
                      <>
                        {onRename && (
                          <IconButton
                            disabled={busy}
                            size="regular"
                            label={`${world.title} – ${t("renameWorld")}`}
                            icon={<Pencil />}
                            title={t("renameWorld")}
                            onClick={() => setRenameTarget(world)}
                          />
                        )}
                        <IconButton
                          disabled={busy}
                          tone="danger"
                          size="regular"
                          label={`${world.title} – ${t("deleteWorld")}`}
                          icon={<Trash2 />}
                          title={t("deleteWorld")}
                          onClick={() => setDeleteTarget(world)}
                        />
                      </>
                    }
                  />
                )}
              </li>
            ))}
            {!worlds.length && (
              <li className="world-list-empty">
                <p>{t("noWorld")}</p>
                {onOpenExample && (
                  <>
                    <Button
                      className="world-example-open"
                      icon={<BookOpen />}
                      disabled={busy}
                      onClick={() => void run(() => onOpenExample(locale))}
                    >
                      {t("openExampleWorld")}
                    </Button>
                    <p className="world-example-hint">{t("exampleWorldHint")}</p>
                  </>
                )}
              </li>
            )}
            {Boolean(worlds.length && !visibleWorlds.length) && (
              <li className="world-list-empty" role="status">
                {t("writingNoResults")}
              </li>
            )}
          </ScrollArea>
        </div>
      </section>
      {createOpen && (
        <WorldCreateSheet
          title={title}
          onTitle={setTitle}
          backupUrl={syncAvailable ? { value: backupUrl, onChange: setBackupUrl } : undefined}
          busy={busy}
          onCreate={() =>
            void run(async () => {
              await onCreate(title.trim(), syncAvailable ? backupUrl.trim() : "");
              setCreateOpen(false);
            })
          }
          onClose={() => setCreateOpen(false)}
        />
      )}
      {importChoiceOpen && onProjectImported && (
        <ImportChoiceDialog
          onManuscript={() => {
            setImportChoiceOpen(false);
            setManuscriptImportOpen(true);
          }}
          onProject={() => {
            setImportChoiceOpen(false);
            setImportOpen(true);
          }}
          onClose={() => setImportChoiceOpen(false)}
        />
      )}
      {importOpen && onProjectImported && (
        <ProjectImportDialog onImported={onProjectImported} onClose={() => setImportOpen(false)} />
      )}
      {manuscriptImportOpen && onProjectImported && (
        <ManuscriptImportDialog
          onImported={onProjectImported}
          onClose={() => setManuscriptImportOpen(false)}
        />
      )}
      {trashOpen && onLoadTrash && onRestore && onPurge && (
        <WorldTrashSheet
          trash={trash}
          error={trashError}
          busy={busy}
          onRetry={() => void run(onLoadTrash)}
          onRestore={(world) => void restore(world.id)}
          onPurge={setPurgeTarget}
          onClose={() => setTrashOpen(false)}
        />
      )}
      {renameTarget && onRename && (
        <WorldRenameDialog
          world={renameTarget}
          onRename={onRename}
          onClose={() => setRenameTarget(null)}
        />
      )}
      {deleteTarget && (
        <ConfirmDialog
          title={t("deleteWorldTitle")}
          description={t("deleteWorldDescription", { title: deleteTarget.title })}
          closeLabel={t("closeDialog")}
          cancelLabel={t("cancel")}
          confirmLabel={t("moveWorldToTrash")}
          onConfirm={() => {
            const target = deleteTarget;
            void run(() => onDelete(target.id)).then((deleted) => {
              if (deleted) setRecentlyDeleted(target);
            });
          }}
          onClose={() => setDeleteTarget(null)}
        />
      )}
      {purgeTarget && onPurge && (
        <ConfirmDialog
          title={t("purgeWorldTitle")}
          description={t("purgeWorldDescription", { title: purgeTarget.title })}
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
            const target = purgeTarget;
            void run(() => onPurge(target.id, target.deletedAt)).then((purged) => {
              if (purged && recentlyDeleted?.id === target.id) setRecentlyDeleted(null);
            });
          }}
          onClose={() => setPurgeTarget(null)}
        />
      )}
    </ScrollArea>
  );
}
