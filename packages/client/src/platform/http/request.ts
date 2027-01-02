import { translateUiMessage } from "../../i18n";
import type { ApplicationErrorCategory } from "../../shared";
import { ApplicationGatewayError, NetworkFailure } from "../application";
import { askAgainWhileExporting } from "./askAgain";
import { currentMessages, currentUiLocale } from "./locale";

export { newRequestKey } from "../application/requestKeys";

export const BOOK_PDF_PATH = "/api/book.pdf";

export type HttpApplicationState = {
  activeWorldId: string;
  selectionGeneration: number;
  revisions: { manuscript: number; figures: number; storyboards: number };
};

export function createHttpApplicationState(): HttpApplicationState {
  return {
    activeWorldId: "",
    selectionGeneration: 0,
    revisions: { manuscript: 0, figures: 0, storyboards: 0 },
  };
}

export type HttpWorldSelection = {
  worldId: string;
  generation: number;
};

export function selectWorld(state: HttpApplicationState, worldId: string): void {
  state.activeWorldId = worldId;
  state.selectionGeneration += 1;
  state.revisions = { manuscript: 0, figures: 0, storyboards: 0 };
}

export function currentWorldSelection(state: HttpApplicationState): HttpWorldSelection {
  return { worldId: state.activeWorldId, generation: state.selectionGeneration };
}

export function isCurrentWorldSelection(
  state: HttpApplicationState,
  selection: HttpWorldSelection,
): boolean {
  return (
    state.activeWorldId === selection.worldId && state.selectionGeneration === selection.generation
  );
}

export function withSelectedWorldQuery(selection: HttpWorldSelection, url: string): string {
  if (!selection.worldId) return url;
  return `${url}${url.includes("?") ? "&" : "?"}world=${encodeURIComponent(selection.worldId)}`;
}

export function withWorldQuery(state: HttpApplicationState, url: string): string {
  return withSelectedWorldQuery(currentWorldSelection(state), url);
}

export function withWorldBody<T extends object>(
  state: HttpApplicationState,
  data: T,
): T & { worldId?: string } {
  return state.activeWorldId ? { ...data, worldId: state.activeWorldId } : data;
}

export function applicationCodeForHttpStatus(
  status: number | null | undefined,
): ApplicationErrorCategory {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 409) return "conflict";
  if (status === 400 || status === 422 || status === 428) return "invalid_request";
  if (status != null && status >= 500) return "unavailable";
  return "unknown";
}

type StructuredApplicationError = {
  code: string;
  params: Readonly<Record<string, unknown>>;
  retryable: boolean;
};

function localizedApplicationErrorMessage(category: ApplicationErrorCategory): string {
  const messages = currentMessages();
  const messageByCategory = {
    unauthorized: messages.errorUnauthorized,
    forbidden: messages.errorForbidden,
    not_found: messages.errorNotFound,
    conflict: messages.errorConflict,
    invalid_request: messages.errorInvalidRequest,
    invalid_response: messages.errorInvalidResponse,
    unavailable: messages.errorUnavailable,
    unknown: messages.errorUnknown,
  } satisfies Record<ApplicationErrorCategory, string>;
  return messageByCategory[category];
}

