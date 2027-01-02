import { isRecord } from "../../../../shared/isRecord";
import type { ClientEngineResult } from "../types";
import {
  PROVIDER_BAD_REQUEST,
  PROVIDER_BUSY,
  PROVIDER_CONTEXT,
  PROVIDER_EMPTY_ANSWER,
  PROVIDER_KEY_REFUSED,
  PROVIDER_NOT_ANSWERING,
  PROVIDER_UNKNOWN_MODEL,
} from "./cloudErrors";

/** The server's request body, as far as a dialect reads it. */
export type ModelRequest = Record<string, unknown>;

/** How one provider wants the request and words its answer (T-264). */
export type CloudDialect = {
  /** `ownModel`: the author named the model, so nothing is known about it. */
  request(payload: ModelRequest, model: string, ownModel: boolean): Record<string, unknown>;
  answer(body: unknown): ClientEngineResult;
  failure(status: number, body: unknown): ClientEngineResult;
  /** Only where the JSON schema goes along as the answer's format: whether that was refused. */
  refusedSchema?(status: number, body: unknown): boolean;
  /** The same request with the schema in its instructions instead. */
  schemaInText?(payload: ModelRequest): ModelRequest;
};

/**
 * What a model that thinks first may use for that, on top of the answer: providers count it
 * towards the same limit, and a model the author named may not let it be switched off.
 */
export const THINKING_ROOM = 8000;

export function outputLimit(payload: ModelRequest, ownModel: boolean): number {
  const asked = typeof payload.max_tokens === "number" ? payload.max_tokens : 2000;
  return ownModel ? asked + THINKING_ROOM : asked;
}

/** The error of a provider's body, or an empty one. */
export function errorOf(body: unknown): Record<string, unknown> {
  return isRecord(body) && isRecord(body.error) ? body.error : {};
}

/** An answer that came whole and says nothing: a refusal, or no text. */
export function emptyAnswer(): ClientEngineResult {
  // The status tells the relay loop that nothing was cut off on the way.
  return { error: { code: "provider_error", status: 502, detail: PROVIDER_EMPTY_ANSWER } };
}

export function tooLarge(status: number): ClientEngineResult {
  return { error: { code: "context_too_large", status, detail: PROVIDER_CONTEXT } };
}

/** What a status means at every provider; a dialect looks at its own error codes first. */
export function failureOf(status: number): ClientEngineResult {
  if (status >= 500 || status === 408) {
    return { error: { code: "engine_unavailable", status, detail: PROVIDER_NOT_ANSWERING } };
  }
  const detail =
    status === 401 || status === 403
      ? PROVIDER_KEY_REFUSED
      : // 402 is a used-up balance, which the words for 429 name as well.
        status === 429 || status === 402
        ? PROVIDER_BUSY
        : status === 404
          ? PROVIDER_UNKNOWN_MODEL
          : PROVIDER_BAD_REQUEST;
  return { error: { code: "provider_error", status, detail } };
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** A model told to write JSON and not held to it likes to put a code fence around it. */
function withoutFence(text: string): string {
  return /^\s*```(?:json)?\s*\n([\s\S]*?)\n?\s*```\s*$/.exec(text)?.[1] ?? text;
}

export function textAnswer(
  text: string,
  cutOff: boolean,
  promptTokens: unknown,
  completionTokens: unknown,
): ClientEngineResult {
  if (!text.trim()) return emptyAnswer();
  return {
    content: withoutFence(text),
    finishReason: cutOff ? "length" : "stop",
    usage: { promptTokens: count(promptTokens), completionTokens: count(completionTokens) },
  };
}
