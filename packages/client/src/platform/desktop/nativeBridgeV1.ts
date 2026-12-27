import { randomId } from "../../shared/id";
import { isRecord } from "../../shared/isRecord";

const NATIVE_BRIDGE_VERSION = 1 as const;
const FILE_SAVE_OPERATION = "file.save" as const;
const SESSION_REOPEN_OPERATION = "session.reopen" as const;
const BROWSER_OPEN_OPERATION = "browser.open" as const;

interface NativeBridgeError {
  code: string;
  params?: { supported: 1 } | { operation: string };
  retryable: boolean;
}

interface FileSavePayload {
  name: string;
  content: string;
  encoding: "base64";
}

/** What the desktop shell answers: how the operation ended, or why it did not. */
type StatusResponse<Status extends string> =
  | { version: typeof NATIVE_BRIDGE_VERSION; id: string; ok: true; result: { status: Status } }
  | { version: typeof NATIVE_BRIDGE_VERSION; id: string; ok: false; error: NativeBridgeError };

export type FileSaveResponse = StatusResponse<"saved" | "cancelled">;
export type BrowserOpenResponse = StatusResponse<"opened">;

export interface FileSaveRequest {
  version: typeof NATIVE_BRIDGE_VERSION;
  id: string;
  operation: typeof FILE_SAVE_OPERATION;
  payload: FileSavePayload;
}

export interface SessionReopenRequest {
  version: typeof NATIVE_BRIDGE_VERSION;
  id: string;
  operation: typeof SESSION_REOPEN_OPERATION;
  payload: Record<string, never>;
}

export interface BrowserOpenRequest {
  version: typeof NATIVE_BRIDGE_VERSION;
  id: string;
  operation: typeof BROWSER_OPEN_OPERATION;
  payload: { url: string };
}

export interface NativeBridgeV1 {
  invoke(request: FileSaveRequest | SessionReopenRequest | BrowserOpenRequest): Promise<unknown>;
}

export function nextNativeRequestId(): string {
  return randomId();
}

export function fileSaveRequest(id: string, name: string, content: string): FileSaveRequest {
  return {
    version: NATIVE_BRIDGE_VERSION,
    id,
    operation: FILE_SAVE_OPERATION,
    payload: { name, content, encoding: "base64" },
  };
}

export function sessionReopenRequest(id: string): SessionReopenRequest {
  return { version: NATIVE_BRIDGE_VERSION, id, operation: SESSION_REOPEN_OPERATION, payload: {} };
}

export function browserOpenRequest(id: string, url: string): BrowserOpenRequest {
  return {
    version: NATIVE_BRIDGE_VERSION,
    id,
    operation: BROWSER_OPEN_OPERATION,
    payload: { url },
  };
}

function hasOnlyKeys(value: Record<string, unknown>, expected: string[]): boolean {
  const keys = Object.keys(value);
  return keys.length === expected.length && expected.every((key) => Object.hasOwn(value, key));
}

function isNativeBridgeError(value: unknown): value is NativeBridgeError {
  return (
    isRecord(value) &&
    Object.keys(value).every((key) => ["code", "params", "retryable"].includes(key)) &&
    typeof value.code === "string" &&
    value.code.length >= 3 &&
    value.code.length <= 128 &&
    /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/.test(value.code) &&
    (value.params === undefined ||
      (isRecord(value.params) &&
        ((hasOnlyKeys(value.params, ["supported"]) && value.params.supported === 1) ||
          (hasOnlyKeys(value.params, ["operation"]) &&
            typeof value.params.operation === "string" &&
            value.params.operation.length >= 1 &&
            value.params.operation.length <= 128)))) &&
    typeof value.retryable === "boolean"
  );
}

function parseStatusResponse<Status extends string>(
  value: unknown,
  requestId: string,
  statuses: readonly Status[],
): StatusResponse<Status> | null {
  if (!isRecord(value) || value.version !== NATIVE_BRIDGE_VERSION || value.id !== requestId) {
    return null;
  }
  const answer = { version: NATIVE_BRIDGE_VERSION, id: requestId };
  if (value.ok === true && hasOnlyKeys(value, ["version", "id", "ok", "result"])) {
    const { result } = value;
    if (!isRecord(result) || !hasOnlyKeys(result, ["status"])) return null;
    const status = statuses.find((known) => known === result.status);
    return status === undefined ? null : { ...answer, ok: true, result: { status } };
  }
  if (value.ok === false && hasOnlyKeys(value, ["version", "id", "ok", "error"])) {
    return isNativeBridgeError(value.error) ? { ...answer, ok: false, error: value.error } : null;
  }
  return null;
}

export function parseFileSaveResponse(value: unknown, requestId: string): FileSaveResponse | null {
  return parseStatusResponse(value, requestId, ["saved", "cancelled"]);
}

export function parseBrowserOpenResponse(
  value: unknown,
  requestId: string,
): BrowserOpenResponse | null {
  return parseStatusResponse(value, requestId, ["opened"]);
}

/** The one-time open code of a `session.reopen` answer, or null for anything else. */
export function parseSessionReopenResponse(value: unknown, requestId: string): string | null {
  if (
    !isRecord(value) ||
    value.version !== NATIVE_BRIDGE_VERSION ||
    value.id !== requestId ||
    value.ok !== true ||
    !hasOnlyKeys(value, ["version", "id", "ok", "result"]) ||
    !isRecord(value.result) ||
    !hasOnlyKeys(value.result, ["code"])
  ) {
    return null;
  }
  const { code } = value.result;
  return typeof code === "string" && code.length > 0 && code.length <= 256 ? code : null;
}