/** The codes that are worded without a look at their parameters. */
const MESSAGE_OF_CODE = new Map<string, keyof ReturnType<typeof currentMessages>>([
  ["assistant.premium_required", "errorAssistantPremiumRequired"],
  ["assistant.consent_required", "errorAssistantConsentRequired"],
  ["assistant.consent_outdated", "errorAssistantConsentOutdated"],
  ["assistant.client_job_running", "errorAssistantClientJobRunning"],
  ["assistant.client_ai_disabled", "errorAssistantClientAiDisabled"],
  ["document.revision_required", "errorRevisionRequired"],
  ["storage.read_only", "errorStorageReadOnly"],
  ["cloud.quota_exceeded", "cloudQuotaExceeded"],
  ["cloud.read_only", "cloudReadOnly"],
  ["cloud.account_expired", "cloudAccountExpired"],
  ["sync.recovery_required", "cloudRecoveryRequired"],
  ["sync.conflict", "cloudStaleComparison"],
  ["sync.stale_comparison", "cloudStaleComparison"],
  ["storage.full", "errorStorageFull"],
  ["pdf.render_busy", "errorPdfRenderBusy"],
  ["history.comparison_busy", "errorHistoryComparisonBusy"],
  ["history.comparison_unavailable", "errorHistoryComparisonUnavailable"],
  ["server.storage_low", "errorServerStorageLow"],
  ["storage.locked", "errorStorageLocked"],
  ["storage.unavailable", "errorStorageUnavailable"],
  ["storage.schema_newer", "errorStorageSchemaNewer"],
  ["backup.preview_failed", "errorBackupPreviewFailed"],
  ["backup_content_integrity", "errorBackupContentIntegrity"],
  ["backup_content_unavailable", "errorBackupContentUnavailable"],
  // A 409 of a restore has nothing to compare, unlike a save: its own advice (T-472).
  ["backup.conflicting_request", "errorBackupConflictingRequest"],
  ["backup.restore_target_changed", "errorBackupRestoreTargetChanged"],
  ["backup.sign_out_failed", "errorBackupSignOutFailed"],
  ["sync.forbidden_hosted", "errorSyncForbiddenHosted"],
  // A preview of the example world is not synced or backed up until it is the author's.
  ["world.preview", "errorWorldPreview"],
  ["world.example_failed", "errorExampleWorldFailed"],
  // A hosted server bounds the worlds of one account, by count and by size (S268-9).
  ["world.quota", "errorWorldQuota"],
  ["world.preview_quota", "errorPreviewQuota"],
  // An earlier attempt of the same request did not finish and blocks this one (T-431).
  ["world.request_claimed", "errorWorldRequestClaimed"],
  ["server.busy", "errorServerBusy"],
  // A hosted server refuses operator-only routes such as installing the assistant (T-184).
  ["install.forbidden_hosted", "errorInstallForbiddenHosted"],
  ["sync.target_invalid", "errorSyncTargetInvalid"],
  ["project_transfer.invalid_archive", "errorProjectTransferInvalidArchive"],
  ["project_transfer.unsupported_version", "errorProjectTransferUnsupportedVersion"],
  ["project_transfer.limit_exceeded", "errorProjectTransferLimitExceeded"],
  ["project_transfer.invalid_asset", "errorProjectTransferInvalidAsset"],
  ["project_transfer.publication_failed", "errorProjectTransferPublicationFailed"],
  ["place_map.image_rejected", "placeMapImageRejected"],
  ["place_map.invalid_encoding", "placeMapInvalidEncoding"],
  ["place_map.invalid_request", "placeMapInvalidRequest"],
  ["manuscript_import.invalid_file", "errorManuscriptImportInvalidFile"],
  ["manuscript_import.limit_exceeded", "errorManuscriptImportLimitExceeded"],
  ["manuscript_import.unsupported_content", "errorManuscriptImportUnsupportedContent"],
  ["manuscript_import.tracked_changes", "errorManuscriptImportTrackedChanges"],
  ["manuscript_import.invalid_selection", "errorManuscriptImportInvalidSelection"],
  ["manuscript_import.preview_mismatch", "errorManuscriptImportPreviewMismatch"],
  ["manuscript_import.warnings_unacknowledged", "errorManuscriptImportWarningsUnacknowledged"],
  ["manuscript_import.conflicting_request", "errorManuscriptImportConflictingRequest"],
  ["manuscript_import.publication_failed", "errorManuscriptImportPublicationFailed"],
]);

function localizedStructuredErrorMessage(
  code: string | undefined,
  params: Readonly<Record<string, unknown>> = {},
): string | undefined {
  if (code === undefined) return undefined;
  const messages = currentMessages();
  if (code === "assistant.too_many_jobs") {
    // The server names its own limit (QUILTOR_ASSISTANT_MAX_OPEN_JOBS); without a usable number
    // the category's generic message is the honest answer.
    const limit = params.limit;
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1) return undefined;
    return translateUiMessage(currentUiLocale(), "errorAssistantTooManyJobs", { limit });
  }
  if (code === "assistant.rate_limited") {
    // The wait the server names (T-713).
    const seconds = params.retryAfter;
    if (typeof seconds !== "number" || !Number.isInteger(seconds) || seconds < 1) return undefined;
    return messages.errorAssistantRateLimited.replace("{seconds}", String(seconds));
  }
  // Retrying cannot help: the file of the world is broken (T-439).
  if (code === "world.damaged") {
    if (params.operation === "save") return messages.errorWorldDamagedSave;
    if (params.operation === "version") return messages.errorWorldDamagedVersion;
    if (params.operation === "open") return messages.errorWorldDamagedOpen;
    return messages.errorWorldDamaged;
  }
  const key = MESSAGE_OF_CODE.get(code);
  return key && messages[key];
}

// Same pattern the server accepts for an incoming X-Request-Id (structured-error/v1).
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{8,64}$/;

function validRequestId(value: unknown): string | undefined {
  return typeof value === "string" && REQUEST_ID_PATTERN.test(value) ? value : undefined;
}

function bodyRequestId(value: unknown): string | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const candidate = (value as Record<string, unknown>).error;
  if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate)) {
    return undefined;
  }
  return validRequestId((candidate as Record<string, unknown>).requestId);
}

