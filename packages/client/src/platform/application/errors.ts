import type { ApplicationErrorCategory } from "../../shared";

export type ApplicationGatewayErrorOptions = {
  category?: ApplicationErrorCategory;
  params?: Readonly<Record<string, unknown>>;
  retryable?: boolean;
  /** Server request id of the failed call, for matching the error to the server log. */
  requestId?: string;
  /** The HTTP status of the answer, where there was one. */
  status?: number;
};

const categories = new Set<ApplicationErrorCategory>([
  "unauthorized",
  "forbidden",
  "not_found",
  "conflict",
  "invalid_request",
  "invalid_response",
  "unavailable",
  "unknown",
]);

function categoryForLocalCode(code: string): ApplicationErrorCategory {
  return categories.has(code as ApplicationErrorCategory)
    ? (code as ApplicationErrorCategory)
    : "unknown";
}

export class ApplicationGatewayError extends Error {
  readonly category: ApplicationErrorCategory;
  readonly params: Readonly<Record<string, unknown>>;
  readonly retryable: boolean;
  readonly requestId: string | undefined;
  /** The HTTP status of the answer, where there was one: 502 to 504 is a gateway without a server. */
  readonly status: number | undefined;

  constructor(
    message: string,
    /** Stable transport/application contract code, when one was supplied. */
    readonly code: string = "unknown",
    options: ApplicationGatewayErrorOptions = {},
  ) {
    super(message);
    this.name = "ApplicationGatewayError";
    this.category = options.category ?? categoryForLocalCode(code);
    this.params = Object.freeze({ ...(options.params ?? {}) });
    this.retryable = options.retryable ?? false;
    this.requestId = options.requestId;
    this.status = options.status;
  }
}

/** The code of a book PDF the client stopped waiting for (T-370). */
export const BOOK_PDF_TIMEOUT_CODE = "pdf.client_timeout";

/**
 * The code of a manuscript save the client stopped waiting for, and whose arrival the server
 * could not confirm (D-F-R2-5). It is tried again only when the author asks.
 */
export const SAVE_TIMEOUT_CODE = "save.client_timeout";

/**
 * The code of a save that was never sent: the document holds a value the contract refuses, and
 * the client's own check found it. The path of the value is in `params.path` (T-700).
 */
export const SAVE_INVALID_CODE = "save.client_invalid";

/**
 * A call that never got an answer because the connection failed. The browser reports that as a
 * TypeError, and only that, but its wording differs per browser; a TypeError of our own code is
 * not one, so the HTTP adapter wraps only the network call itself (platform/http/request.ts).
 * It stays a TypeError for every caller that already handles one (T-423). Like an
 * `ApplicationGatewayError` its `message` is the author's text, chosen by the adapter; the
 * browser's own wording is only in the `cause` (T-425).
 */
export class NetworkFailure extends TypeError {
  constructor(message: string, cause: TypeError) {
    super(message, { cause });
    this.name = "NetworkFailure";
  }
}

/** Whether a comparison of versions found no place, though it was asked for more than once (T-692). */
export function isComparisonBusy(error: unknown): boolean {
  return error instanceof ApplicationGatewayError && error.code === "history.comparison_busy";
}

export function applicationErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
