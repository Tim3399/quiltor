import { useCallback, useEffect, useRef, useState } from "react";
import type { Translate } from "../../i18n";
import { type AssistantJobWait, quiltorClient } from "../../platform";
import { useLatest } from "../../shared/hooks/useLatest";
import { randomId } from "../../shared/id";
import type { FigureState } from "../story-world";
import { proposalChoices } from "./candidateChoice";
import type { AssistantEntry, AssistantSendOptions } from "./conversationTypes";
import { assistantErrorMessage } from "./engineErrors";
import { useEngineChoice } from "./engines/useEngineChoice";
import {
  isOutdated,
  resumeAfterOutdated,
  resumeOfFailure,
  resumeOffered,
} from "./extractionResume";
import { replyReferences, resolveAssistantMessage } from "./formatting";
import { openJob, readAssistantHistory, writeAssistantHistory } from "./historyStore";
import type { AssistantClaimStatus, AssistantProposal, AssistantReply } from "./model";
import { onceSaved } from "./onceSaved";
import { type AssistantProposalApplyResult, scopeAssistantProposals } from "./proposals";
import { useBatchProgress } from "./useBatchProgress";
import { useRelayLoop } from "./useRelayLoop";
import { useResumeClientJob } from "./useResumeClientJob";

/** The failed run's own finished parts, else those it was going on from. */
function resumeAfter(entry: AssistantEntry, error: unknown): AssistantEntry["resume"] {
  const own = resumeOfFailure(error);
  return own ? { ...own, chapterIds: entry.chapterIds } : entry.resume;
}

/** Reads nothing while it is not known whose conversation it is (`null`). */
function readHistory(sub: string | null | undefined, worldId: string): AssistantEntry[] {
  return sub === null ? [] : readAssistantHistory(sub, worldId);
}

function isLeftBeforeJob(entry: AssistantEntry): boolean {
  return Boolean(entry.requestId) && !entry.jobId && !entry.reply && !entry.error;
}

/**
 * A send whose world was left before the server named its job: whether the job exists is
 * unknown. It is not sent again by itself; the request key stays, so a retry fetches the job the
 * server may already have, without asking twice (T-503-2).
 */
function markLeft(entries: AssistantEntry[], t: Translate): AssistantEntry[] {
  return entries.map((entry) =>
    isLeftBeforeJob(entry) ? { ...entry, error: t("assistantLeftBeforeAnswer") } : entry,
  );
}

/** Another target starts without ticks: the proposal's own, and those of what hangs on it. */
function withoutTicks(entry: AssistantEntry, index: number) {
  const made = entry.reply?.proposals[index];
  const tempId = made && "tempId" in made ? made.tempId : undefined;
  return Object.fromEntries(
    Object.entries(entry.proposalEdits || {}).map(([at, proposal]) => {
      const hangs =
        Number(at) === index || (!!tempId && JSON.stringify(proposal).includes(`"${tempId}"`));
      if (!hangs || !("replace" in proposal)) return [at, proposal];
      const { replace: _, ...rest } = proposal;
      return [at, rest as AssistantProposal];
    }),
  );
}

