import { type MessageKey, readUiLocale, type Translate, translateUiMessage } from "../../i18n";
import { ApplicationGatewayError, applicationErrorMessage, NetworkFailure } from "../../platform";
import { GPU_NOT_BACK } from "./engines/webllm/gpuReturn";
import { RUN_INTERRUPTED, TOO_LITTLE_MEMORY } from "./engines/webllm/resumeExecutor";
import type { AssistantEngineError } from "./model";

// The codes a job on the user's own engine fails with (CLIENT_FAILURE_CODES on the server).
// Each has its own words; the browser's detail goes to the console, never into the
// conversation (D-T-61-30).
const MESSAGES: Readonly<Record<string, MessageKey>> = {
  engine_unavailable: "assistantEngineErrorUnavailable",
  client_unavailable: "assistantEngineErrorClientUnavailable",
  provider_error: "assistantEngineErrorProvider",
  context_too_large: "assistantEngineErrorContextTooLarge",
  // An extraction's own failures, on any engine (T-330): the server words none of them.
  world_too_large: "assistantErrorWorldTooLarge",
  chapter_too_long: "assistantErrorChapterTooLong",
  extraction_incomplete: "assistantErrorExtractionIncomplete",
  extraction_part_failed: "assistantErrorExtractionPartFailed",
  cancelled: "requestAborted",
  client_error: "assistantEngineErrorUnknown",
};

// The codes every other job fails with (classify_assistant_error on the server), on the
// server engine or after a browser's answer was late, cut off or unusable (T-420).
const JOB_MESSAGES: Readonly<Record<string, MessageKey>> = {
  premium_required: "errorAssistantPremiumRequired",
  timeout: "assistantJobErrorTimeout",
  runtime_unavailable: "assistantJobErrorRuntimeUnavailable",
  context_too_large: "assistantJobErrorContextTooLarge",
  response_truncated: "assistantJobErrorTruncated",
  validation_error: "assistantJobErrorValidation",
  assistant_error: "assistantJobErrorUnknown",
  // The server sends these as engineError; the words are the same either way.
  world_too_large: "assistantErrorWorldTooLarge",
  chapter_too_long: "assistantErrorChapterTooLong",
  extraction_incomplete: "assistantErrorExtractionIncomplete",
  extraction_part_failed: "assistantErrorExtractionPartFailed",
};

// What the in-browser executor answers when no model is loaded (webllmExecutor.ts).
const MODEL_NOT_LOADED = "model not loaded";

function codedError(
  error: unknown,
  param: "engineError" | "jobError",
): AssistantEngineError | null {
  if (!(error instanceof ApplicationGatewayError)) return null;
  const value = error.params[param] as AssistantEngineError | undefined;
  return value && typeof value.code === "string" ? value : null;
}

/**
 * The words for a failed call outside the conversation (status, install), where no
 * translator is at hand: the unreachable server in the author's language, else the error's own.
 */
export function assistantCallErrorMessage(error: unknown): string {
  return error instanceof NetworkFailure
    ? translateUiMessage(readUiLocale(), "assistantErrorUnreachable")
    : applicationErrorMessage(error);
}

/** The message for a failed assistant request, with the failed job's code put in words. */
export function assistantErrorMessage(error: unknown, t: Translate): string {
  // The connection dropped (T-423): the browser's own wording is no use to the author.
  if (error instanceof NetworkFailure) return t("assistantErrorUnreachable");
  const engineError = codedError(error, "engineError");
  if (!engineError) {
    const jobError = codedError(error, "jobError");
    if (!jobError) return applicationErrorMessage(error);
    if (jobError.detail) console.warn("assistant job:", jobError.code, jobError.detail);
    return t(JOB_MESSAGES[jobError.code] ?? "assistantJobErrorUnknown");
  }
  if (engineError.detail) console.warn("assistant engine:", engineError.code, engineError.detail);
  if (engineError.code === "engine_unavailable" && engineError.detail === MODEL_NOT_LOADED) {
    return t("assistantEngineErrorModelNotLoaded");
  }
  if (engineError.code === "engine_unavailable" && engineError.detail === GPU_NOT_BACK) {
    return t("assistantEngineErrorGpuNotBack");
  }
  if (engineError.code === "engine_unavailable" && engineError.detail === RUN_INTERRUPTED) {
    return t("assistantEngineErrorInterrupted");
  }
  if (engineError.code === "engine_unavailable" && engineError.detail === TOO_LITTLE_MEMORY) {
    return t("assistantEngineBrowserTooLittleMemory");
  }
  return t(MESSAGES[engineError.code] ?? "assistantEngineErrorUnknown");
}
