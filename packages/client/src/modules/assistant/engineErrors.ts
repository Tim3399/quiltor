import { type MessageKey, readUiLocale, type Translate, translateUiMessage } from "../../i18n";
import { ApplicationGatewayError, applicationErrorMessage, NetworkFailure } from "../../platform";
import { formatMoment } from "../../shared/formatMoment";
import {
  PROVIDER_BAD_REQUEST,
  PROVIDER_BUSY,
  PROVIDER_CONTEXT,
  PROVIDER_EMPTY_ANSWER,
  PROVIDER_KEY_MISSING,
  PROVIDER_NOT_ANSWERING,
  PROVIDER_UNKNOWN_MODEL,
} from "./engines/cloud/cloudErrors";
import { GPU_NO_ANSWER, GPU_NOT_BACK, GPU_SILENT } from "./engines/webllm/gpuReturn";
import { DOWNLOAD_SILENT, LOAD_SILENT } from "./engines/webllm/modelStore";
import { RUN_INTERRUPTED, TOO_LITTLE_MEMORY } from "./engines/webllm/resumeExecutor";
import { ANSWER_NOT_DONE, LOAD_NOT_DONE } from "./engines/webllm/webllmExecutor";
import type { AssistantEngineError } from "./model";
import { SaveStuck } from "./onceSaved";

// The codes a job on the user's own engine fails with (CLIENT_FAILURE_CODES on the server).
// Each has its own words; the browser's detail goes to the console, never into the
// conversation (D-T-61-30).
const MESSAGES: Readonly<Record<string, MessageKey>> = {
  engine_unavailable: "assistantEngineErrorUnavailable",
  client_unavailable: "assistantEngineErrorClientUnavailable",
  provider_error: "assistantEngineErrorProvider",
  context_too_large: "assistantEngineErrorContextTooLarge",
  // An extraction's own failures, on any engine (T-330): the server words none of them.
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
  consent_required: "errorAssistantConsentRequired",
  timeout: "assistantJobErrorTimeout",
  runtime_unavailable: "assistantJobErrorRuntimeUnavailable",
  context_too_large: "assistantJobErrorContextTooLarge",
  response_truncated: "assistantJobErrorTruncated",
  validation_error: "assistantJobErrorValidation",
  assistant_error: "assistantJobErrorUnknown",
  // The server AI on a provider's API (T-712): it is busy, or the model declined.
  engine_busy: "assistantJobErrorBusy",
  response_refused: "assistantJobErrorRefused",
  // The server sends these as engineError; the words are the same either way.
  chapter_too_long: "assistantErrorChapterTooLong",
  extraction_incomplete: "assistantErrorExtractionIncomplete",
  extraction_part_failed: "assistantErrorExtractionPartFailed",
  // A usage limit of a hosted server (T-584): refused at submit, or the job stopped on it.
  "assistant.quota_exceeded": "assistantUsageQuota",
  "assistant.budget_exhausted": "assistantUsageBudget",
  "assistant.account_blocked": "assistantUsageBlocked",
  "assistant.usage_unavailable": "assistantUsageUnavailable",
};

/**
 * A usage refusal is a dotted `assistant.` code with words above: its words go on with the reset
 * time and, where one is offered, the browser engine (T-584).
 */
function isUsageRefusal(code: string): boolean {
  return code.startsWith("assistant.") && Object.hasOwn(JOB_MESSAGES, code);
}

// What the in-browser executor answers when no model is loaded (webllmExecutor.ts).
const MODEL_NOT_LOADED = "model not loaded";

