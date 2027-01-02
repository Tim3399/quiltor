import type { MessageKey } from "../../i18n";
import type {
  AssistantEngineWire,
  AssistantHistoryMessage,
  AssistantJobState,
  AssistantMode,
  AssistantReply,
  AssistantUsage,
  ServerAiConsent,
} from "../../modules/assistant";
import type { RelayAnswerV1, RelayEngineV1, RelayRequestV1 } from "../contracts/v1/assistantRelay";

export type AssistantBatchRequest = {
  runBatches: boolean;
  progressId: string;
  mode?: AssistantMode;
  /** The ended extraction whose finished parts this one takes over (T-346). */
  resumeFrom?: string;
};

/**
 * How one relay call ended (T-61). `ended` carries the status that closes the loop for good:
 * 401 (signed out), 403 (switched off), 404 (job gone or not ours), 410 (ticket or job over),
 * 413/400 (the answer itself was refused), 429 (too many failed answers).
 * Anything else (network, 5xx) throws, and the loop tries again.
 */
export type RelayNext =
  | { kind: "request"; request: RelayRequestV1 }
  | { kind: "idle" }
  | { kind: "ended"; status: number };

export type RelayAnswered = { kind: "ok" } | { kind: "ended"; status: number };

/** A job taken up again, with the engine it runs on, or the status that refused it (T-421). */
export type RelayResumed =
  | { kind: "ok"; engine: RelayEngineV1 }
  | { kind: "ended"; status: number };

/** The browser's half of a client job: take the next model call, send its answer. */
export interface AssistantRelayGateway {
  /** `runner` names one start of a loop; the server takes a job's calls from one at a time. */
  relayNext(jobId: string, runner: string, signal?: AbortSignal): Promise<RelayNext>;
  relayResume(jobId: string, runner: string, signal?: AbortSignal): Promise<RelayResumed>;
  relayAnswer(answer: RelayAnswerV1, signal?: AbortSignal): Promise<RelayAnswered>;
}

/**
 * The providers a browser engine may call (T-61 part 8a). A closed list of profile ids, never
 * a URL: the transport alone knows where each one is, so nothing can make it call elsewhere.
 * The ids are the server's CLOUD_PROVIDERS (src/quiltor/modules/assistant/engines.py).
 */
export type ProviderProfileId = "openai" | "openrouter" | "anthropic";

/** A provider's answer as it came, or `network` when no answer arrived (refused, CORS). */
export type ProviderAnswer =
  | { kind: "answer"; status: number; body: unknown }
  | { kind: "network" };

export interface AssistantProviderGateway {
  /** POST `body` (JSON) to the profile's endpoint. Rejects only on abort. */
  callProvider(
    profile: ProviderProfileId,
    call: { key: string; body: string; signal: AbortSignal },
  ): Promise<ProviderAnswer>;
}

/**
 * What an open job waits for, as its polling sees it (T-585): a place among the running jobs
 * (`queued`), the connection to the server (`unreachable`), or nothing but the answer (null).
 */
export type AssistantJobWait = "queued" | "unreachable" | null;

export interface AssistantGateway extends AssistantRelayGateway, AssistantProviderGateway {
  /** Null while unknown (D-722): keep what is shown. */
  status(): Promise<{
    ok: boolean;
    available: boolean;
    mode: string;
    reason: string;
    installed: boolean;
    /** False for a signed-in user without the premium role (T-58); missing means true. */
    premium?: boolean;
    chunks: number;
    backend?: string;
    contextTokens?: number;
    model?: string;
  } | null>;
  /** The share of the server engine's day and month limit used (T-584); never an amount. */
  usage(): Promise<AssistantUsage | null>;
  /** Whether the account must agree to an outside AI provider, and has (T-713). */
  consent(): Promise<ServerAiConsent>;
  /** `noticeVersion` is the version of the notice she was shown. */
  agreeToServerAi(noticeVersion: number): Promise<ServerAiConsent>;
  withdrawServerAiConsent(): Promise<ServerAiConsent>;
  install(): Promise<{ ok: boolean; started: boolean }>;
  installStatus(): Promise<{
    ok: boolean;
    running: boolean;
    phase: string;
    percent: number;
    error: string;
    /** A failure the interface explains itself, e.g. "download_host_changed". */
    errorCode?: string;
  }>;
  jobStatus(id: string, signal?: AbortSignal): Promise<AssistantJobState>;
  /** `worldId`: the job's world, where another one may be open by now. */
  cancelJob(id: string, worldId?: string): Promise<AssistantJobState>;
  wait(
    id: string,
    signal?: AbortSignal,
    onWait?: (wait: AssistantJobWait) => void,
  ): Promise<AssistantReply>;
  chat(
    question: string,
    history?: AssistantHistoryMessage[],
    signal?: AbortSignal,
    chapterIds?: string[],
    batch?: AssistantBatchRequest,
    idempotencyKey?: string,
    /** Called as well when the answer that names the job comes after an abort. */
    onJobCreated?: (job: AssistantJobState) => void,
    /** A browser engine for this job (T-61); absent means the server's own model. */
    engine?: AssistantEngineWire,
    onWait?: (wait: AssistantJobWait) => void,
  ): Promise<AssistantReply>;
  progress(id: string): Promise<{
    ok: boolean;
    progress: {
      total: number;
      done: number;
      labelKey?: MessageKey;
      labelParams?: Record<string, string | number>;
      startedAt: number;
      updatedAt: number;
    } | null;
  }>;
}