export function useAssistantConversation({
  worldId,
  accountSub,
  figures,
  forcedChapterIds,
  onApply,
  onBeforeSend,
  t,
}: {
  worldId: string;
  /**
   * The signed-in account on a shared server; binds the stored history to it (S269-6). Undefined
   * where there are no accounts. Null while the page does not know which of the two holds: the
   * conversation then stays in memory, and joins the stored one once it is known (F-N21s2-1).
   */
  accountSub?: string | null;
  /** The world the proposals are applied to. */
  figures: FigureState;
  forcedChapterIds: string[];
  onApply: (proposals: AssistantProposal[]) => AssistantProposalApplyResult;
  onBeforeSend: () => Promise<void>;
  t: Translate;
}) {
  const [entries, setEntries] = useState<AssistantEntry[]>(() => readHistory(accountSub, worldId));
  const entriesRef = useRef(entries);
  // Whose history is read and written. A send on its way when that becomes known must use it too.
  const storedForRef = useRef(accountSub);
  const [sending, setSending] = useState(false);
  // What the open job waits for beside its answer (T-585): shown, so no spinner stands unexplained.
  const [jobWait, setJobWait] = useState<AssistantJobWait>(null);
  const abortRef = useRef<AbortController | null>(null);
  const activeJobRef = useRef<string | null>(null);
  // Sends the author cancelled, as against those only left with their world.
  const cancelledRef = useRef(new WeakSet<AbortController>());
  // The wait for a persisted job, which ends when the conversation does (T-503).
  const resumedWaitRef = useRef<AbortController | null>(null);
  // The wait of a fresh send, which ends with the conversation as well (T-503-2).
  const sendWaitRef = useRef<AbortController | null>(null);
  const unmountedRef = useRef(false);
  // React state is not a mutex. Flip this synchronously so duplicate submit events
  // in the same render turn cannot both reach the API.
  const sendLockRef = useRef(false);
  const { batchProgress, watchBatchProgress, finishBatchProgress } = useBatchProgress();
  const { current: currentEngine, available } = useEngineChoice();
  // Read when a request fails, which is after the offer was probed (T-584).
  const browserOfferedRef = useLatest(available.includes("webllm"));
  const figuresRef = useLatest(figures);
  const relayLoop = useRelayLoop(quiltorClient.application.assistant);

  const persistEntries = useCallback(
    (update: (current: AssistantEntry[]) => AssistantEntry[]) => {
      const next = update(entriesRef.current);
      entriesRef.current = next;
      const sub = storedForRef.current;
      if (sub !== null) writeAssistantHistory(sub, worldId, next);
      setEntries(next);
    },
    [worldId],
  );

  useEffect(() => {
    entriesRef.current = entries;
  }, [entries]);

  // Now it is known whose conversation this is: what was stored comes before what was asked
  // meanwhile, and nothing of either is lost.
  useEffect(() => {
    if (accountSub === null || storedForRef.current !== null) return;
    storedForRef.current = accountSub;
    const stored = markLeft(readAssistantHistory(accountSub, worldId), t);
    persistEntries((current) => [...stored, ...current]);
  }, [accountSub, persistEntries, t, worldId]);

  const storeReply = useCallback(
    (entryId: string, { resume, ...response }: AssistantReply) => {
      const ended = {
        requestId: undefined,
        jobId: undefined,
        progressId: undefined,
        jobNotice: undefined,
      };
      persistEntries((current) =>
        current.map((entry): AssistantEntry => {
          if (entry.id !== entryId) return entry;
          const goOn = resume && { ...resume, chapterIds: entry.chapterIds };
          if (isOutdated(entry, response))
            return {
              ...entry,
              ...ended,
              resume: resumeAfterOutdated(entry, response, goOn),
              error: t("extractionResumeStale"),
            };
          // The entry is the same in every page that waits for its job, and so are the ids.
          const proposals = scopeAssistantProposals(response.proposals || [], entryId);
          const reply = {
            ...response,
            proposals,
            proposalEnvelopes: response.proposalEnvelopes?.map((envelope, index) => ({
              ...envelope,
              proposal: proposals[index] ?? envelope.proposal,
            })),
          };
          return {
            ...entry,
            ...ended,
            reply,
            resume: goOn,
            error: undefined,
            history: undefined,
            chapterIds: undefined,
            runBatches: undefined,
            claimStatuses: Object.fromEntries(
              (reply.proposalEnvelopes || []).map((envelope, index) => [
                index,
                envelope.claimStatus || "unresolved",
              ]),
            ),
          };
        }),
      );
    },
    [persistEntries, t],
  );

  // Server jobs outlive the page. A persisted job id resumes polling without
  // ever sending the prompt a second time.
  useEffect(() => {
    if (sending || sendLockRef.current) return;
    const pending = openJob(entries);
    if (!pending?.jobId) return;

    sendLockRef.current = true;
    // No event starts this: a persisted job id found in the loaded entries resumes the wait, and
    // the conversation must be marked as sending before it starts.
    setSending(true);
    const controller = new AbortController();
    abortRef.current = controller;
    activeJobRef.current = pending.jobId;
    resumedWaitRef.current = controller;
    const progressInterval = pending.progressId
      ? watchBatchProgress(pending.progressId)
      : undefined;

    void quiltorClient.application.assistant
      .wait(pending.jobId, controller.signal, setJobWait)
      .then((response) => storeReply(pending.id, response))
      .catch((error) => {
        // Left with its world: only this page stopped waiting. The job runs on and stays in the
        // history, to be waited for again when the world is opened (T-503).
        if (unmountedRef.current) return;
        const message = controller.signal.aborted
          ? t("requestAborted")
          : assistantErrorMessage(error, t, browserOfferedRef.current);
        persistEntries((current) =>
          current.map((entry) =>
            entry.id === pending.id
              ? {
                  ...entry,
                  resume: resumeAfter(entry, error),
                  error: message,
                  requestId: undefined,
                  jobId: undefined,
                  progressId: undefined,
                  jobNotice: undefined,
                }
              : entry,
          ),
        );
      })
      .finally(() => {
        relayLoop.stop();
        sendLockRef.current = false;
        setSending(false);
        setJobWait(null);
        if (abortRef.current === controller) abortRef.current = null;
        if (activeJobRef.current === pending.jobId) activeJobRef.current = null;
        finishBatchProgress(progressInterval);
      });
  }, [
    entries,
    finishBatchProgress,
    persistEntries,
    relayLoop,
    sending,
    storeReply,
    t,
    watchBatchProgress,
  ]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: once per mount, on the history as it was read.
  useEffect(() => {
    persistEntries((current) => (current.some(isLeftBeforeJob) ? markLeft(current, t) : current));
  }, []);

  // Leaving the world unmounts the conversation. A wait going on would ask without a world, and
  // the server's 400 would end the job here. Stopping it cancels nothing on the server.
  useEffect(() => {
    // StrictMode mounts twice: the second mount is live again.
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      resumedWaitRef.current?.abort();
      sendWaitRef.current?.abort();
    };
  }, []);

  // A client job needs more than waiting for: this page works its calls again (T-421).
  const ownJobsRef = useRef(new Set<string>());
  const setJobNotice = useCallback(
    (entryId: string, jobNotice: AssistantEntry["jobNotice"]) =>
      persistEntries((current) =>
        current.map((entry) => (entry.id === entryId ? { ...entry, jobNotice } : entry)),
      ),
    [persistEntries],
  );
  useResumeClientJob({
    open: openJob(entries),
    ownJobs: ownJobsRef,
    relayLoop,
    onNotice: setJobNotice,
  });

  const send = useCallback(
    async (retryId?: string, options?: AssistantSendOptions, explicitQuestion?: string) => {
      if (sendLockRef.current) return;
      const question =
        explicitQuestion ||
        (retryId ? entries.find((entry) => entry.id === retryId)?.question : undefined);
      if (!question || sending) return;
      // A browser engine without its slot (capabilities not loaded yet) cannot run the job, and
      // a job without a wire would run on the server: nothing is sent then (D-T-275-F5).
      const target = currentEngine();
      if (target.engine !== "server" && !target.slot) return;
      // Nor where the browser engine cannot run (T-585); the panel says why.
      if (target.unsendable) return;

      sendLockRef.current = true;
      const controller = new AbortController();
      let progressInterval: number | undefined;
      const asked = retryId ? entries.find((entry) => entry.id === retryId) : undefined;
      // An answered entry stays as it is: whatever asks it again waits below it (D-838).
      const previous = asked?.reply ? undefined : asked;
      let id = previous?.id ?? "";
      // From here on whatever throws frees the lock, or no later request would go out (N10).
      try {
        id ||= randomId();
        const idempotencyKey = previous?.requestId ?? randomId();
        const history =
          previous?.history ??
          entries
            .filter((entry) => entry.id !== retryId)
            .flatMap((entry) => [
              { role: "user" as const, content: entry.question },
              ...(entry.reply
                ? [
                    {
                      role: "assistant" as const,
                      content: resolveAssistantMessage(entry.reply, t),
                      references: replyReferences(entry.reply),
                    },
                  ]
                : []),
            ]);
        const resume = asked && resumeOffered(asked) ? asked.resume : undefined;
        const chapterIds =
          asked?.chapterIds ??
          resume?.chapterIds ??
          options?.chapterIds ??
          (forcedChapterIds.length ? [...forcedChapterIds] : undefined);
        const mode = asked?.mode ?? options?.mode ?? "chat";
        const runBatches =
          asked?.runBatches ?? (mode === "world_extraction" || Boolean(options?.batch));
        const progressId = runBatches ? (previous?.progressId ?? randomId()) : undefined;
        const batch =
          runBatches && progressId
            ? { runBatches: true, progressId, mode, resumeFrom: resume?.jobId }
            : undefined;

        const request = {
          requestId: idempotencyKey,
          resume,
          history,
          chapterIds,
          runBatches,
          progressId,
          mode,
        };
        const fresh: AssistantEntry = {
          id,
          question,
          applied: [],
          dismissed: [],
          proposalEdits: {},
          ...request,
        };
        // Persist the idempotency key before the request can reach the server.
        persistEntries((current) => {
          if (!asked) return [...current, fresh];
          return current.flatMap((entry) => {
            if (entry.id !== asked.id) return [entry];
            if (!previous) return [entry, { ...fresh, follows: asked.id }];
            return [{ ...entry, error: undefined, jobId: undefined, ...request }];
          });
        });

        setSending(true);
        abortRef.current = controller;
        sendWaitRef.current = controller;
        // A browser engine answers the job's model calls itself, beside the usual job polling.
        const { slot } = currentEngine();
        // The server snapshots documents when it creates the durable job. Flush all
        // document streams first so fresh Storyboard planning is part of that snapshot.
        await onceSaved(onBeforeSend, controller.signal);
        const response = await quiltorClient.application.assistant.chat(
          question,
          history,
          controller.signal,
          chapterIds,
          batch,
          idempotencyKey,
          (job) => {
            // Named only now, after the wait for it ended: a cancelled job is cancelled here, in
            // its own world, and one that was left stays as it is (T-576).
            if (controller.signal.aborted) {
              if (cancelledRef.current.has(controller))
                void quiltorClient.application.assistant.cancelJob(job.id, worldId).catch(() => {});
              return;
            }
            activeJobRef.current = job.id;
            ownJobsRef.current.add(job.id);
            const currentProgressId = job.progressId || batch?.progressId || undefined;
            persistEntries((current) =>
              current.map((entry) =>
                entry.id === id
                  ? { ...entry, jobId: job.id, progressId: currentProgressId }
                  : entry,
              ),
            );
            if (currentProgressId && !progressInterval)
              progressInterval = watchBatchProgress(currentProgressId);
            if (slot) void relayLoop.start(job.id, slot.executor);
          },
          slot?.wire(),
          setJobWait,
        );
        storeReply(id, response);
      } catch (error) {
        // Left with its world: the job or its creation stays in the history, with its id or its
        // request key, so nothing is asked twice (T-503-2).
        if (unmountedRef.current) return;
        // Nothing to show it at: the request did not get as far as the history.
        if (!entriesRef.current.some((entry) => entry.id === id)) throw error;
        const message = controller.signal.aborted
          ? t("requestAborted")
          : assistantErrorMessage(error, t, browserOfferedRef.current);
        // The key is for this very request: one the server knows for another is of no use.
        const keepRequestId =
          !controller.signal.aborted &&
          !activeJobRef.current &&
          (error as { code?: string } | null)?.code !== "assistant.idempotency_conflict";
        persistEntries((current) =>
          current.map((entry) =>
            entry.id === id
              ? {
                  ...entry,
                  resume: resumeAfter(entry, error),
                  error: message,
                  requestId: keepRequestId ? entry.requestId : undefined,
                  jobId: undefined,
                  progressId: undefined,
                }
              : entry,
          ),
        );
      } finally {
        relayLoop.stop();
        sendLockRef.current = false;
        setSending(false);
        setJobWait(null);
        if (abortRef.current === controller) abortRef.current = null;
        activeJobRef.current = null;
        finishBatchProgress(progressInterval);
      }
    },
    [
      entries,
      finishBatchProgress,
      forcedChapterIds,
      onBeforeSend,
      persistEntries,
      sending,
      storeReply,
      t,
      watchBatchProgress,
      currentEngine,
      relayLoop,
      worldId,
    ],
  );

  const cancel = useCallback(() => {
    const jobId = activeJobRef.current;
    // A client job: stop the engine and answer its open call with `cancelled` (F-61-5).
    void relayLoop.cancel();
    if (abortRef.current) cancelledRef.current.add(abortRef.current);
    abortRef.current?.abort();
    if (jobId) void quiltorClient.application.assistant.cancelJob(jobId).catch(() => {});
  }, [relayLoop]);

  const apply = useCallback(
    (entryId: string, proposals: AssistantProposal[], indices: number[]) => {
      const entry = entriesRef.current.find((item) => item.id === entryId);
      if (!entry?.reply) return;
      const choices = proposalChoices(entry, figuresRef.current);
      const accepted = proposals
        .map((proposal, offset) => ({ proposal, index: indices[offset] }))
        .filter(
          ({ index }) =>
            index !== undefined &&
            !entry.applied.includes(index) &&
            !entry.dismissed?.includes(index) &&
            (entry.mode !== "world_extraction" ||
              entry.claimStatuses?.[index] === "objective_fact") &&
            // What may be in the world already waits for the author, and so does what hangs on it.
            !choices.block(index),
        );
      if (!accepted.length) return;
      const existing = accepted.filter(({ index, proposal }) => !choices.change(index, proposal));
      const sent = accepted.flatMap(({ index, proposal }) => {
        const change = choices.change(index, proposal);
        return change ? [{ index, change }] : [];
      });
      const result = sent.length
        ? onApply(sent.map(({ change }) => change))
        : { appliedIndices: [], skipped: [] };
      const acceptedIndices = [
        ...result.appliedIndices.map((offset) => sent[offset].index),
        ...existing.map(({ index }) => index),
      ];
      persistEntries((current) =>
        current.map((entry) => {
          if (entry.id !== entryId) return entry;
          const proposalErrors = { ...entry.proposalErrors };
          for (const { index } of accepted) delete proposalErrors[index];
          for (const { index, reason } of result.skipped)
            proposalErrors[sent[index].index] = reason;
          // What hangs on an applied proposal follows its choice, so a moot one goes.
          const candidateChoices = { ...entry.candidateChoices };
          for (const index of acceptedIndices)
            if (!choices.chosen(index)) delete candidateChoices[index];
          return {
            ...entry,
            applied: [...new Set([...entry.applied, ...acceptedIndices])],
            candidateChoices,
            proposalErrors,
          };
        }),
      );
    },
    [onApply, persistEntries],
  );

  const dismiss = useCallback(
    (entryId: string, index: number) =>
      persistEntries((current) =>
        current.map((entry) =>
          entry.id === entryId
            ? { ...entry, dismissed: [...new Set([...(entry.dismissed || []), index])] }
            : entry,
        ),
      ),
    [persistEntries],
  );

  const edit = useCallback(
    (entryId: string, index: number, proposal: AssistantProposal) =>
      persistEntries((current) =>
        current.map((entry) =>
          entry.id === entryId
            ? {
                ...entry,
                proposalEdits: { ...(entry.proposalEdits || {}), [index]: proposal },
                dismissed: (entry.dismissed || []).filter((item) => item !== index),
              }
            : entry,
        ),
      ),
    [persistEntries],
  );

  const classifyClaim = useCallback(
    (entryId: string, index: number, claimStatus: AssistantClaimStatus) =>
      persistEntries((current) =>
        current.map((entry) =>
          entry.id === entryId
            ? {
                ...entry,
                claimStatuses: { ...(entry.claimStatuses || {}), [index]: claimStatus },
              }
            : entry,
        ),
      ),
    [persistEntries],
  );

  const chooseCandidate = useCallback(
    (entryId: string, index: number, choice: string) =>
      persistEntries((current) =>
        current.map((entry) =>
          entry.id === entryId
            ? {
                ...entry,
                candidateChoices: { ...(entry.candidateChoices || {}), [index]: choice },
                proposalEdits: withoutTicks(entry, index),
              }
            : entry,
        ),
      ),
    [persistEntries],
  );

  const clear = useCallback(() => persistEntries(() => []), [persistEntries]);

  return {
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
  };
}
