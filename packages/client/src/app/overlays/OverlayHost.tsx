import { Suspense, useEffect, useMemo } from "react";
import { ConfirmDialog } from "../../design";
import { useI18n } from "../../i18n";
import {
  applyAssistantProposalsWithResult,
  loadAssistantDrawer,
  openJob,
  readAssistantHistory,
} from "../../modules/assistant";
import type { GardenState } from "../../modules/garden";
import { loadVersionsDialog } from "../../modules/history";
import {
  isChapterInBook,
  loadWritingGoalsDialog,
  type Manuscript,
  orderedChapters,
  replaceEntityMentions,
} from "../../modules/manuscript";
import { loadSearchDialog } from "../../modules/search";
import type { FigureState } from "../../modules/story-world";
import type { StoryboardState } from "../../modules/storyboard";
import type { OutcomeTracking } from "../../platform";
import type { Workspace, WorkspaceTarget } from "../../shared";
import { GardenDialog } from "../garden/gardenParts";
import { missingAssistant, missingDialog } from "./MissingPart";
import { OverlayWaiting } from "./OverlayWaiting";
import { preloadable } from "./preloadable";
import type { Overlay, VersionsRequest } from "./useOverlayController";

const AssistantDrawer = preloadable(loadAssistantDrawer, missingAssistant);
const SearchDialog = preloadable(loadSearchDialog, missingDialog("search"));
const VersionsDialog = preloadable(loadVersionsDialog, missingDialog("versionsAndBackups"));
const WritingGoalsDialog = preloadable(loadWritingGoalsDialog, missingDialog("writingGoals"));

export type PendingEntityRename = {
  id: string;
  from: string;
  to: string;
};

/**
 * Whether the opened world left a job running (T-421). The drawer is mounted closed for it then,
 * so the conversation takes the job up again without the assistant being opened. Not before the
 * page knows whose conversations these are (null).
 */
function useOpenAssistantJob(accountSub: string | null | undefined, worldId: string): boolean {
  return useMemo(
    () => accountSub !== null && openJob(readAssistantHistory(accountSub, worldId)) !== undefined,
    [accountSub, worldId],
  );
}

/**
 * Loads the dialogs ahead once the page is at rest. Not without a connection, where it can only
 * fail (F-204s17-3).
 */
function usePreloadedDialogs() {
  useEffect(() => {
    const preload = () => {
      if (!navigator.onLine) return;
      for (const dialog of [SearchDialog, VersionsDialog, WritingGoalsDialog])
        dialog.preload().catch(() => {});
    };
    if (typeof requestIdleCallback === "function") {
      const idle = requestIdleCallback(preload, { timeout: 5000 });
      return () => cancelIdleCallback(idle);
    }
    const timer = window.setTimeout(preload, 2000);
    return () => window.clearTimeout(timer);
  }, []);
}

