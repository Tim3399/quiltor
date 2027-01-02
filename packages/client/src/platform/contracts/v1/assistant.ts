import type { MessageKey } from "../../../i18n";
import type {
  AssistantContextClass,
  AssistantJobState,
  AssistantJobStatus,
  AssistantMessageItem,
  AssistantMode,
  AssistantProposal,
  AssistantProposalEnvelope,
  AssistantReply,
  AssistantSource,
  AssistantUsage,
  AssistantUsageShare,
  ServerAiConsent,
  ExtractionMissing,
} from "../../../modules/assistant";
import type { ApplicationErrorCategory } from "../../../shared";
import { isRecord } from "../../../shared/isRecord";

export interface AssistantReplyWireV1 {
  ok: boolean;
  message: string;
  proposals: AssistantProposal[];
  sources: AssistantSource[];
  contextClassesUsed?: AssistantContextClass[];
  messageKey?: MessageKey;
  messageParams?: Record<string, string | number>;
  messageItems?: AssistantMessageItem[];
  messageNoteKey?: MessageKey;
  proposalGroup?: { id: string; title: string; proposalIndexes: number[] };
  proposalGroups?: Array<{ id: string; proposalIndexes: number[] }>;
  proposalEnvelopes?: AssistantProposalEnvelope[];
  mode?: AssistantMode;
  extraction?: {
    chapterIds: string[];
    chapterCount: number;
    groupCount: number;
    complete?: boolean;
    missing?: unknown;
  } | null;
  agentTrace?: Array<{ step: string; [key: string]: unknown }>;
  broadScope?: { chapterCount: number; estimateSeconds: number };
  clarification?: { candidates: Array<{ id: string; name: string; kind: string }> };
  staleWorld?: { expectedRevision: number; currentRevision: number };
  staleContext?: {
    changedDocuments: string[];
    expectedRevisions: Record<string, number>;
    currentRevisions: Record<string, number>;
  };
}

export interface AssistantJobWireV1 {
  id: string;
  status: AssistantJobStatus;
  progressId?: string | null;
  result?: AssistantReplyWireV1 | null;
  error: string;
  errorType: string;
  /** Present only for a failed job on a client engine (D-T-61-30). */
  engineError?: { code: string; detail?: string };
  httpStatus?: number | null;
  interactionId?: string | null;
  cancelRequested: boolean;
  /** The kind of engine the job runs on; an older server does not say. */
  engine?: string;
  /** When the usage limit that stopped a failed job resets (T-584); null or absent otherwise. */
  resetAt?: string | null;
  /** Only on an ended extraction with kept parts and something unread (T-346). */
  resumePart?: number;
  createdAt: string;
  startedAt?: string | null;
  finishedAt?: string | null;
}

const MISSING_SCOPES: readonly string[] = ["chapter", "from", "range", "note"];
const MISSING_REASONS: readonly string[] = [
  "timeout",
  "validation",
  "engine",
  "not_picked_up",
  "too_long",
  "context_too_large",
  "stopped",
];

/** What a world extraction did not read. An unknown reason is `other`; an entry that names no
 * place is the whole chapter: naming too much is better than leaving a gap unnamed. An entry
 * without a chapter is dropped, and the list is shorter by it; our server sends none. */
function decodeMissing(value: unknown): ExtractionMissing[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item: unknown) => {
    if (item === null || typeof item !== "object") return [];
    const { chapterId, chapterTitle, scope, startsWith, reason } = item as Record<string, unknown>;
    if (typeof chapterId !== "string" || typeof chapterTitle !== "string") return [];
    const known = typeof scope === "string" && MISSING_SCOPES.includes(scope) ? scope : "chapter";
    const place = typeof startsWith === "string" && startsWith ? startsWith : undefined;
    const needsPlace = known === "from" || known === "range";
    const named = !needsPlace || place !== undefined;
    return [
      {
        chapterId,
        chapterTitle,
        scope: (named ? known : "chapter") as ExtractionMissing["scope"],
        ...(needsPlace && place !== undefined ? { startsWith: place } : {}),
        reason: (typeof reason === "string" && MISSING_REASONS.includes(reason)
          ? reason
          : "other") as ExtractionMissing["reason"],
      },
    ];
  });
}

