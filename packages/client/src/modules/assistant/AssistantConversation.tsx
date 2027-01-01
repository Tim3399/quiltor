import { Bot, Check, EyeOff, Pencil, RotateCw } from "lucide-react";
import { type RefObject, useMemo } from "react";
import {
  Alert,
  Button,
  ChipAction,
  ChipList,
  Disclosure,
  EmptyState,
  ListboxSelect,
  ProgressBar,
} from "../../design";
import { type MessageKey, type Translate, useI18n } from "../../i18n";
import type { AssistantJobWait } from "../../platform";
import type { WorkspaceTarget } from "../../shared";
import type { FigureState } from "../story-world";
import { Lockable, useLocked } from "./assistantLock";
import { CREATE_NEW, proposalChoices } from "./candidateChoice";
import type { AssistantBatchProgress, AssistantEntry } from "./conversationTypes";
import {
  ExtractionMissingAnnouncement,
  ExtractionMissingNotice,
  ResumeButton,
} from "./ExtractionMissingNotice";
import { useEngineWaiting } from "./engines/useEngineWaiting";
import { resumeOffered } from "./extractionResume";
import { resolveAssistantMessage } from "./formatting";
import type {
  AssistantClaimStatus,
  AssistantProposal,
  AssistantReply,
  AssistantSource,
} from "./model";
import { ProposalChangeList } from "./ProposalChangeList";
import { proposalChanges } from "./proposalChanges";
import {
  type AssistantProposalSkipReason,
  newElement,
  overLimit,
  type ProposalChange,
  proposalLabel,
  proposedNames,
  referredId,
} from "./proposals";
import "./AssistantConversation.css";

const PROPOSAL_FAILURE_MESSAGES: Record<AssistantProposalSkipReason, MessageKey> = {
  missing_element: "proposalApplyMissingElement",
  missing_moment: "proposalApplyMissingMoment",
  missing_relationship: "proposalApplyMissingRelationship",
  missing_place: "proposalApplyMissingPlace",
  invalid_relationship: "proposalApplyInvalidRelationship",
  relationship_exists: "proposalApplyRelationshipExists",
};
// One value for "none": a new one with each render would work the cards out again.
const NONE: number[] = [];
const NO_EDITS: Record<number, AssistantProposal> = {};
const NO_CHOICES: Record<number, string> = {};

type Card = { shown: ProposalChange[]; onSuggestion?: string };

/** A card for each proposal that is still open, each worked out against the world as it is. One
 * that writes to an element another open proposal makes is worked out against that element as
 * proposed, and says so. */
function proposalCards(
  proposals: AssistantProposal[],
  edits: Record<number, AssistantProposal>,
  choices: ReturnType<typeof proposalChoices>,
  settled: number[],
  names: Map<string, string>,
  figures: FigureState,
  t: Translate,
): Map<number, Card> {
  const open = proposals.flatMap((made, index) => {
    if (settled.includes(index)) return [];
    const edited = edits[index] || made;
    const proposal = choices.change(index, edited);
    return proposal ? [{ index, made, edited, proposal }] : [];
  });
  return new Map(
    open.map(({ index, made, edited, proposal }) => {
      let world = figures;
      let onSuggestion: string | undefined;
      if (proposal.kind === "update_element") {
        const id = referredId(proposal.elementId);
        const maker = figures.nodes.some((node) => node.id === id)
          ? undefined
          : open
              .map((item) => item.proposal)
              .find(
                (item) =>
                  item.kind === "create_element" && !item.into && referredId(item.tempId) === id,
              );
        if (maker?.kind === "create_element") {
          const element = newElement(maker.element, id, t);
          onSuggestion = element.name;
          world = { ...figures, nodes: [...figures.nodes, { id, x: 0, y: 0, ...element }] };
        }
      }
      // The author's own text over a limit is never cut: the card asks to shorten it instead.
      const authors = overLimit(made, edited).authors.map((text) => text.field);
      const shown = proposalChanges(world, proposal, t, { names }).map((entry) =>
        authors.some((field) => field === entry.field) ? { ...entry, cut: undefined } : entry,
      );
      return [index, { shown, onSuggestion }];
    }),
  );
}

