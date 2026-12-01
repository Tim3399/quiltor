import type { MessageKey } from "../../i18n";
import type { AssistantGateway } from "../application";
import { createAssistantJobsHttpGateway } from "./assistantJobs";
import { createAssistantRelayHttpGateway } from "./assistantRelay";
import { createProviderCallGateway } from "./providerCall";
import { type HttpApplicationState, requestJsonOrNetworkFailure, withWorldQuery } from "./request";

export function createAssistantHttpGateway(state: HttpApplicationState): AssistantGateway {
  return {
    status: () =>
      requestJsonOrNetworkFailure<{
        ok: boolean;
        available: boolean;
        mode: string;
        reason: string;
        installed: boolean;
        chunks: number;
        backend?: string;
        contextTokens?: number;
        model?: string;
      }>(withWorldQuery(state, "/api/assistant/status")),
    install: () =>
      requestJsonOrNetworkFailure<{ ok: boolean; started: boolean }>("/api/assistant/install", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      }),
    installStatus: () =>
      requestJsonOrNetworkFailure<{
        ok: boolean;
        running: boolean;
        phase: string;
        percent: number;
        error: string;
      }>("/api/assistant/install/status"),
    ...createAssistantJobsHttpGateway(state),
    ...createAssistantRelayHttpGateway(state),
    ...createProviderCallGateway(),
    progress: (id: string) =>
      requestJsonOrNetworkFailure<{
        ok: boolean;
        progress: {
          total: number;
          done: number;
          labelKey?: MessageKey;
          labelParams?: Record<string, string | number>;
          startedAt: number;
          updatedAt: number;
        } | null;
      }>(withWorldQuery(state, `/api/assistant/progress?id=${encodeURIComponent(id)}`)),
  };
}
