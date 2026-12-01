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
  ExtractionMissing,
} from "../../../modules/assistant";
import type { ApplicationErrorCategory } from "../../../shared";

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
  "world_too_large",
  "stopped",
];

/** What a world extraction did not read. An unknown reason is `other`; an entry that names no
 * place is the whole chapter: naming too much is better than leaving a gap unnamed. */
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
  if (complete !== false) return rest;
  const decoded = decodeMissing(missing);
  const unreadable = Array.isArray(missing) && decoded.length < missing.length;
  return {
    ...rest,
    complete,
    missing: decoded,
    ...(unreadable ? { missingUnreadable: true as const } : {}),
  };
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
  const { httpStatus: _transportStatus, ...rest } = wire;
  return {
    ...rest,
    result: wire.result ? decodeAssistantReplyV1(wire.result) : wire.result,
    failureCode,
  };
}
