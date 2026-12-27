import { useCallback, useEffect, useRef, useState } from "react";
import type { Translate } from "../../i18n";
import { type AssistantJobWait, quiltorClient } from "../../platform";
import { useLatest } from "../../shared/hooks/useLatest";
import {
  candidateBlock,
  chosenElements,
  resolvedToExisting,
  withChosenElements,
} from "./candidateChoice";
import type { AssistantEntry, AssistantSendOptions } from "./conversationTypes";
import { assistantErrorMessage } from "./engineErrors";
import { useEngineChoice } from "./engines/useEngineChoice";
import {
  outdatedMessage,
  placeOfAnswer,
  replyRestored,
  replySetAside,
  resumeAfterOutdated,
  resumeOfFailure,
  withEarlierIds,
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
    isLeftBeforeJob(entry)
      ? { ...replyRestored(entry), error: t("assistantLeftBeforeAnswer") }
      : entry,
  );
}

export function useAssistantConversation({
  worldId,
  accountSub,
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
      persistEntries((current) => {
        const entry = current.find((item) => item.id === entryId);
        if (!entry) return current;
        // Answers to one extraction count their new elements each from 1, so a later one gets a
        // scope of its own.
        const scoped = scopeAssistantProposals(
          response.proposals || [],
          entry.before ? crypto.randomUUID() : entryId,
        );
        const first = entry.follows ?? entryId;
        const beside = current
          .filter((item) => item.id === first || item.follows === first)
          .map((item) => (item.reply ?? item.before)?.proposals ?? []);
        const place = placeOfAnswer(entry, { ...response, proposals: scoped });
        // An answer that replaces another one has nothing to share with it.
        const replaced = place === "replace" ? entry.before?.proposals : undefined;
        const proposals = withEarlierIds(
          scoped,
          beside.filter((earlier) => earlier !== replaced),
        );
        const reply = {
          ...response,
          proposals,
          proposalEnvelopes: response.proposalEnvelopes?.map((envelope, index) => ({
            ...envelope,
            proposal: proposals[index] ?? envelope.proposal,
          })),
        };
        const ended = {
          error: undefined,
          requestId: undefined,
          jobId: undefined,
          progressId: undefined,
          jobNotice: undefined,
        };
        const asked = { history: undefined, chapterIds: undefined, runBatches: undefined };
        const answer = {
          reply,
          resume: resume && { ...resume, chapterIds: entry.chapterIds },
          applied: [],
          dismissed: [],
          proposalEdits: {},
          claimStatuses: Object.fromEntries(
            (reply.proposalEnvelopes || []).map((envelope, index) => [
              index,
              envelope.claimStatus || "unresolved",
            ]),
          ),
        };
        return current.flatMap((item): AssistantEntry[] => {
          if (item.id !== entryId) return [item];
          if (place === "outdated")
            return [
              {
                ...replyRestored(entry),
                ...ended,
                resume: resumeAfterOutdated(entry, response),
                error: t(outdatedMessage(entry)),
              },
            ];
          if (place === "below")
            return [
              {
                ...replyRestored(entry),
                ...ended,
                ...asked,
                // The newer job knows at least as much; a complete answer leaves nothing to go on to.
                resume:
                  resume || response.extraction?.complete !== false ? undefined : entry.resume,
              },
              {
                id: crypto.randomUUID(),
                follows: first,
                question: entry.question,
                mode: entry.mode,
                ...answer,
              },
            ];
          return [
            {
              ...entry,
              ...ended,
              ...asked,
              ...answer,
              before: undefined,
              candidateChoices: undefined,
              proposalErrors: undefined,
            },
          ];
        });
      });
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
                  ...replyRestored(entry),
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
      let id = retryId ?? "";
      // From here on whatever throws frees the lock, or no later request would go out (N10).
      try {
        id ||= crypto.randomUUID();
        const previous = retryId ? entries.find((entry) => entry.id === retryId) : undefined;
        const idempotencyKey = previous?.requestId ?? crypto.randomUUID();
        const history =
          previous?.history ??
          entries
            .filter((entry) => entry.id !== id)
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
        const resume = options?.resume ? previous?.resume : undefined;
        const chapterIds =
          previous?.chapterIds ??
          resume?.chapterIds ??
          options?.chapterIds ??
          (forcedChapterIds.length ? [...forcedChapterIds] : undefined);
        const mode = previous?.mode ?? options?.mode ?? "chat";
        const runBatches =
          previous?.runBatches ?? (mode === "world_extraction" || Boolean(options?.batch));
        const progressId = runBatches ? (previous?.progressId ?? crypto.randomUUID()) : undefined;
        const batch =
          runBatches && progressId
            ? { runBatches: true, progressId, mode, resumeFrom: resume?.jobId }
            : undefined;

        if (retryId) {
          persistEntries((current) =>
            current.map((entry) =>
              entry.id === id
                ? {
                    // Every way to ask again sets a reply with proposals aside, or the answer
                    // would take the author's marks on it for its own (D-827).
                    ...(resume || entry.reply?.proposals?.length ? replySetAside(entry) : entry),
                    resume,
                    error: undefined,
                    requestId: idempotencyKey,
                    jobId: undefined,
                    history,
                    chapterIds,
                    runBatches,
                    progressId,
                    mode,
                  }
                : entry,
            ),
          );
        } else {
          // Persist the idempotency key before the request can reach the server.
          persistEntries((current) => [
            ...current,
            {
              id,
              question,
              applied: [],
              requestId: idempotencyKey,
              history,
              chapterIds,
              runBatches,
              progressId,
              mode,
              dismissed: [],
              proposalEdits: {},
            },
          ]);
        }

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
        const keepRequestId = !controller.signal.aborted && !activeJobRef.current;
        persistEntries((current) =>
          current.map((entry) =>
            entry.id === id
              ? {
                  ...replyRestored(entry),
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
      const choices = entry?.candidateChoices || {};
      const accepted = proposals
        .map((proposal, offset) => ({ proposal, index: indices[offset] }))
        .filter(
          ({ index, proposal }) =>
            index !== undefined &&
            entry !== undefined &&
            !entry.applied.includes(index) &&
            !entry.dismissed?.includes(index) &&
            (entry?.mode !== "world_extraction" ||
              entry.claimStatuses?.[index] === "objective_fact") &&
            // An ambiguous element waits for the author's choice, and so does what hangs on it.
            !(entry.reply && candidateBlock(entry.reply, choices, index, proposal)),
        );
      if (!accepted.length) return;
      // A candidate chosen: nothing is created, and what hangs on the proposal points at it.
      const chosen = entry?.reply
        ? chosenElements(entry.reply, choices)
        : new Map<string, string>();
      const existing = accepted.filter(
        ({ index }) => !!entry?.reply && resolvedToExisting(entry.reply, choices, index),
      );
      const sent = accepted.filter((item) => !existing.includes(item));
      const result = sent.length
        ? onApply(sent.map(({ proposal }) => withChosenElements(proposal, chosen)))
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
          return {
            ...entry,
            applied: [...new Set([...entry.applied, ...acceptedIndices])],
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
