import { BookOpenCheck, Plus, Sparkles, X } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import {
  Button,
  ConfirmDialog,
  IconButton,
  ListboxSelect,
  Sheet,
  SidePanel,
  useCompactLayout,
} from "../../design";
import { useI18n } from "../../i18n";
import type { WorkspaceTarget } from "../../shared";
import { useInstanceCapabilities, useUserCapabilities } from "../../shared/capabilities";
import { type Chapter, isChapterInBook } from "../manuscript";
import type { FigureState } from "../story-world";
import { AssistantComposer } from "./AssistantComposer";
import { AssistantConversation } from "./AssistantConversation";
import { AssistantProposalEditor } from "./AssistantProposalEditor";
import { AssistantStatusPanel } from "./AssistantStatusPanel";
import { Lockable, LockProvider } from "./assistantLock";
import { assistantState, STATE_LOCKS } from "./assistantState";
import { useEngineChoice } from "./engines/useEngineChoice";
import { useEngineLabels, useEngineLabelsKnown } from "./engines/useEngineLabels";
import {
  useEngineDownloading,
  useEngineRemoving,
  useEngineUnready,
} from "./engines/useEngineWaiting";
import { gpuOccasion } from "./engines/webllm/gpuPage";
import type { AssistantProposal } from "./model";
import type { AssistantProposalApplyResult, ProposalChange } from "./proposals";
import { useAssistantAvailability } from "./useAssistantAvailability";
import { useAssistantConversation } from "./useAssistantConversation";
import { useAssistantUsage } from "./useAssistantUsage";
import { useServerAiConsent } from "./useServerAiConsent";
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
  onApply: (
    proposals: AssistantProposal[],
    shown: ProposalChange[][],
  ) => AssistantProposalApplyResult;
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
  const compact = useCompactLayout();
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
  const removing = useEngineRemoving(engineChoice.slot);
  const instance = useInstanceCapabilities();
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
    figures,
    forcedChapterIds,
    onApply,
    onBeforeSend,
    t,
  });

  // Only a hosted server asks for an agreement, and only an account that may use its AI (T-713).
  const consent = useServerAiConsent(
    open && serverAi && instance?.assistantInstall === false,
    sending,
  );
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
    consentMissing: consent.missing,
    modelUnready: unready,
    downloading,
    removing,
    installing: Boolean(installState?.running),
    operatorInstalls: instance ? instance.assistantInstall === false : null,
  });
  const sendLocked = STATE_LOCKS[state].send;
  // Without anything that could answer yet, the area below the status is veiled and takes no
  // input; the status above says what to do next (T-288). A running job keeps everything.
  const locked = !sending && STATE_LOCKS[state].veil;
  // A removal the author started is told by the engine's panel alone (F-676s5-3).
  const noted = locked && state !== "removing";
  // Nothing moves the focus when the lock sets in or goes: the note above is announced (D-830).
  const nextStepRef = useRef<HTMLDivElement>(null);
  const nextStep = t(state === "working" ? "assistantPreparing" : "assistantNextStep");

  // Read before the commit: after it a disabled control may have lost the focus already.
  // The button that began a removal goes with it, so what it knew holds until the note is there.
  // The same where the removal failed and the drawer opens again (F-676s6-1).
  const [lock, setLock] = useState({ locked: false, noted: false, back: false, hadFocus: false });
  if (lock.locked !== locked || lock.noted !== noted) {
    const at = document.activeElement;
    const back = lock.locked && !lock.noted;
    const held = back || (lock.locked && noted);
    setLock({ locked, noted, back, hadFocus: held ? lock.hadFocus : !!at && at !== document.body });
  }

  // A control the lock disables, or a list it closes, leaves the focus nowhere; the note takes
  // it then, and only then. In a timeout: the browser drops the focus after the frame.
  useEffect(() => {
    if (!(lock.noted || lock.back) || !lock.hadFocus) return;
    const timer = window.setTimeout(() => {
      const at = document.activeElement;
      if (!at || at === document.body || at.matches(":disabled")) nextStepRef.current?.focus();
    });
    return () => window.clearTimeout(timer);
  }, [lock]);

  // The server engine's usage; unmetered for a single local owner, who sees nothing (T-584).
  const usage = useAssistantUsage(open, sending);

  // biome-ignore lint/correctness/useExhaustiveDependencies: New entries intentionally trigger scrolling to the ref target.
  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [entries]);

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
    <LockProvider value={locked}>
      {/* biome-ignore lint/a11y/noInteractiveElementToNoninteractiveRole: a header is not interactive; in the compact sheet it would be a page banner (T-452). */}
      <header role="presentation">
        <div>
          <Sparkles />
          <span>
            <strong>{t("assistant")}</strong>
            <small>
              {/* No engine to name when none can run: hosted, no premium role, no WebGPU. */}
              {/* No engine either while the capabilities load: its name depends on them. */}
              {/* Nor while the one on offer, an own key, is not chosen. */}
              {engineChoice.available.length === 0 ||
              (!engineChoice.blocked && !engineChoice.available.includes(engineChoice.engine))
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
        // Always focusable: what loses that while it has the focus drops it to the page.
        tabIndex={-1}
        // Named only while everything below waits for it.
        {...(noted ? { role: "group", "aria-label": nextStep } : {})}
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
          consent={consent}
        />
      </div>
      {/* Only the state is read out; the source count and the usage below it are not. */}
      <p className="sr-only" aria-live="polite">
        {noted ? nextStep : ""}
      </p>
      <section
        className={locked ? "assistant-world-update material-veiled" : "assistant-world-update"}
        aria-label={t("updateWorldFromManuscript")}
      >
        <div>
          <Lockable>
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
              disabled={locked}
              onChange={setExtractionScope}
            />
          </Lockable>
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
        onEditProposal={edit}
      />
      {proposalEdit && entries.some((entry) => entry.id === proposalEdit.entryId) && (
        <AssistantProposalEditor
          draft={proposalEdit.draft}
          figures={figures}
          insideSheet={compact}
          onDraftChange={(draft) => setProposalEdit((current) => current && { ...current, draft })}
          onSave={(proposal) => edit(proposalEdit.entryId, proposalEdit.index, proposal)}
          onClose={() => {
            setProposalEdit(null);
            // Its button is disabled by now and cannot take the focus back.
            if (locked) requestAnimationFrame(() => nextStepRef.current?.focus());
          }}
        />
      )}
      <AssistantComposer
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
    </LockProvider>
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
