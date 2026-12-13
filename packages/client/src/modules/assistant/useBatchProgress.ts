import { useCallback, useRef, useState } from "react";
import { quiltorClient } from "../../platform";
import type { AssistantBatchProgress } from "./conversationTypes";

const BATCH_PROGRESS_POLL_MS = 1500;

/**
 * What the bar shows after a report (T-530). The server counts finished parts, and its total is
 * an estimate that can grow. The numbers always follow the report, so what is read out matches
 * the label (F-530-1); only the filled share is held, so the bar keeps its place instead of
 * going back, and it is never full while the job still runs.
 */
export function advanceProgress(
  shown: AssistantBatchProgress | null,
  report: AssistantBatchProgress,
): AssistantBatchProgress {
  const share = (value: AssistantBatchProgress) => (value.total ? value.done / value.total : 0);
  const held = shown ? (shown.share ?? share(shown)) : 0;
  return { ...report, share: Math.min(Math.max(share(report), held), 0.99) };
}

export function useBatchProgress() {
  const [batchProgress, setBatchProgress] = useState<AssistantBatchProgress | null>(null);

  const watchedRef = useRef<string | null>(null);

  const watchBatchProgress = useCallback((progressId: string) => {
    watchedRef.current = progressId;
    setBatchProgress({ total: 0, done: 0 });
    const poll = () => {
      quiltorClient.application.assistant
        .progress(progressId)
        .then((response) => {
          const report = response.progress;
          // A late answer about an earlier job would hold the bar of this one.
          if (report && watchedRef.current === progressId)
            setBatchProgress((shown) => advanceProgress(shown, report));
        })
        .catch(() => {});
    };
    void poll();
    return window.setInterval(poll, BATCH_PROGRESS_POLL_MS);
  }, []);

  const finishBatchProgress = useCallback((interval?: number) => {
    if (interval) window.clearInterval(interval);
    watchedRef.current = null;
    setBatchProgress(null);
  }, []);

  return { batchProgress, watchBatchProgress, finishBatchProgress };
}