const JOB_WAIT_MESSAGES: Record<Exclude<AssistantJobWait, null>, MessageKey> = {
  queued: "assistantJobQueued",
  unreachable: "assistantJobUnreachable",
};
const EMPTY_CHAPTER_STATUSES = new Map<string, "set_aside" | "deleted">();

export function AssistantConversation({
  entries,
  sending,
  unsendable = false,
  jobWait = null,
  batchProgress,
  batchProgressId,
  figures,
  chapterStatuses = EMPTY_CHAPTER_STATUSES,
  endRef,
  onDraftChange,
  onRetry,
  onSendExplicit,
  onRunBatch,
  onOpenChapterPicker,
  onNavigate,
  onApply,
  onDismiss,
  onStartEdit,
  onClassifyClaim,
  onChooseCandidate = () => {},
  onEditProposal = () => {},
}: {
  entries: AssistantEntry[];
  sending: boolean;
  /** Nothing can be sent here (T-585): what would send is disabled, and the panel says why. */
  unsendable?: boolean;
  /** What the open job waits for beside its answer. */
  jobWait?: AssistantJobWait;
  batchProgress: AssistantBatchProgress | null;
  batchProgressId: string;
  figures: FigureState;
  chapterStatuses?: ReadonlyMap<string, "set_aside" | "deleted">;
  endRef: RefObject<HTMLDivElement | null>;
  onDraftChange: (value: string) => void;
  onRetry: (entryId: string) => void;
  onSendExplicit: (question: string) => void;
  onRunBatch: (entryId: string) => void;
  onOpenChapterPicker: () => void;
  onNavigate: (target: WorkspaceTarget) => void;
  onApply: (
    entryId: string,
    proposals: AssistantProposal[],
    indices: number[],
    shown: ProposalChange[][],
  ) => void;
  onDismiss: (entryId: string, index: number) => void;
  onStartEdit: (entryId: string, index: number, proposal: AssistantProposal) => void;
  onClassifyClaim: (entryId: string, index: number, claimStatus: AssistantClaimStatus) => void;
  onChooseCandidate?: (entryId: string, index: number, choice: string) => void;
  onEditProposal?: (entryId: string, index: number, proposal: AssistantProposal) => void;
}) {
  const { t } = useI18n();
  const waiting = useEngineWaiting();
  const locked = useLocked();
  return (
    <div className={locked ? "assistant-messages material-veiled" : "assistant-messages"}>
      {!entries.length && (
        <EmptyState
          className="assistant-empty"
          icon={<Bot />}
          title={t("assistantGreeting")}
          actions={
            <Lockable>
              <Button onClick={() => onDraftChange(t("findMissingFiguresPrompt"))}>
                {t("findMissingFigures")}
              </Button>
              <Button onClick={() => onDraftChange(t("checkTimelinePrompt"))}>
                {t("checkTimeline")}
              </Button>
            </Lockable>
          }
        >
          <p>{t("assistantGreetingBody")}</p>
        </EmptyState>
      )}
      {entries.map((entry) => (
        <AssistantExchange
          key={entry.id}
          entry={entry}
          followed={entries.some(({ follows }) => follows === entry.id)}
          figures={figures}
          chapterStatuses={chapterStatuses}
          sending={sending}
          unsendable={unsendable}
          onRetry={onRetry}
          onSendExplicit={onSendExplicit}
          onRunBatch={onRunBatch}
          onOpenChapterPicker={onOpenChapterPicker}
          onNavigate={onNavigate}
          onApply={onApply}
          onDismiss={onDismiss}
          onStartEdit={onStartEdit}
          onClassifyClaim={onClassifyClaim}
          onChooseCandidate={onChooseCandidate}
          onEditProposal={onEditProposal}
        />
      ))}
      {sending && jobWait && (
        <Alert tone="warning" role="status">
          {t(JOB_WAIT_MESSAGES[jobWait])}
        </Alert>
      )}
      {sending && batchProgress && (
        <ProgressBar
          id={batchProgressId}
          className="assistant-progress"
          label={
            batchProgress.labelKey
              ? t(batchProgress.labelKey, batchProgress.labelParams)
              : t("processingChapterGroups")
          }
          // Nothing finished yet: the moving bar, not an empty one (T-530).
          // The fill is the held share; what is read out is the report's count (F-530-1).
          value={
            batchProgress.done
              ? (batchProgress.share ?? batchProgress.done / batchProgress.total) *
                batchProgress.total
              : undefined
          }
          max={batchProgress.total || undefined}
          valueLabel={
            batchProgress.done
              ? t("chapterPartsDone", { done: batchProgress.done, total: batchProgress.total })
              : undefined
          }
          active
        />
      )}
      {/* No live region here: the engine's panel announces the wait and says more about it. */}
      {sending && (waiting || !batchProgress) && (
        <div className="assistant-thinking">
          <span />
          <span />
          <span />
          {t(waiting ? "webllmWaitingShort" : "assistantSearchingWorld")}
        </div>
      )}
      <div ref={endRef} />
    </div>
  );
}

