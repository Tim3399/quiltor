import type { ApplicationErrorCategory } from "../../shared";

export type ApplicationGatewayErrorOptions = {
  category?: ApplicationErrorCategory;
  params?: Readonly<Record<string, unknown>>;
  retryable?: boolean;
  /** Server request id of the failed call, for matching the error to the server log. */
  requestId?: string;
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
  }
}

/** The code of a book PDF the client stopped waiting for (T-370). */
export const BOOK_PDF_TIMEOUT_CODE = "pdf.client_timeout";

/**
 * A call that never got an answer because the connection failed. The browser reports that as a
 * TypeError, and only that, but its wording differs per browser; a TypeError of our own code is
 * not one, so the HTTP adapter wraps only the network call itself (platform/http/request.ts).
 * It stays a TypeError with the same message and the original as `cause`, for every caller
 * that already handles one (T-423).
 */
export class NetworkFailure extends TypeError {
  constructor(cause: TypeError) {
    super(cause.message, { cause });
  }
}

export function applicationErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