function structuredApplicationError(value: unknown): StructuredApplicationError | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const envelope = value as Record<string, unknown>;
  const candidate = envelope.error;
  if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate)) return null;
  const record = candidate as Record<string, unknown>;
  if (
    typeof record.code !== "string" ||
    !/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/.test(record.code)
  ) {
    return null;
  }
  const params = record.params;
  if (
    params !== undefined &&
    (params === null || typeof params !== "object" || Array.isArray(params))
  ) {
    return null;
  }
  if (record.retryable !== undefined && typeof record.retryable !== "boolean") return null;
  return {
    code: record.code,
    params: (params as Readonly<Record<string, unknown>> | undefined) ?? {},
    retryable: record.retryable === true,
  };
}

/** A `429`'s `Retry-After` in seconds as `params.retryAfter`, so callers can wait as asked. */
function withRetryAfter(
  response: Response,
  params: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, unknown>> | undefined {
  const seconds = Number(response.headers?.get("Retry-After") ?? Number.NaN);
  if (response.status !== 429 || !Number.isFinite(seconds) || seconds < 0) return params;
  return { ...params, retryAfter: seconds };
}

export function invalidResponse(): never {
  throw new ApplicationGatewayError(currentMessages().errorInvalidResponse, "invalid_response", {
    category: "invalid_response",
  });
}

export function safeCount(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0) invalidResponse();
  return Number(value);
}

/** Chunked: spreading a multi-megabyte array into one call overflows the call stack. */
export async function base64(content: Blob): Promise<string> {
  const bytes = new Uint8Array(await content.arrayBuffer());
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return globalThis.btoa(binary);
}

export function httpResponseError(response: Response, data: unknown): ApplicationGatewayError {
  const category = applicationCodeForHttpStatus(response.status);
  const structured = structuredApplicationError(data);
  return new ApplicationGatewayError(
    localizedStructuredErrorMessage(structured?.code, structured?.params) ??
      localizedApplicationErrorMessage(category),
    structured?.code ?? category,
    {
      category,
      params: withRetryAfter(response, structured?.params),
      retryable: structured?.retryable ?? response.status >= 500,
      requestId: bodyRequestId(data) ?? validRequestId(response.headers?.get("X-Request-Id")),
      status: response.status,
    },
  );
}

export async function readJson(response: Response): Promise<unknown> {
  return response.json().catch(() => null);
}

/** `readJson` that tells of every piece of the body as it arrives. */
async function readJsonInPieces(response: Response, onPiece: () => void): Promise<unknown> {
  if (!response.body) return readJson(response);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(text + decoder.decode());
      onPiece();
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    return null;
  }
}

/** Serialize before delegating, preserving synchronous JSON serialization errors. */
export function postJson<T>(
  url: string,
  body: unknown,
  ...optional: [signal?: AbortSignal, headers?: Readonly<Record<string, string>>]
): Promise<T> {
  const init: RequestInit = {
    method: "POST",
    headers: { "Content-Type": "application/json", ...optional[1] },
    body: JSON.stringify(body),
  };
  // Preserve the caller's distinction between omitted and explicitly undefined signals.
  if (optional.length === 1 || optional[0]) init.signal = optional[0];
  return requestJson<T>(url, init);
}

/**
 * Small shared HTTP boundary. Port-specific decoders remain with their owning adapter.
 * `onArriving` is told when the answer begins and of every piece of it.
 */
export async function requestJson<T>(
  url: string,
  init?: RequestInit,
  onArriving?: () => void,
): Promise<T> {
  const response = await fetchOrFail(url, { cache: "no-store", ...init });
  onArriving?.();
  const data = await (onArriving ? readJsonInPieces(response, onArriving) : readJson(response));
  if (!response.ok) throw httpResponseError(response, data);
  return data as T;
}

/** A TypeError of the network call itself becomes a `NetworkFailure`; an abort passes as it is. */
async function orNetworkFailure<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof TypeError) {
      throw new NetworkFailure(currentMessages().errorUnreachable, error);
    }
    throw error;
  }
}

/**
 * `fetch` for every call whose failure the author may read: a lost connection comes out as a
 * `NetworkFailure` (T-425). `networkCalls.test.ts` names the few calls that may go without it.
 */
export function fetchOrFail(input: string, init?: RequestInit): Promise<Response> {
  const call = () => orNetworkFailure(() => fetch(input, init));
  // The export's own refusal is its answer.
  return input === BOOK_PDF_PATH ? call() : askAgainWhileExporting(call, init?.signal);
}

/** The body of a download; a connection lost on the way is a `NetworkFailure` as well. */
export function readBlob(response: Response): Promise<Blob> {
  return orNetworkFailure(() => response.blob());
}
