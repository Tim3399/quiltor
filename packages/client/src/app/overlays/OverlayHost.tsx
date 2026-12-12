import { lazy, Suspense, useMemo } from "react";
import { ConfirmDialog } from "../../design";
import { useI18n } from "../../i18n";
import {
  applyAssistantProposalsWithResult,
  loadAssistantDrawer,
  openJob,
  readAssistantHistory,
} from "../../modules/assistant";
import { loadVersionsDialog } from "../../modules/history";
import {
  isChapterInBook,
  type Manuscript,
  orderedChapters,
  replaceEntityMentions,
} from "../../modules/manuscript";
import { loadSearchDialog } from "../../modules/search";
import type { FigureState } from "../../modules/story-world";
import type { StoryboardState } from "../../modules/storyboard";
import type { OutcomeTracking } from "../../platform";
import type { Workspace, WorkspaceTarget } from "../../shared";
import { useInstanceCapabilities } from "../../shared/capabilities";
import type { Overlay, VersionsRequest } from "./useOverlayController";

const AssistantDrawer = lazy(loadAssistantDrawer);
const SearchDialog = lazy(loadSearchDialog);
const VersionsDialog = lazy(loadVersionsDialog);

export type PendingEntityRename = {
  id: string;
  from: string;
  to: string;
};

/**
 * Whether the opened world left a job running (T-421). The drawer is mounted closed for it then,
 * so the conversation takes the job up again without the assistant being opened. Not before the
 * account is known where one signs in (`signOut`): the history is the account's, and the drawer
 * reads it once, when it mounts.
 */
function useOpenAssistantJob(accountSub: string | undefined, worldId: string): boolean {
  const instance = useInstanceCapabilities();
  const ready = instance !== null && (!instance.signOut || accountSub !== undefined);
  return useMemo(
    () => ready && openJob(readAssistantHistory(accountSub, worldId)) !== undefined,
    [ready, accountSub, worldId],
  );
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
  /** The signed-in account on a shared server; binds the assistant history to it (S269-6). */
  accountSub?: string;
  manuscript: Manuscript;
  currentChapterId: string;
  figures: FigureState;
  storyboards: StoryboardState;
  onAssistantFiguresChange: (figures: FigureState) => void;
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
  onCloseRename: () => void;
  onShowSetAside: () => void;
  onOpenChapterTrash: () => void;
}) {
  const { t } = useI18n();
  const openAssistantJob = useOpenAssistantJob(accountSub, worldId);
  return (
    <>
      {(assistantEverOpened || openAssistantJob) && (
        // Its own boundary: loading the closed drawer must not blank the workspace meanwhile.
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
            onApply={(proposals) => {
              const result = applyAssistantProposalsWithResult(figures, proposals, t);
              if (result.appliedIndices.length) {
                onAssistantFiguresChange(result.state);
                onShowFigures();
              }
              return result;
            }}
            onNavigate={onNavigate}
            onBeforeSend={flushAll}
          />
        </Suspense>
      )}
      {overlay === "palette" && (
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
      )}
      {overlay === "versions" && (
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
      )}
      {pendingRename && (
        <ConfirmDialog
          title={t("updateEntityMentions")}
          description={t("updateEntityMentionsDescription")
            .replace("{from}", pendingRename.from)
            .replace("{to}", pendingRename.to)}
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