export function OverlayHost({
  overlay,
  versions,
  onCloseOverlay,
  assistantOpen,
  assistantEverOpened,
  onCloseAssistant,
  worldId,
  accountSub,
  manuscript,
  currentChapterId,
  figures,
  storyboards,
  onAssistantFiguresChange,
  onShowFigures,
  onNavigate,
  onWorkspace,
  onTarget,
  onCommand,
  flushAll,
  onDocumentsReplaced,
  outcome,
  syncAvailable = false,
  versionsAvailable = true,
  pendingRename,
  onManuscriptReplace,
  onManuscriptUpdate,
  today,
  garden,
  onChangeGardenMinimum,
  onCloseRename,
  onShowSetAside,
  onOpenChapterTrash,
}: {
  overlay: Overlay;
  versions: VersionsRequest;
  onCloseOverlay: () => void;
  assistantOpen: boolean;
  assistantEverOpened: boolean;
  onCloseAssistant: () => void;
  worldId: string;
  /**
   * The signed-in account on a shared server; binds the assistant history to it (S269-6).
   * Undefined where there are no accounts, null while that is not known.
   */
  accountSub?: string | null;
  manuscript: Manuscript;
  currentChapterId: string;
  figures: FigureState;
  storyboards: StoryboardState;
  onAssistantFiguresChange: (
    figures: FigureState,
    options: { separateHistoryStep: boolean },
  ) => void;
  onShowFigures: () => void;
  onNavigate: (target: WorkspaceTarget) => void;
  onWorkspace: (workspace: Workspace) => void;
  onTarget: (target: WorkspaceTarget) => void;
  onCommand: (command: string) => void;
  flushAll: () => Promise<void>;
  onDocumentsReplaced: () => void;
  /** What is known after a restore or sync without a confirmation (T-447). */
  outcome?: OutcomeTracking;
  /** Whether this server syncs with other devices (D-61): the sync tab and its command. */
  syncAvailable?: boolean;
  /** False while the open world is an example preview: the palette offers no versions. */
  versionsAvailable?: boolean;
  pendingRename: PendingEntityRename | null;
  onManuscriptReplace: (next: (manuscript: Manuscript) => Manuscript) => void;
  /** Changes the author makes in a dialog; the text of the editor is not among them. */
  onManuscriptUpdate: (next: (manuscript: Manuscript) => Manuscript) => void;
  today: string;
  garden: GardenState;
  onChangeGardenMinimum: () => void;
  onCloseRename: () => void;
  onShowSetAside: () => void;
  onOpenChapterTrash: () => void;
}) {
  const { t } = useI18n();
  usePreloadedDialogs();
  const openAssistantJob = useOpenAssistantJob(accountSub, worldId);
  // Each has a boundary of its own: the one around the application would hide the workspace while
  // a dialog loads, and the element the focus came from with it.
  return (
    <>
      {(assistantEverOpened || openAssistantJob) && (
        <Suspense fallback={null}>
          <AssistantDrawer
            worldId={worldId}
            accountSub={accountSub}
            figures={figures}
            chapters={orderedChapters(manuscript)}
            chapterStatuses={
              new Map([
                ...manuscript.chapters
                  .filter((chapter) => !isChapterInBook(chapter))
                  .map((chapter) => [chapter.id, "set_aside" as const] as const),
                ...(manuscript.trash ?? []).map(
                  (entry) => [entry.chapter.id, "deleted" as const] as const,
                ),
              ])
            }
            currentChapterId={currentChapterId}
            open={assistantOpen}
            onClose={onCloseAssistant}
            onApply={(proposals, shown) => {
              const result = applyAssistantProposalsWithResult(figures, proposals, t, shown);
              // Nothing changed is no step to undo, and it would drop what can be redone. A
              // proposal left partly open may have changed something all the same.
              // A step of its own: undoing one accept leaves the one before it and what was typed.
              if (result.changed)
                onAssistantFiguresChange(result.state, { separateHistoryStep: true });
              if (result.changed || result.appliedIndices.length) onShowFigures();
              return result;
            }}
            onNavigate={onNavigate}
            onBeforeSend={flushAll}
          />
        </Suspense>
      )}
      {overlay === "palette" && (
        <Suspense fallback={<OverlayWaiting onClose={onCloseOverlay} />}>
          <SearchDialog
            manuscript={manuscript}
            figures={figures}
            storyboards={storyboards}
            onClose={onCloseOverlay}
            onWorkspace={onWorkspace}
            onSelect={onTarget}
            onCommand={onCommand}
            onShowSetAside={onShowSetAside}
            onOpenChapterTrash={onOpenChapterTrash}
            syncAvailable={syncAvailable}
            versionsAvailable={versionsAvailable}
          />
        </Suspense>
      )}
      {overlay === "versions" && (
        <Suspense fallback={<OverlayWaiting onClose={onCloseOverlay} />}>
          <VersionsDialog
            key={versions.id}
            tab={versions.tab}
            focusNote={versions.focusNote}
            onClose={onCloseOverlay}
            flush={flushAll}
            manuscript={manuscript}
            onDocumentsReplaced={onDocumentsReplaced}
            outcome={outcome}
            syncAvailable={syncAvailable}
          />
        </Suspense>
      )}
      {overlay === "garden" && (
        <Suspense fallback={<OverlayWaiting onClose={onCloseOverlay} />}>
          <GardenDialog
            {...garden}
            onClose={onCloseOverlay}
            onChangeMinimum={onChangeGardenMinimum}
          />
        </Suspense>
      )}
      {(overlay === "goals" || overlay === "gardenMinimum") && (
        <Suspense fallback={<OverlayWaiting onClose={onCloseOverlay} />}>
          <WritingGoalsDialog
            manuscript={manuscript}
            today={today}
            focus={overlay === "gardenMinimum" ? "gardenMinimum" : undefined}
            onUpdate={onManuscriptUpdate}
            onClose={onCloseOverlay}
          />
        </Suspense>
      )}
      {pendingRename && (
        <ConfirmDialog
          title={t("updateEntityMentions")}
          description={t("updateEntityMentionsDescription", {
            from: pendingRename.from,
            to: pendingRename.to,
          })}
          closeLabel={t("closeDialog")}
          cancelLabel={t("cancel")}
          confirmLabel={t("updateMentions")}
          onConfirm={() => {
            onManuscriptReplace((current) =>
              replaceEntityMentions(current, pendingRename.id, pendingRename.to),
            );
            onCloseRename();
          }}
          onClose={onCloseRename}
        />
      )}
    </>
  );
}