function AssistantExchange({
  entry,
  followed,
  figures,
  chapterStatuses,
  sending,
  unsendable,
  onRetry,
  onSendExplicit,
  onRunBatch,
  onOpenChapterPicker,
  onNavigate,
  onApply,
  onDismiss,
  onStartEdit,
  onClassifyClaim,
  onChooseCandidate = () => {},
  onEditProposal = () => {},
}: {
  entry: AssistantEntry;
  /** It was asked again: the entry below is the one to go on from. */
  followed: boolean;
  figures: FigureState;
  chapterStatuses: ReadonlyMap<string, "set_aside" | "deleted">;
  sending: boolean;
  unsendable: boolean;
  onRetry: (entryId: string) => void;
  onSendExplicit: (question: string) => void;
  onRunBatch: (entryId: string) => void;
  onOpenChapterPicker: () => void;
  onNavigate: (target: WorkspaceTarget) => void;
  onApply: (
    entryId: string,
    proposals: AssistantProposal[],
    indices: number[],
    shown: ProposalChange[][],
  ) => void;
  onDismiss: (entryId: string, index: number) => void;
  onStartEdit: (entryId: string, index: number, proposal: AssistantProposal) => void;
  onClassifyClaim: (entryId: string, index: number, claimStatus: AssistantClaimStatus) => void;
  onChooseCandidate?: (entryId: string, index: number, choice: string) => void;
  onEditProposal?: (entryId: string, index: number, proposal: AssistantProposal) => void;
}) {
  const { t } = useI18n();
  const reply = entry.reply;
  const goesOn = !followed && resumeOffered(entry);
  const resume = goesOn
    ? {
        part: entry.resume.part,
        disabled: Boolean(sending || unsendable),
        onResume: () => onRetry(entry.id),
      }
    : undefined;
  return (
    <article className="assistant-exchange">
      <p className="assistant-question">{entry.question}</p>
      <ExtractionMissingAnnouncement reply={reply} />
      {/* Only while the job can be cancelled: the composer's button stands there as long. */}
      {sending && entry.jobNotice && entry.jobId && !reply && !entry.error && (
        <Alert tone="warning" role="status">
          {t(entry.jobNotice)}
        </Alert>
      )}
      {/* Asked again: the entry below says how that went. */}
      {entry.error && !followed && (
        <Alert
          className="assistant-error"
          tone="danger"
          action={
            <Lockable>
              {resume ? (
                <ResumeButton {...resume} tone="danger" />
              ) : (
                <Button
                  appearance="ghost"
                  tone="danger"
                  size="compact"
                  disabled={sending || unsendable}
                  icon={<RotateCw />}
                  onClick={() => onRetry(entry.id)}
                >
                  {t("retry")}
                </Button>
              )}
            </Lockable>
          }
        >
          {entry.error}
          {resume && ` ${t("extractionResumeHint", { part: resume.part })}`}
        </Alert>
      )}
      {reply && (
        <div className="assistant-answer">
          {entry.follows && reply.mode === "world_extraction" && (
            <p role="note">{t("extractionStandsBelow")}</p>
          )}
          {reply.contextClassesUsed?.includes("planning") && (
            <div
              className="assistant-context-notice"
              role="note"
              aria-label={t("planningContextNotice")}
            >
              {t("planningContextNotice")}
            </div>
          )}
          <Lockable>
            <ExtractionMissingNotice
              reply={reply}
              followed={followed}
              resume={resume && { ...resume, atError: Boolean(entry.error) }}
            />
          </Lockable>
          <p>{resolveAssistantMessage(reply, t)}</p>
          <Lockable>
            {!!reply.clarification?.candidates.length && (
              <div className="assistant-broadscope">
                <div className="assistant-broadscope-actions">
                  {reply.clarification.candidates.map((candidate) => (
                    <Button
                      className="assistant-broadscope-action"
                      size="compact"
                      disabled={sending || unsendable}
                      key={candidate.id}
                      aria-label={candidate.name}
                      onClick={() =>
                        onSendExplicit(
                          `${t("whichElementDoYouMean")} ${candidate.name} [${candidate.id}]`,
                        )
                      }
                    >
                      {t("useExistingElement", { name: candidate.name })}
                    </Button>
                  ))}
                </div>
              </div>
            )}
          </Lockable>
          <Lockable>
            {reply.broadScope && (
              <div className="assistant-broadscope">
                <div className="assistant-broadscope-actions">
                  <Button
                    className="assistant-broadscope-action"
                    size="compact"
                    labelOverflow="wrap"
                    onClick={onOpenChapterPicker}
                  >
                    {t("pickChaptersIndividually")}
                  </Button>
                  <Button
                    className="assistant-broadscope-action"
                    size="compact"
                    labelOverflow="wrap"
                    disabled={sending || unsendable}
                    onClick={() => onRunBatch(entry.id)}
                  >
                    {t(
                      reply.broadScope.chapterCount === 1
                        ? "readOneChapterInParts"
                        : "readAllChaptersInParts",
                    )}
                  </Button>
                </div>
              </div>
            )}
          </Lockable>
          {!!reply.sources?.length && (
            <SourceList
              sources={reply.sources}
              chapterStatuses={chapterStatuses}
              onNavigate={onNavigate}
            />
          )}
          {!!reply.proposals?.length && (
            <ProposalList
              entryId={entry.id}
              reply={reply}
              appliedIndices={entry.applied}
              figures={figures}
              dismissedIndices={entry.dismissed || NONE}
              proposalEdits={entry.proposalEdits || NO_EDITS}
              claimStatuses={entry.claimStatuses || {}}
              candidateChoices={entry.candidateChoices || NO_CHOICES}
              proposalErrors={entry.proposalErrors || {}}
              leftOpen={entry.leftOpen}
              onNavigate={onNavigate}
              onApply={onApply}
              onDismiss={onDismiss}
              onStartEdit={onStartEdit}
              onClassifyClaim={onClassifyClaim}
              onChooseCandidate={onChooseCandidate}
              onEditProposal={onEditProposal}
            />
          )}
          {!!reply.agentTrace?.length && (
            <Disclosure
              className="assistant-trace"
              summary={t("agentTraceSteps", { n: reply.agentTrace.length })}
            >
              <pre>{JSON.stringify(reply.agentTrace, null, 2)}</pre>
            </Disclosure>
          )}
        </div>
      )}
    </article>
  );
}