function decodeExtraction(wire: AssistantReplyWireV1["extraction"]): AssistantReply["extraction"] {
  if (!wire) return wire;
  const { complete, missing, ...rest } = wire;
  return complete === false ? { ...rest, complete, missing: decodeMissing(missing) } : rest;
}

export function decodeAssistantReplyV1(wire: AssistantReplyWireV1): AssistantReply {
  return {
    ...wire,
    proposals: wire.proposals.map((proposal) => structuredClone(proposal)),
    sources: wire.sources.map((source) => ({ ...source, target: { ...source.target } })),
    extraction: decodeExtraction(wire.extraction),
    contextClassesUsed: wire.contextClassesUsed ? [...wire.contextClassesUsed] : undefined,
    staleContext: wire.staleContext
      ? {
          changedDocuments: [...wire.staleContext.changedDocuments],
          expectedRevisions: { ...wire.staleContext.expectedRevisions },
          currentRevisions: { ...wire.staleContext.currentRevisions },
        }
      : undefined,
    proposalEnvelopes: wire.proposalEnvelopes?.map((envelope) => ({
      ...envelope,
      proposal: structuredClone(envelope.proposal),
      evidence: envelope.evidence.map((source) => ({
        ...source,
        target: { ...source.target },
      })),
      resolution: envelope.resolution
        ? {
            ...envelope.resolution,
            candidateIds: [...envelope.resolution.candidateIds],
            candidates: envelope.resolution.candidates?.map((candidate) => ({ ...candidate })),
          }
        : undefined,
    })),
    proposalGroups: wire.proposalGroups?.map((group) => ({
      ...group,
      proposalIndexes: [...group.proposalIndexes],
    })),
    messageItems: wire.messageItems?.map((item) => ({ ...item })),
  };
}

export function decodeAssistantJobV1(
  wire: AssistantJobWireV1,
  failureCode?: ApplicationErrorCategory,
): AssistantJobState {
  const { httpStatus: _transportStatus, resetAt, ...rest } = wire;
  return {
    ...rest,
    ...(isResetTime(resetAt) ? { resetAt } : {}),
    result: wire.result ? decodeAssistantReplyV1(wire.result) : wire.result,
    failureCode,
  };
}

// GET /api/assistant/usage, contract application.assistant-usage v1 (T-584).
const RESET_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

function isResetTime(value: unknown): value is string {
  return typeof value === "string" && RESET_TIME.test(value) && !Number.isNaN(Date.parse(value));
}

function decodeShare(value: unknown): AssistantUsageShare | null {
  if (!isRecord(value)) return null;
  const { percent, resetAt } = value;
  if (typeof percent !== "number" || !Number.isInteger(percent) || percent < 0 || percent > 100)
    return null;
  return isResetTime(resetAt) ? { percent, resetAt } : null;
}

/**
 * The poll's answer while the server cannot say whether the account may use its assistant: the
 * roles are too old and a poll refreshes nothing (D-722). What is shown stays.
 */
export function isRolesUnknown(value: unknown): boolean {
  return value !== null && typeof value === "object" && "state" in value
    ? value.state === "unknown"
    : false;
}

/**
 * The usage answer, null while it is unknown; throws on anything that is not a v1 answer, so no
 * number is made up.
 */
export function decodeAssistantUsageV1(wire: unknown): AssistantUsage | null {
  if (isRecord(wire)) {
    if (wire.ok === true && isRolesUnknown(wire)) return null;
    if (wire.ok === true && wire.metered === false) return { metered: false };
    if (wire.ok === true && wire.metered === true) {
      const day = decodeShare(wire.day);
      const month = decodeShare(wire.month);
      if (day && month) return { metered: true, day, month };
    }
  }
  throw new Error("Not an assistant usage v1 answer.");
}

/** The answer of GET and POST /api/assistant/consent (T-713); throws on anything else. */
export function decodeServerAiConsentV1(wire: unknown): ServerAiConsent {
  if (isRecord(wire) && wire.ok === true) {
    if (wire.required === false) return { required: false };
    const { required, version, agreed, agreedAt } = wire;
    if (required === true && typeof version === "number" && typeof agreed === "boolean") {
      return {
        required,
        version,
        agreed,
        ...(typeof agreedAt === "string" ? { agreedAt } : {}),
      };
    }
  }
  throw new Error("Not a server AI consent answer.");
}
