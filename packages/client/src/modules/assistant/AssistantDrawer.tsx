import { BookOpenCheck, Plus, Sparkles, X } from "lucide-react";
import { useEffect, useLayoutEffect, useId, useRef, useState } from "react";
import { Button, ConfirmDialog, IconButton, ListboxSelect, Sheet, SidePanel } from "../../design";
import { useI18n } from "../../i18n";
import type { WorkspaceTarget } from "../../shared";
import { useInstanceCapabilities, useUserCapabilities } from "../../shared/capabilities";
import { type Chapter, isChapterInBook } from "../manuscript";
import type { FigureState } from "../story-world";
import { AssistantComposer } from "./AssistantComposer";
import { AssistantConversation } from "./AssistantConversation";
import { AssistantProposalEditor } from "./AssistantProposalEditor";
import { AssistantStatusPanel } from "./AssistantStatusPanel";
import { assistantState } from "./assistantState";
import { useEngineChoice } from "./engines/useEngineChoice";
import { useEngineLabels, useEngineLabelsKnown } from "./engines/useEngineLabels";
import { useEngineDownloading, useEngineUnready } from "./engines/useEngineWaiting";
import { gpuOccasion } from "./engines/webllm/gpuPage";
import type { AssistantProposal } from "./model";
import type { AssistantProposalApplyResult } from "./proposals";
import { useAssistantAvailability } from "./useAssistantAvailability";
import { useAssistantConversation } from "./useAssistantConversation";
import { useAssistantUsage } from "./useAssistantUsage";
import "./AssistantDrawer.css";