function SourceList({
  sources,
  chapterStatuses,
  onNavigate,
}: {
  sources: AssistantSource[];
  chapterStatuses: ReadonlyMap<string, "set_aside" | "deleted">;
  onNavigate: (target: WorkspaceTarget) => void;
}) {
  const { t } = useI18n();
  return (
    <Disclosure className="assistant-sources" summary={`${t("sources")} · ${sources.length}`}>
      <ChipList className="assistant-source-list" label={t("sources")}>
        {sources.map((source) => (
          <AssistantSourceChip
            key={source.id}
            source={source}
            documentStatus={chapterStatuses.get(source.target.id) ?? source.documentStatus}
            onNavigate={onNavigate}
          />
        ))}
      </ChipList>
    </Disclosure>
  );
}

function AssistantSourceChip({
  source,
  documentStatus,
  onNavigate,
}: {
  source: AssistantSource;
  documentStatus?: "set_aside" | "deleted";
  onNavigate: (target: WorkspaceTarget) => void;
}) {
  const { t } = useI18n();
  const planning = source.contextClass === "planning";
  return (
    <ChipAction
      className={planning ? "assistant-source-chip is-planning" : "assistant-source-chip"}
      title={source.text}
      aria-label={planning ? t("openPlanningSource", { title: source.title }) : source.title}
      // A chapter part is a place in the text; a chapter note stands beside it.
      onClick={() =>
        onNavigate(
          source.kind === "chapter" ? { ...source.target, passage: source.text } : source.target,
        )
      }
    >
      <span className="assistant-source-chip__title">{source.title}</span>
      {planning && (
        <span className="assistant-source-chip__context" aria-hidden="true">
          {t("planningContext")}
        </span>
      )}
      {documentStatus && (
        <span className="assistant-source-chip__context" aria-hidden="true">
          {t(documentStatus === "deleted" ? "sourceDeleted" : "sourceSetAside")}
        </span>
      )}
    </ChipAction>
  );
}