// The details that have words of their own, whatever their code.
const DETAIL_MESSAGES: Readonly<Record<string, MessageKey>> = {
  [MODEL_NOT_LOADED]: "assistantEngineErrorModelNotLoaded",
  [LOAD_NOT_DONE]: "assistantEngineErrorLoadNotDone",
  [ANSWER_NOT_DONE]: "assistantEngineErrorAnswerNotDone",
  [LOAD_SILENT]: "assistantEngineErrorLoadSilent",
  [DOWNLOAD_SILENT]: "assistantEngineErrorDownloadSilent",
  [GPU_NOT_BACK]: "assistantEngineErrorGpuNotBack",
  [GPU_SILENT]: "assistantEngineErrorGpuSilent",
  [GPU_NO_ANSWER]: "assistantEngineErrorGpuNoAnswer",
  [RUN_INTERRUPTED]: "assistantEngineErrorInterrupted",
  [TOO_LITTLE_MEMORY]: "assistantEngineBrowserTooLittleMemory",
  [PROVIDER_NOT_ANSWERING]: "assistantProviderErrorNotAnswering",
  [PROVIDER_BUSY]: "assistantProviderErrorBusy",
  [PROVIDER_BAD_REQUEST]: "assistantProviderErrorBadRequest",
  [PROVIDER_UNKNOWN_MODEL]: "assistantProviderErrorUnknownModel",
  [PROVIDER_EMPTY_ANSWER]: "assistantProviderErrorEmptyAnswer",
  [PROVIDER_KEY_MISSING]: "assistantProviderErrorKeyMissing",
  [PROVIDER_CONTEXT]: "assistantJobErrorContextTooLarge",
};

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

/**
 * The words for a usage refusal: why, when the server engine is back (when the server says), and
 * that the browser engine is not affected, where there is one to turn to (T-584, D-711).
 */
function usageRefusalMessage(
  code: string,
  resetAt: unknown,
  t: Translate,
  browserOffered: boolean,
): string {
  const parts = [t(JOB_MESSAGES[code])];
  if (typeof resetAt === "string" && !Number.isNaN(Date.parse(resetAt))) {
    parts.push(t("assistantUsageResetAt", { time: formatMoment(resetAt, readUiLocale()) }));
  }
  if (browserOffered) parts.push(t("assistantUsageBrowserUnaffected"));
  return parts.join(" ");
}

/**
 * The message for a failed assistant request, with the failed job's code put in words.
 * `browserOffered` says whether the in-browser engine can be picked here.
 */
export function assistantErrorMessage(
  error: unknown,
  t: Translate,
  browserOffered = false,
): string {
  // The connection dropped (T-423): the browser's own wording is no use to the author.
  if (error instanceof NetworkFailure) return t("assistantErrorUnreachable");
  if (error instanceof SaveStuck) return t("assistantErrorSaveStuck");
  // Refused at submit: the code and its resetAt are the answer's own (T-584).
  if (error instanceof ApplicationGatewayError && isUsageRefusal(error.code)) {
    return usageRefusalMessage(error.code, error.params.resetAt, t, browserOffered);
  }
  const engineError = codedError(error, "engineError");
  if (!engineError) {
    const jobError = codedError(error, "jobError");
    if (!jobError) return applicationErrorMessage(error);
    if (jobError.detail) console.warn("assistant job:", jobError.code, jobError.detail);
    if (isUsageRefusal(jobError.code)) {
      return usageRefusalMessage(jobError.code, jobError.resetAt, t, browserOffered);
    }
    if (jobError.code === "engine_busy" && jobError.resetAt) {
      const time = formatMoment(jobError.resetAt, readUiLocale());
      return `${t("assistantJobErrorBusy")} ${t("assistantJobBusyRetryAt", { time })}`;
    }
    return t(JOB_MESSAGES[jobError.code] ?? "assistantJobErrorUnknown");
  }
  if (engineError.detail) console.warn("assistant engine:", engineError.code, engineError.detail);
  const { detail } = engineError;
  if (detail && Object.hasOwn(DETAIL_MESSAGES, detail)) return t(DETAIL_MESSAGES[detail]);
  return t(MESSAGES[engineError.code] ?? "assistantEngineErrorUnknown");
}
