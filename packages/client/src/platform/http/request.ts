import type { ApplicationErrorCategory } from "../../shared";
import { ApplicationGatewayError, NetworkFailure } from "../application";
import { askAgainWhileExporting } from "./askAgain";
import { currentMessages } from "./locale";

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

function localizedStructuredErrorMessage(
  code: string | undefined,
  params: Readonly<Record<string, unknown>> = {},
): string | undefined {
  const messages = currentMessages();
  if (code === "assistant.premium_required") return messages.errorAssistantPremiumRequired;
  if (code === "assistant.client_job_running") return messages.errorAssistantClientJobRunning;
  if (code === "assistant.client_ai_disabled") return messages.errorAssistantClientAiDisabled;
  if (code === "assistant.too_many_jobs") {
    // The server names its own limit (QUILTOR_ASSISTANT_MAX_OPEN_JOBS); without a usable number
    // the category's generic message is the honest answer.
    const limit = params.limit;
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1) return undefined;
    return messages.errorAssistantTooManyJobs.replace("{limit}", String(limit));
  }
  if (code === "document.revision_required") return messages.errorRevisionRequired;
  if (code === "storage.read_only") return messages.errorStorageReadOnly;
  if (code === "cloud.quota_exceeded") return messages.cloudQuotaExceeded;
  if (code === "cloud.read_only") return messages.cloudReadOnly;
  if (code === "cloud.account_expired") return messages.cloudAccountExpired;
  if (code === "sync.recovery_required") return messages.cloudRecoveryRequired;
  if (code === "sync.conflict" || code === "sync.stale_comparison")
    return messages.cloudStaleComparison;
  if (code === "storage.full") return messages.errorStorageFull;
  if (code === "pdf.render_busy") return messages.errorPdfRenderBusy;
  if (code === "history.comparison_busy") return messages.errorHistoryComparisonBusy;
  if (code === "server.storage_low") return messages.errorServerStorageLow;
  if (code === "storage.locked") return messages.errorStorageLocked;
  if (code === "storage.unavailable") return messages.errorStorageUnavailable;
  if (code === "storage.schema_newer") return messages.errorStorageSchemaNewer;
  if (code === "backup.preview_failed") return messages.errorBackupPreviewFailed;
  if (code === "backup_content_integrity") return messages.errorBackupContentIntegrity;
  if (code === "backup_content_unavailable") return messages.errorBackupContentUnavailable;
  // A 409 of a restore has nothing to compare, unlike a save: its own advice (T-472).
  if (code === "backup.conflicting_request") return messages.errorBackupConflictingRequest;
  if (code === "backup.restore_target_changed") return messages.errorBackupRestoreTargetChanged;
  if (code === "backup.sign_out_failed") return messages.errorBackupSignOutFailed;
  if (code === "sync.forbidden_hosted") return messages.errorSyncForbiddenHosted;
  // Retrying cannot help: the file of the world is broken (T-439).
  if (code === "world.damaged") {
    if (params.operation === "save") return messages.errorWorldDamagedSave;
    if (params.operation === "version") return messages.errorWorldDamagedVersion;
    if (params.operation === "open") return messages.errorWorldDamagedOpen;
    return messages.errorWorldDamaged;
  }
  // A preview of the example world is not synced or backed up until it is the author's.
  if (code === "world.preview") return messages.errorWorldPreview;
  if (code === "world.example_failed") return messages.errorExampleWorldFailed;
  // A hosted server bounds the worlds of one account, by count and by size (S268-9).
  if (code === "world.quota") return messages.errorWorldQuota;
  if (code === "world.preview_quota") return messages.errorPreviewQuota;
  // An earlier attempt of the same request did not finish and blocks this one (T-431).
  if (code === "world.request_claimed") return messages.errorWorldRequestClaimed;
  if (code === "server.busy") return messages.errorServerBusy;
  // A hosted server refuses operator-only routes such as installing the assistant (T-184).
  if (code === "install.forbidden_hosted") return messages.errorInstallForbiddenHosted;
  if (code === "sync.target_invalid") return messages.errorSyncTargetInvalid;
  if (code === "project_transfer.invalid_archive")
    return messages.errorProjectTransferInvalidArchive;
  if (code === "project_transfer.unsupported_version")
    return messages.errorProjectTransferUnsupportedVersion;
  if (code === "project_transfer.limit_exceeded") return messages.errorProjectTransferLimitExceeded;
  if (code === "project_transfer.invalid_asset") return messages.errorProjectTransferInvalidAsset;
  if (code === "project_transfer.publication_failed")
    return messages.errorProjectTransferPublicationFailed;
  if (code === "place_map.image_rejected") return messages.placeMapImageRejected;
  if (code === "place_map.invalid_encoding") return messages.placeMapInvalidEncoding;
  if (code === "place_map.invalid_request") return messages.placeMapInvalidRequest;
  if (code === "manuscript_import.invalid_file") return messages.errorManuscriptImportInvalidFile;
  if (code === "manuscript_import.limit_exceeded")
    return messages.errorManuscriptImportLimitExceeded;
  if (code === "manuscript_import.unsupported_content")
    return messages.errorManuscriptImportUnsupportedContent;
  if (code === "manuscript_import.tracked_changes") {
    return messages.errorManuscriptImportTrackedChanges;
  }
  if (code === "manuscript_import.invalid_selection")
    return messages.errorManuscriptImportInvalidSelection;
  if (code === "manuscript_import.preview_mismatch")
    return messages.errorManuscriptImportPreviewMismatch;
  if (code === "manuscript_import.warnings_unacknowledged")
    return messages.errorManuscriptImportWarningsUnacknowledged;
  if (code === "manuscript_import.conflicting_request")
    return messages.errorManuscriptImportConflictingRequest;
  if (code === "manuscript_import.publication_failed")
    return messages.errorManuscriptImportPublicationFailed;
  return undefined;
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
  // The export's own refusal is its answer. A sync passes on what the backup server refused,
  // and that server may have done part of the work: it is not asked again either.
  const once = input === BOOK_PDF_PATH || input.startsWith("/api/sync");
  return once ? call() : askAgainWhileExporting(call, init?.signal);
}

/** The body of a download; a connection lost on the way is a `NetworkFailure` as well. */
export function readBlob(response: Response): Promise<Blob> {
  return orNetworkFailure(() => response.blob());
}
