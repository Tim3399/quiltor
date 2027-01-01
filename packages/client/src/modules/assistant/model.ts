import type { MessageKey } from "../../i18n";
import type { ApplicationErrorCategory, Workspace } from "../../shared";
import type { FigureEdge, FigureKind, FigureNode, Profile, TimelineMoment } from "../story-world";

export type AssistantContextClass = "canon" | "manuscript" | "planning";

export interface AssistantSource {
  id: string;
  kind: string;
  contextClass?: AssistantContextClass;
  title: string;
  text: string;
  target: { workspace: Workspace; id: string; boardId?: string };
  documentStatus?: "set_aside" | "deleted";
}

export type AssistantMode = "chat" | "world_extraction";

export type AssistantClaimStatus =
  | "objective_fact"
  | "narrator_claim"
  | "character_knows"
  | "character_believes"
  | "character_claims"
  | "unresolved";

export interface AssistantProposalEnvelope {
  proposal: AssistantProposal;
  evidence: AssistantSource[];
  resolution?: {
    operation: string;
    outcome: string;
    status: string;
    resolvedId?: string | null;
    candidateIds: string[];
    /** For an ambiguous element of an extraction: the elements it may be (T-344). */
    candidates?: { id: string; name: string; kind: string }[];
  };
  confidence?: number;
  claimStatus?: AssistantClaimStatus;
}

export type AssistantProposal =
  | {
      kind: "create_element";
      tempId: string;
      element: {
        type?: FigureKind;
        name?: string;
        label?: string;
        sub?: string;
        profile?: Profile;
        aliases?: FigureNode["aliases"];
      };
      /** Not from the server: the author adds it to this element instead (D-838). */
      into?: { id: string };
      /** Not from the server: the texts of the author's the author chose to replace, each
       * text by the place it was at. */
      replace?: Record<string, string>;
      /** Only in the editor's draft: the other names as typed. */
      aliasText?: string;
    }
  | {
      kind: "update_element";
      elementId: string;
      patch: Partial<Pick<FigureNode, "name" | "label" | "sub" | "profile" | "aliases">>;
      replace?: Record<string, string>;
      aliasText?: string;
    }
  | {
      kind: "create_timeline_moment";
      tempId: string;
      moment: Partial<Pick<TimelineMoment, "title" | "date" | "note">>;
      /** As for an element. */
      into?: { id: string };
      replace?: Record<string, string>;
    }
  | {
      kind: "create_relationship";
      relationship: {
        from: string;
        to: string;
        label?: string;
        directed?: boolean;
        lineStyle?: FigureEdge["lineStyle"];
        relationshipKind?: FigureEdge["relationshipKind"];
        color?: FigureEdge["color"];
        /** @deprecated Accepted only for v1 assistant responses. */
        style?: FigureEdge["style"];
      };
    }
  | {
      kind: "set_relationship_at_moment";
      relationshipId: string;
      momentId: string;
      patch: {
        label?: string;
        active?: boolean;
        directed?: boolean;
        lineStyle?: FigureEdge["lineStyle"];
        relationshipKind?: FigureEdge["relationshipKind"];
        color?: FigureEdge["color"];
        /** @deprecated Accepted only for v1 assistant responses. */
        style?: FigureEdge["style"];
      };
      replace?: Record<string, string>;
    }
  | { kind: "mark_deceased"; elementId: string; momentId: string }
  | { kind: "set_presence"; elementId: string; placeId: string; momentId?: string }
  | { kind: "arrange_elements"; strategy: "thematic" | "grid" };

export interface AssistantHistoryMessage {
  role: "user" | "assistant";
  content: string;
  references?: string[];
}

export interface AssistantMessageItem {
  key: MessageKey;
  params?: Record<string, string | number>;
}

/** A stretch of the manuscript a world extraction did not read, and why (T-416). */
export interface ExtractionMissing {
  chapterId: string;
  chapterTitle: string;
  /** The whole chapter, from a place to its end, a place in between, or its note. */
  scope: "chapter" | "from" | "range" | "note";
  /** The author's own first words of the place; for `from` and `range`. */
  startsWith?: string;
  reason:
    | "timeout"
    | "validation"
    | "engine"
    | "not_picked_up"
    | "too_long"
    | "context_too_large"
    | "stopped"
    | "other";
}

export interface AssistantReply {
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
    /** Only when something is missing, as `missing` is. */
    complete?: false;
    missing?: ExtractionMissing[];
  } | null;
  agentTrace?: Array<{ step: string; [key: string]: unknown }>;
  /** Beside the reply of a job, not part of it. */
  resume?: ExtractionResume;
  broadScope?: { chapterCount: number; estimateSeconds: number };
  clarification?: { candidates: Array<{ id: string; name: string; kind: string }> };
  staleWorld?: { expectedRevision: number; currentRevision: number };
  staleContext?: {
    changedDocuments: string[];
    expectedRevisions: Record<string, number>;
    currentRevisions: Record<string, number>;
  };
}

/** An ended extraction another run can go on from, and the part it begins with (T-346). */
export type ExtractionResume = { jobId: string; part: number };

/** Why a job on the user's own engine failed: a code to word, never text to show. */
export type AssistantEngineError = { code: string; detail?: string; resetAt?: string };

/** One window of the server engine's usage limit: the share used and when it resets (T-584). */
/** Whether this account must agree before the server AI sees its texts, and has (T-713). */
export type ServerAiConsent =
  | { required: false }
  | { required: true; version: number; agreed: boolean; agreedAt?: string };

export type AssistantUsageShare = { percent: number; resetAt: string };

/** GET /api/assistant/usage: never an amount. Unmetered for the local owner (T-584 F-584-1). */
export type AssistantUsage =
  | { metered: false }
  | { metered: true; day: AssistantUsageShare; month: AssistantUsageShare };

export type AssistantJobStatus = "queued" | "running" | "completed" | "failed" | "cancelled";

export interface AssistantJobState {
  id: string;
  status: AssistantJobStatus;
  progressId?: string | null;
  result?: AssistantReply | null;
  error: string;
  errorType: string;
  /** A client engine's failure as a code and the browser's own detail (D-T-61-30). */
  engineError?: AssistantEngineError;
  failureCode?: ApplicationErrorCategory;
  interactionId?: string | null;
  cancelRequested: boolean;
  /** The kind of engine the job runs on; an older server does not say. */
  engine?: string;
  /** When a usage limit that stopped the job resets, UTC (T-584); absent otherwise. */
  resetAt?: string;
  /** The part another run can go on from: the job kept the finished ones before it (T-346). */
  resumePart?: number;
  createdAt: string;
  startedAt?: string | null;
  finishedAt?: string | null;
}
