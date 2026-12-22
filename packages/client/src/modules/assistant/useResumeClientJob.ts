import { type RefObject, useEffect, useRef, useState } from "react";
import { ApplicationGatewayError, quiltorClient } from "../../platform";
import { useInstanceCapabilities } from "../../shared/capabilities";
import { useLatest } from "../../shared/hooks/useLatest";
import type { AssistantEntry } from "./conversationTypes";
import { clientEngineSlots } from "./engines/registry";
import type { ClientEngineExecutor } from "./engines/types";
import type { useRelayLoop } from "./useRelayLoop";

const STATUS_RETRY_MS = 1000;

/** For a job whose engine this browser does not have: it fails at once instead of at its limit. */
const NO_ENGINE: ClientEngineExecutor = {
  execute: async () => ({ error: { code: "engine_unavailable" } }),
};

/**
 * Jobs the server would not give this page. It is not asked for them again, here or after a
 * change of worlds; a new page may have another session and asks afresh.
 */
const refusedJobs = new Set<string>();

const NOTICES: Readonly<Record<number, AssistantEntry["jobNotice"]>> = {
  // The job is the account's own and was open a moment ago, so 404 means another session's.
  404: "assistantJobOtherSession",
  403: "errorAssistantClientAiDisabled",
  429: "assistantJobRestartedTooOften",
};

/** Whether the job still runs, and on an engine of the browser. */
async function runsOnBrowserEngine(jobId: string, signal: AbortSignal): Promise<boolean> {
  while (!signal.aborted) {
    try {
      const job = await quiltorClient.application.assistant.jobStatus(jobId, signal);
      const open = job.status === "queued" || job.status === "running";
      return open && job.engine !== undefined && job.engine !== "server";
    } catch (error) {
      if (error instanceof ApplicationGatewayError && error.category !== "unavailable") {
        return false;
      }
      await new Promise((resolve) => globalThis.setTimeout(resolve, STATUS_RETRY_MS));
    }
  }
  return false;
}

/**
 * Work an open client job on after a reload or a change of worlds (T-421). Never a job whose
 * loop this conversation started itself (`ownJobs`): taking that one up would compute its
 * running part twice. Nothing happens before the capabilities are known: which engines this
 * browser has is not known before either, and answering "no engine" would end the job.
 */
export function useResumeClientJob({
  open,
  ownJobs,
  relayLoop,
  onNotice,
}: {
  open: AssistantEntry | undefined;
  ownJobs: RefObject<Set<string>>;
  relayLoop: ReturnType<typeof useRelayLoop>;
  onNotice: (entryId: string, notice: AssistantEntry["jobNotice"]) => void;
}) {
  const instance = useInstanceCapabilities();
  const latestInstanceRef = useLatest(instance);
  const known = instance !== null && instance.clientAi !== undefined;
  const entryId = open?.id;
  const jobId = open?.jobId;
  const hadNoticeRef = useLatest(open?.jobNotice !== undefined);

  // The browser may keep a page that was left and show it again as it was. Its loops ended with
  // `pagehide`, so every open job is one to take up then, also one it sent itself.
  const [shownAgain, setShownAgain] = useState(0);
  const sentHereRef = useRef(new Set<string>());
  useEffect(() => {
    const show = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      for (const job of ownJobs.current) sentHereRef.current.add(job);
      ownJobs.current.clear();
      setShownAgain((count) => count + 1);
    };
    globalThis.addEventListener("pageshow", show);
    return () => globalThis.removeEventListener("pageshow", show);
  }, [ownJobs]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `shownAgain` is the trigger, not a value the effect reads.
  useEffect(() => {
    if (!known || !jobId || !entryId) return;
    if (ownJobs.current.has(jobId) || refusedJobs.has(jobId)) return;
    const controller = new AbortController();
    void runsOnBrowserEngine(jobId, controller.signal).then((ours) => {
      if (!ours || controller.signal.aborted) return;
      // A notice kept in the history is an earlier page's; this one asks for itself.
      if (hadNoticeRef.current) onNotice(entryId, undefined);
      relayLoop
        .resume(
          jobId,
          (engine) => {
            const slots = clientEngineSlots(latestInstanceRef.current);
            const slot = slots[engine.kind as keyof typeof slots];
            return slot?.resumeExecutor ?? slot?.executor ?? NO_ENGINE;
          },
          (status) => {
            refusedJobs.add(jobId);
            const notice = NOTICES[status];
            if (notice) onNotice(entryId, notice);
          },
          sentHereRef.current.has(jobId),
        )
        // The lock itself failed: the job stays open and is waited for, as without locks.
        .catch(() => undefined);
    });
    // A loop already running is the conversation's to stop, when the job is over or it unmounts.
    return () => controller.abort();
  }, [known, jobId, entryId, ownJobs, relayLoop, onNotice, shownAgain]);
}