function ProposalList({
  entryId,
  reply,
  appliedIndices,
  figures,
  dismissedIndices,
  proposalEdits,
  claimStatuses,
  candidateChoices = {},
  proposalErrors,
  leftOpen,
  onNavigate,
  onApply,
  onDismiss,
  onStartEdit,
  onClassifyClaim,
  onChooseCandidate = () => {},
  onEditProposal = () => {},
}: {
  leftOpen?: Record<number, number>;
  entryId: string;
  reply: AssistantReply;
  appliedIndices: number[];
  figures: FigureState;
  dismissedIndices: number[];
  proposalEdits: Record<number, AssistantProposal>;
  claimStatuses: Record<number, AssistantClaimStatus>;
  candidateChoices?: Record<number, string>;
  proposalErrors: Record<number, AssistantProposalSkipReason>;
  onNavigate: (target: WorkspaceTarget) => void;
  onApply: (
    entryId: string,
    proposals: AssistantProposal[],
    indices: number[],
    shown: ProposalChange[][],
  ) => void;
  onDismiss: (entryId: string, index: number) => void;
  onStartEdit: (entryId: string, index: number, proposal: AssistantProposal) => void;
  onClassifyClaim: (entryId: string, index: number, claimStatus: AssistantClaimStatus) => void;
  onChooseCandidate?: (entryId: string, index: number, choice: string) => void;
  onEditProposal?: (entryId: string, index: number, proposal: AssistantProposal) => void;
}) {
  const { t } = useI18n();
  const locked = useLocked();
  const proposals = reply.proposals;
  const groups = reply.proposalGroups?.length
    ? reply.proposalGroups
    : [{ id: "all", proposalIndexes: proposals.map((_proposal, index) => index) }];
  const effective = (index: number) => proposalEdits[index] || proposals[index];
  const extraction = reply.mode === "world_extraction";
  const claimStatus = (index: number): AssistantClaimStatus =>
    claimStatuses[index] || reply.proposalEnvelopes?.[index]?.claimStatus || "unresolved";
  const pending = (indices: number[]) =>
    indices.filter((index) => !appliedIndices.includes(index) && !dismissedIndices.includes(index));
  const choices = useMemo(
    () =>
      proposalChoices(
        {
          reply,
          applied: appliedIndices,
          dismissed: dismissedIndices,
          proposalEdits,
          candidateChoices,
        },
        figures,
      ),
    [reply, appliedIndices, dismissedIndices, proposalEdits, candidateChoices, figures],
  );
  const blocked = choices.block;
  const applicable = (indices: number[]) =>
    pending(indices).filter(
      (index) => (!extraction || claimStatus(index) === "objective_fact") && !blocked(index),
    );
  const names = useMemo(
    () => proposedNames(reply.proposals.map((made, index) => proposalEdits[index] || made)),
    [reply, proposalEdits],
  );
  // What a choice alone settles changes nothing, so its card names no field.
  const cards = useMemo(
    () =>
      proposalCards(
        reply.proposals,
        proposalEdits,
        choices,
        [...appliedIndices, ...dismissedIndices],
        names,
        figures,
        t,
      ),
    [reply, appliedIndices, dismissedIndices, proposalEdits, choices, names, figures, t],
  );
  const accept = (indices: number[]) =>
    onApply(
      entryId,
      indices.map(effective),
      indices,
      indices.map((index) => cards.get(index)?.shown ?? []),
    );
  const groupTitle = (id: string) => {
    if (id === "elements") return t("proposalGroupElements");
    if (id === "updates") return t("proposalGroupUpdates");
    if (id === "relationships") return t("proposalGroupRelationships");
    if (id === "timeline") return t("proposalGroupTimeline");
    if (id === "presence") return t("proposalGroupPresence");
    return "";
  };
  const allPending = applicable(proposals.map((_proposal, index) => index));
  // Counted from the cards an accept left and that are still open.
  const stillOpen = pending(Object.keys(leftOpen ?? {}).map(Number)).reduce(
    (sum, index) => sum + (leftOpen?.[index] ?? 0),
    0,
  );
  // A package is whole until one of its cards is applied or left; then each card is its own.
  const members = reply.proposalGroup?.proposalIndexes ?? [];
  const grouped =
    members.length > 1 &&
    !members.some((index) => appliedIndices.includes(index) || leftOpen?.[index]);
  return (
    <section className="assistant-proposals">
      <header className="assistant-proposal-heading">
        <span>
          <strong>{t("nProposals", { n: proposals.length })}</strong>
        </span>
        <Lockable>
          <Button
            appearance="ghost"
            size="compact"
            icon={<Check />}
            disabled={!allPending.length}
            onClick={() => accept(allPending)}
          >
            {t("applyAll")}
          </Button>
        </Lockable>
      </header>
      {!!stillOpen && <Alert role="status">{t("proposalLeftOpen", { n: stillOpen })}</Alert>}
      {groups.map((group) => {
        const groupPending = applicable(group.proposalIndexes);
        return (
          <section className="assistant-proposal-group" key={group.id}>
            {group.id !== "all" && (
              <header>
                <strong>{groupTitle(group.id)}</strong>
                <Lockable>
                  <Button
                    appearance="ghost"
                    size="compact"
                    icon={<Check />}
                    disabled={!groupPending.length}
                    onClick={() => accept(groupPending)}
                  >
                    {t("applyGroup")}
                  </Button>
                </Lockable>
              </header>
            )}
            {group.proposalIndexes.map((index) => {
              const proposal = effective(index);
              const applied = appliedIndices.includes(index);
              const dismissed = dismissedIndices.includes(index);
              const envelope = reply.proposalEnvelopes?.[index];
              const block = blocked(index);
              const offer = choices.offer(index) ?? [];
              const inWorld = offer.some(({ extend }) => extend);
              const fitsSeveral = offer.some(({ extend }) => !extend);
              const chooseHint = [
                ...(fitsSeveral || !inWorld ? [t("candidateChoiceHint")] : []),
                ...(inWorld ? [t("candidateExistsHint")] : []),
              ].join(" ");
              const chooseLabel = t(
                fitsSeveral || dismissed ? "candidateChoiceLabel" : "candidateExistsLabel",
              );
              const canApply = (!extraction || claimStatus(index) === "objective_fact") && !block;
              return (
                <div
                  className={`assistant-proposal ${applied ? "is-applied" : ""} ${dismissed ? "is-dismissed" : ""}`}
                  key={index}
                >
                  <div className="assistant-proposal-content">
                    <span>{proposalLabel(proposal, figures, t, names)}</span>
                    {!applied && !dismissed && (
                      <ProposalChangeList
                        changes={cards.get(index)?.shown ?? []}
                        replace={"replace" in proposal ? proposal.replace : undefined}
                        disabled={locked}
                        onReplaceChange={(replace) =>
                          onEditProposal(entryId, index, {
                            ...proposal,
                            replace,
                          } as AssistantProposal)
                        }
                      />
                    )}
                    {!applied && !dismissed && cards.get(index)?.onSuggestion && (
                      <small>
                        {t("proposalOnSuggestion", {
                          name: cards.get(index)?.onSuggestion ?? "",
                        })}
                      </small>
                    )}
                    {!applied && !dismissed && proposalErrors[index] && (
                      <small role="status">
                        {t(PROPOSAL_FAILURE_MESSAGES[proposalErrors[index]])}
                      </small>
                    )}
                    {envelope?.resolution && (
                      <small>
                        {t("proposalResolution", { outcome: envelope.resolution.outcome })}
                      </small>
                    )}
                    {!!envelope?.evidence.length && (
                      <Disclosure
                        className="assistant-proposal-evidence"
                        summary={`${t("proposalEvidence")} · ${envelope.evidence.length}`}
                      >
                        <ChipList className="assistant-evidence-list" label={t("proposalEvidence")}>
                          {envelope.evidence.map((source) => (
                            <AssistantSourceChip
                              key={source.id}
                              source={source}
                              onNavigate={onNavigate}
                            />
                          ))}
                        </ChipList>
                      </Disclosure>
                    )}
                    {extraction && choices.asks(index) && (
                      <div className="assistant-claim-review">
                        <span>{chooseLabel}</span>
                        <ListboxSelect
                          label={chooseLabel}
                          value={choices.chosen(index) || ""}
                          options={[
                            { value: "", label: t("candidateUnchosen") },
                            ...offer.map(({ id, name, extend }) => ({
                              value: id,
                              label: extend && !dismissed ? t("candidateExtend", { name }) : name,
                            })),
                            // An ignored one only says which is meant by what hangs on it.
                            ...(dismissed
                              ? []
                              : [{ value: CREATE_NEW, label: t("candidateCreateNew") }]),
                          ]}
                          disabled={locked}
                          onChange={(choice) => {
                            if (choice) onChooseCandidate(entryId, index, choice);
                          }}
                        />
                        {block === "choose" && !dismissed && <small>{chooseHint}</small>}
                      </div>
                    )}
                    {extraction && !applied && !dismissed && block === "dependent" && (
                      <small>{t("candidateDependentHint")}</small>
                    )}
                    {!applied &&
                      !dismissed &&
                      block === "tooLong" &&
                      overLimit(proposals[index] as AssistantProposal, proposal).authors.map(
                        ({ field, limit }) => (
                          <small key={field}>
                            {field === "proposalAliases"
                              ? t("proposalShortenAlias", { limit })
                              : t("proposalShorten", { field: t(field), limit })}
                          </small>
                        ),
                      )}
                    {extraction && !applied && !dismissed && (
                      <div className="assistant-claim-review">
                        <span>{t("claimStatusLabel")}</span>
                        <ListboxSelect
                          label={t("claimStatusLabel")}
                          value={claimStatus(index)}
                          options={[
                            { value: "unresolved", label: t("claimUnresolved") },
                            { value: "objective_fact", label: t("claimObjectiveFact") },
                            { value: "narrator_claim", label: t("claimNarrator") },
                            { value: "character_knows", label: t("claimCharacterKnows") },
                            {
                              value: "character_believes",
                              label: t("claimCharacterBelieves"),
                            },
                            { value: "character_claims", label: t("claimCharacterClaims") },
                          ]}
                          disabled={locked}
                          onChange={(status) => onClassifyClaim(entryId, index, status)}
                        />
                        {!canApply && claimStatus(index) !== "unresolved" && (
                          <small>{t("claimNotCanonHint")}</small>
                        )}
                      </div>
                    )}
                  </div>
                  <div className="assistant-proposal-actions">
                    <Lockable>
                      {!applied && !dismissed && !grouped && (
                        <>
                          <Button
                            appearance="ghost"
                            size="compact"
                            icon={<Pencil />}
                            onClick={() => onStartEdit(entryId, index, effective(index))}
                          >
                            {t("editProposal")}
                          </Button>
                          <Button
                            appearance="ghost"
                            size="compact"
                            icon={<EyeOff />}
                            onClick={() => onDismiss(entryId, index)}
                          >
                            {t("ignoreProposal")}
                          </Button>
                        </>
                      )}
                      <Button
                        appearance="ghost"
                        size="compact"
                        icon={applied ? <Check /> : undefined}
                        disabled={applied || dismissed || grouped || !canApply}
                        title={
                          block === "choose"
                            ? chooseHint
                            : block === "dependent"
                              ? t("candidateDependentHint")
                              : block === "tooLong"
                                ? t("proposalShortenFirst")
                                : !canApply
                                  ? t("classifyObjectiveBeforeApply")
                                  : grouped
                                    ? t("packageOnlyTogetherHelp")
                                    : undefined
                        }
                        onClick={() => accept([index])}
                      >
                        {applied
                          ? t("applied")
                          : dismissed
                            ? t("ignoredProposal")
                            : grouped
                              ? t("inPackage")
                              : t("apply")}
                      </Button>
                    </Lockable>
                  </div>
                </div>
              );
            })}
          </section>
        );
      })}
    </section>
  );
}
