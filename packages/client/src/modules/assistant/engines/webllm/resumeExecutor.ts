import type { ClientEngineExecutor } from "../types";
import { gpuAnswer } from "./gpuPage";
import { platformVerdict } from "./platformCheck";
import type { RunGuard } from "./runGuard";

/** Error details the conversation words for the author (engineErrors.ts). */
export const RUN_INTERRUPTED = "page ended at work";
export const TOO_LITTLE_MEMORY = "too little memory";

/**
 * The executor for a job an earlier page left open (T-585). Nobody asked this page to load the
 * model, so it does not where that ended the page before, or where the model does not fit. The job
 * then ends with the reason, and the author's retry starts a new one.
 */
export function createResumeExecutor(
  executor: ClientEngineExecutor,
  guard: Pick<RunGuard, "check">,
  gpu: typeof gpuAnswer = gpuAnswer,
): ClientEngineExecutor {
  return {
    async execute(payload, signal, limits, onProgress) {
      if (platformVerdict(await gpu()) === "too-little-memory") {
        return { error: { code: "engine_unavailable", detail: TOO_LITTLE_MEMORY } };
      }
      if (await guard.check()) {
        return { error: { code: "engine_unavailable", detail: RUN_INTERRUPTED } };
      }
      return executor.execute(payload, signal, limits, onProgress);
    },
  };
}
