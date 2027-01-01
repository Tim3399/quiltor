import type { MessageKey } from "../../i18n";
import type {
  AssistantClaimStatus,
  AssistantHistoryMessage,
  AssistantMode,
  AssistantProposal,
  AssistantReply,
  ExtractionResume,
} from "./model";
import type { AssistantProposalSkipReason } from "./proposals";

export type AssistantEntry = {
  id: string;
  question: string;
  reply?: AssistantReply;
  error?: string;
  applied: number[];
  // These fields make an in-flight server job durable across drawer closes and reloads.
  requestId?: string;
  jobId?: string;
  history?: AssistantHistoryMessage[];
  chapterIds?: string[];
  runBatches?: boolean;
  progressId?: string;
  /** Why this page cannot work the running job, shown beside it while it runs (T-421). */
  jobNotice?: Extract<
    MessageKey,
    "assistantJobOtherSession" | "assistantJobRestartedTooOften" | "errorAssistantClientAiDisabled"
  >;
  mode?: AssistantMode;
  /** The ended extraction this one can go on from, with the chapters it was about (T-346). */
  resume?: ExtractionResume & { chapterIds?: string[] };
  /** The answered entry above that was asked again; it stays as it is (D-838). */
  follows?: string;
  dismissed?: number[];
  proposalEdits?: Record<number, AssistantProposal>;
  claimStatuses?: Record<number, AssistantClaimStatus>;
  /** The author's choice for an ambiguous proposal: a candidate's id or "new" (T-344). */
  candidateChoices?: Record<number, string>;
  proposalErrors?: Record<number, AssistantProposalSkipReason>;
  /** By proposal: the entries an accept left, counted while the proposal is open. */
  leftOpen?: Record<number, number>;
};

export type AssistantBatchProgress = {
  total: number;
  done: number;
  /** How full the bar is drawn, held so it never goes back (T-530); the numbers follow the report. */
  share?: number;
  labelKey?: MessageKey;
  labelParams?: Record<string, string | number>;
};

export type AssistantSendOptions = {
  batch?: boolean;
  mode?: AssistantMode;
  chapterIds?: string[];
};
