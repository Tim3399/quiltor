// GET /api/assistant/relay/next and POST /api/assistant/relay/answer (T-61 part 3).
// The decoder never throws: an answer that is not a ticket is treated as no ticket.

/** The server's hard limit on an answer body (MAX_ANSWER_BYTES, 256 KiB). */
const RELAY_MAX_ANSWER_BYTES = 262_144;

export type RelayEngineV1 = { kind: string; provider?: string; grammar?: boolean };

export type RelayRequestV1 = {
  ticket: string;
  seq: number;
  /** The job's engine as the server stores it (EngineChoice.public()). */
  engine: RelayEngineV1;
  payload: Record<string, unknown>;
  limits: { maxOutputBytes: number; answerBySeconds: number };
};

export type RelayAnswerV1 = {
  ticket: string;
  seq: number;
} & (
  | {
      output: {
        content: string;
        finishReason: "stop" | "length";
        usage?: { promptTokens?: number; completionTokens?: number };
      };
    }
  | { error: { code: string; status?: number; detail?: string } }
  // No answer yet: the model wrote on, and the ticket stays open a while longer (T-585).
  | { progress: true }
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function positive(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function decodeRelayEngineV1(value: unknown): RelayEngineV1 | null {
  if (!isRecord(value) || typeof value.kind !== "string") return null;
  return {
    kind: value.kind,
    ...(typeof value.provider === "string" ? { provider: value.provider } : {}),
    ...(typeof value.grammar === "boolean" ? { grammar: value.grammar } : {}),
  };
}

/** The engine of a job taken up again (POST /api/assistant/relay/resume), or null (T-421). */
export function decodeRelayResumeV1(value: unknown): RelayEngineV1 | null {
  return isRecord(value) && value.ok === true ? decodeRelayEngineV1(value.engine) : null;
}

export function decodeRelayRequestV1(value: unknown): RelayRequestV1 | null {
  if (!isRecord(value) || value.ok !== true || !isRecord(value.request)) return null;
  const request = value.request;
  const engine = decodeRelayEngineV1(request.engine);
  if (
    !engine ||
    typeof request.ticket !== "string" ||
    typeof request.seq !== "number" ||
    !Number.isInteger(request.seq) ||
    !isRecord(request.payload)
  ) {
    return null;
  }
  const limits = isRecord(request.limits) ? request.limits : {};
  return {
    ticket: request.ticket,
    seq: request.seq,
    engine,
    payload: request.payload,
    limits: {
      // Never more than the server takes, whatever a ticket claims.
      maxOutputBytes: Math.min(
        positive(limits.maxOutputBytes, RELAY_MAX_ANSWER_BYTES),
        RELAY_MAX_ANSWER_BYTES,
      ),
      answerBySeconds: positive(limits.answerBySeconds, 60),
    },
  };
}
