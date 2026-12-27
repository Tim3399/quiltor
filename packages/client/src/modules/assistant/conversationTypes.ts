import type { MessageKey } from "../../i18n";
import type { AssistantProposalSkipReason } from "./proposals";
import type {
  AssistantClaimStatus,
  AssistantHistoryMessage,
  AssistantMode,
  AssistantProposal,
  AssistantReply,
  ExtractionResume,
} from "./model";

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
  /** The earlier reply while its extraction runs again; the author's marks are its marks. */
  before?: AssistantReply;
  /** The entry whose extraction was sent again, when the answer stands below it (D-827). */
  follows?: string;
  dismissed?: number[];
  proposalEdits?: Record<number, AssistantProposal>;
  claimStatuses?: Record<number, AssistantClaimStatus>;
  /** The author's choice for an ambiguous proposal: a candidate's id or "new" (T-344). */
  candidateChoices?: Record<number, string>;
  proposalErrors?: Record<number, AssistantProposalSkipReason>;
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
  /** Go on from the finished parts of the entry's ended extraction (T-346). */
  resume?: boolean;
};