export function AssistantDrawer({
  worldId,
  accountSub,
  figures,
  chapters,
  chapterStatuses,
  currentChapterId,
  open,
  onApply,
  onNavigate,
  onBeforeSend,
  onClose,
}: {
  worldId: string;
  /** Whose the history is; undefined without accounts, null while not known (S269-6). */
  accountSub?: string | null;
  figures: FigureState;
  chapters: Chapter[];
  chapterStatuses?: ReadonlyMap<string, "set_aside" | "deleted">;
  currentChapterId: string;
  open: boolean;
  onApply: (proposals: AssistantProposal[]) => AssistantProposalApplyResult;
  onNavigate: (target: WorkspaceTarget) => void;
  onBeforeSend: () => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const installProgressId = useId();
  const batchProgressId = useId();
  const [draft, setDraft] = useState("");
  const [confirmNewChat, setConfirmNewChat] = useState(false);
  const [forcedChapterIds, setForcedChapterIds] = useState<string[]>([]);
  const [chapterPickerOpen, setChapterPickerOpen] = useState(false);
  const [extractionScope, setExtractionScope] = useState<"current" | "selected" | "all">("current");
  // Held here rather than in the proposal list: a compact/regular switch remounts `content`.
  const [proposalEdit, setProposalEdit] = useState<{
    entryId: string;
    index: number;
    draft: AssistantProposal;
  } | null>(null);
  const [compact, setCompact] = useState(
    () => typeof matchMedia === "function" && matchMedia("(max-width: 719px)").matches,
  );
  const endRef = useRef<HTMLDivElement>(null);
  const chapterPickerRef = useRef<HTMLButtonElement>(null);
  const { status, installState, checkStatus, startInstall } = useAssistantAvailability(open);
  // One choice for the drawer and its status panel, so a switch of engine re-renders both.
  const engineChoice = useEngineChoice(status?.premium !== false);
  const engineLabels = useEngineLabels();
  const engineLabelsKnown = useEngineLabelsKnown();
  const serverAi = useUserCapabilities().serverAi ?? status?.premium !== false;
  const unready = useEngineUnready(engineChoice.slot);
  const downloading = useEngineDownloading(engineChoice.slot);
  const instance = useInstanceCapabilities();
  // The one reading of what the assistant can do; the veil, the locks, the texts and the focus
  // follow it (D-824).
  const state = assistantState({
    engine: engineChoice.engine,
    available: engineChoice.available,
    unsendable: engineChoice.unsendable,
    browserUnsupported: engineChoice.browserUnsupported,
    probing: engineChoice.probing,
    status,
    serverAi,
    modelUnready: unready,
    downloading,
    installing: Boolean(installState?.running),
    operatorInstalls: instance?.assistantInstall === false,
  });
  const sendLocked = state !== "ready";
  const {
    entries,
    sending,
    jobWait,
    batchProgress,
    send,
    cancel,
    apply,
    dismiss,
    edit,
    classifyClaim,
    chooseCandidate,
    clear,
  } = useAssistantConversation({
    worldId,
    accountSub,
    forcedChapterIds,
    onApply,
    onBeforeSend,
    t,
  });

  // Without anything that could answer yet, the area below the status is veiled and takes no
  // input; the status above says what to do next (T-288). A running job keeps everything.
  const locked = !sending && (state === "working" || state === "step");
  const nextStepRef = useRef<HTMLDivElement>(null);
  // Opening it is one occasion to take the focus; the first thing she does ends it.
  const opening = useRef(false);
  useLayoutEffect(() => {
    if (!open) return;
    opening.current = true;
    const acted = () => {
      opening.current = false;
    };
    document.addEventListener("pointerdown", acted, true);
    document.addEventListener("keydown", acted, true);
    return () => {
      document.removeEventListener("pointerdown", acted, true);
      document.removeEventListener("keydown", acted, true);
    };
  }, [open]);
  const editingProposal = proposalEdit !== null;
  const settled = state === "none" || (state === "ready" && engineChoice.engine === "server");
  // A layout effect: what just became inert still has the focus, and its list is still open.
  useLayoutEffect(() => {
    if (!open) return;
    if (!locked) {
      // Not while checking: the answer may still bring the veil.
      if (settled && status) opening.current = false;
      return;
    }
    if (editingProposal) return;
    const take = () => nextStepRef.current?.focus({ preventScroll: true });
    const drawer = nextStepRef.current?.parentElement;
    const stranded =
      (drawer?.contains(document.activeElement) && document.activeElement?.closest("[inert]")) ||
      drawer?.querySelector('[inert] [aria-expanded="true"]');
    if (stranded) {
      take();
      // Again once an open list has closed: on a phone it held the drawer inert until then.
      const again = requestAnimationFrame(take);
      return () => cancelAnimationFrame(again);
    }
    if (!opening.current) return;
    // A frame later: an overlay claims the focus for itself when it opens.
    const frame = requestAnimationFrame(() => {
      const now = document.activeElement;
      // Never out of a text she is writing in: the status answers when it answers.
      const writing =
        now instanceof HTMLElement &&
        (now.isContentEditable || now.matches("input, textarea")) &&
        !nextStepRef.current?.parentElement?.contains(now);
      if (!writing) take();
      opening.current = false;
    });
    return () => cancelAnimationFrame(frame);
  }, [open, locked, status, settled, editingProposal]);

  // The server engine's usage; unmetered for a single local owner, who sees nothing (T-584).
  const usage = useAssistantUsage(open, sending);

  // biome-ignore lint/correctness/useExhaustiveDependencies: New entries intentionally trigger scrolling to the ref target.
  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [entries]);

  useEffect(() => {
    if (typeof matchMedia !== "function") return;
    const media = matchMedia("(max-width: 719px)");
    const update = () => setCompact(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  // Opening it is worth asking whether a missing GPU is back (T-448).
  useEffect(() => {
    if (open) gpuOccasion();
  }, [open]);

  // Closing the assistant discards an open chapter picker and, as it did before the edit
  // moved up here, an open proposal edit.
  const [wasOpen, setWasOpen] = useState(open);
  if (wasOpen !== open) {
    setWasOpen(open);
    if (!open) {
      setChapterPickerOpen(false);
      setProposalEdit(null);
    }
  }

  // Its owner closes it: the list stands outside the veiled area and would still take a choice.
  if (locked && chapterPickerOpen) setChapterPickerOpen(false);

  const openChapterPicker = () => {
    setChapterPickerOpen(true);
    chapterPickerRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  };
  const currentChapter = chapters.find((chapter) => chapter.id === currentChapterId);
  const currentScopeLabel = `${t("currentChapterScope")}${
    currentChapter && !isChapterInBook(currentChapter) ? ` · ${t("chapterSetAsideStatus")}` : ""
  }`;

  const sendDraft = () => {
    const question = draft.trim();
    // What cannot be sent now stays in the field.
    if (!question || sending || sendLocked) return;
    setDraft("");
    void send(undefined, undefined, question);
  };

  const updateWorldFromManuscript = () => {
    if (extractionScope === "selected" && !forcedChapterIds.length) {
      openChapterPicker();
      return;
    }
    const chapterIds =
      extractionScope === "all"
        ? []
        : extractionScope === "current"
          ? [currentChapterId]
          : forcedChapterIds;
    void send(
      undefined,
      { mode: "world_extraction", chapterIds },
      t("updateWorldFromManuscriptRequest"),
    );
  };

  // The sheet covers the text on a compact screen: it goes before the editor takes the focus.
  const navigate = (target: WorkspaceTarget) => {
    if (compact && target.passage !== undefined) onClose();
    onNavigate(target);
  };

  const content = (
    <>
      {/* biome-ignore lint/a11y/noInteractiveElementToNoninteractiveRole: a header is not interactive; in the compact sheet it would be a page banner (T-452). */}
      <header role="presentation">
        <div>
          <Sparkles />
          <span>
            <strong>{t("assistant")}</strong>
            <small>
              {/* No engine to name when none can run: hosted, no premium role, no WebGPU. */}
              {/* No engine either while the capabilities load: its name depends on them. */}
              {engineChoice.available.length === 0
                ? t("assistantEngineNone")
                : !engineLabelsKnown
                  ? t("assistantSuggestionsOnly")
                  : t("assistantEngineSuggestionsOnly", {
                      engine: engineLabels[engineChoice.engine],
                    })}
            </small>
          </span>
        </div>
        <div className="assistant-header-actions">
          <IconButton
            label={t("newChat")}
            icon={<Plus />}
            disabled={!entries.length || sending}
            title={t("newChat")}
            onClick={() => setConfirmNewChat(true)}
          />
          <IconButton label={t("closeAssistant")} icon={<X />} onClick={onClose} />
        </div>
      </header>
      <div
        ref={nextStepRef}
        className="assistant-status"
        // Named and focusable only while everything below waits for it.
        {...(locked
          ? {
              role: "group",
              "aria-label": t(state === "working" ? "assistantPreparing" : "assistantNextStep"),
              tabIndex: -1,
            }
          : {})}
      >
        <AssistantStatusPanel
          status={status}
          state={state}
          choice={engineChoice}
          installState={installState}
          installProgressId={installProgressId}
          onRetry={checkStatus}
          onInstall={startInstall}
          usage={usage}
        />
      </div>
      <section
        className={locked ? "assistant-world-update material-veiled" : "assistant-world-update"}
        inert={locked}
        aria-label={t("updateWorldFromManuscript")}
      >
        <div>
          <Button
            className="assistant-world-update-button"
            appearance="secondary"
            icon={<BookOpenCheck />}
            disabled={
              sending ||
              sendLocked ||
              chapters.length === 0 ||
              (extractionScope === "current" && !currentChapterId)
            }
            onClick={updateWorldFromManuscript}
          >
            {t("updateWorldFromManuscript")}
          </Button>
          <ListboxSelect
            label={t("worldUpdateScope")}
            value={extractionScope}
            options={[
              {
                value: "current",
                label: currentScopeLabel,
                disabled: !currentChapterId,
              },
              { value: "selected", label: t("selectedChaptersScope") },
              { value: "all", label: t("allChaptersScope") },
            ]}
            onChange={setExtractionScope}
          />
        </div>
        <small>
          {t("updateWorldFromManuscriptHint", {
            scope:
              extractionScope === "current"
                ? currentScopeLabel
                : t(extractionScope === "selected" ? "selectedChaptersScope" : "allChaptersScope"),
          })}
        </small>
      </section>
      <AssistantConversation
        locked={locked}
        entries={entries}
        sending={sending}
        unsendable={sendLocked}
        jobWait={jobWait}
        batchProgress={batchProgress}
        batchProgressId={batchProgressId}
        figures={figures}
        chapterStatuses={chapterStatuses}
        endRef={endRef}
        onDraftChange={setDraft}
        onRetry={(entryId) => void send(entryId)}
        onResume={(entryId) => void send(entryId, { resume: true })}
        onSendExplicit={(question) => void send(undefined, undefined, question)}
        onRunBatch={(entryId) => void send(entryId, { batch: true })}
        onOpenChapterPicker={openChapterPicker}
        onNavigate={navigate}
        onApply={apply}
        onDismiss={dismiss}
        onStartEdit={(entryId, index, proposal) =>
          setProposalEdit({ entryId, index, draft: structuredClone(proposal) })
        }
        onClassifyClaim={classifyClaim}
        onChooseCandidate={chooseCandidate}
      />
      {proposalEdit && entries.some((entry) => entry.id === proposalEdit.entryId) && (
        <AssistantProposalEditor
          draft={proposalEdit.draft}
          figures={figures}
          insideSheet={compact}
          onDraftChange={(draft) => setProposalEdit((current) => current && { ...current, draft })}
          onSave={(proposal) => edit(proposalEdit.entryId, proposalEdit.index, proposal)}
          onClose={() => setProposalEdit(null)}
        />
      )}
      <AssistantComposer
        locked={locked}
        chapters={chapters}
        forcedChapterIds={forcedChapterIds}
        onForcedChapterIdsChange={setForcedChapterIds}
        chapterPickerRef={chapterPickerRef}
        chapterPickerOpen={chapterPickerOpen}
        onChapterPickerOpenChange={setChapterPickerOpen}
        draft={draft}
        onDraftChange={setDraft}
        sending={sending}
        unavailable={sendLocked}
        onSend={sendDraft}
        onCancel={cancel}
      />
      {confirmNewChat && (
        <ConfirmDialog
          title={t("newChat")}
          description={t("newChatConfirmDescription")}
          closeLabel={t("closeDialog")}
          cancelLabel={t("cancel")}
          confirmLabel={t("startNewChat")}
          onConfirm={clear}
          onClose={() => setConfirmNewChat(false)}
        />
      )}
    </>
  );

  const className = "assistant-drawer";
  // The component remains mounted while closed so requests and install polling survive.
  return compact ? (
    <Sheet
      open={open}
      label={t("localAssistant")}
      className="assistant-drawer-sheet"
      // Modal only because it covers a compact screen: undo still reaches the world (D-546).
      passesWorkspaceKeys
      onClose={onClose}
    >
      <div className={className}>{content}</div>
    </Sheet>
  ) : open ? (
    <SidePanel className={className} label={t("localAssistant")}>
      {content}
    </SidePanel>
  ) : null;
}
