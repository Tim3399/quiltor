import type { MessageKey } from "../../i18n";
import type { AssistantGateway } from "../application";
import {
  decodeAssistantUsageV1,
  decodeServerAiConsentV1,
  isRolesUnknown,
} from "../contracts/v1/assistant";
import { createAssistantJobsHttpGateway } from "./assistantJobs";
import { createAssistantRelayHttpGateway } from "./assistantRelay";
import { createProviderCallGateway } from "./providerCall";
import { type HttpApplicationState, postJson, requestJson, withWorldQuery } from "./request";

const CONSENT_PATH = "/api/assistant/consent";

async function setConsent(body: { agree: boolean; version?: number }) {
  return decodeServerAiConsentV1(await postJson<unknown>(CONSENT_PATH, body));
}

export function createAssistantHttpGateway(state: HttpApplicationState): AssistantGateway {
  return {
    status: async () => {
      const answer = await requestJson<{
        ok: boolean;
        available: boolean;
        mode: string;
        reason: string;
        installed: boolean;
        chunks: number;
        backend?: string;
        contextTokens?: number;
        model?: string;
      }>(withWorldQuery(state, "/api/assistant/status"));
      return isRolesUnknown(answer) ? null : answer;
    },
    usage: async () => decodeAssistantUsageV1(await requestJson<unknown>("/api/assistant/usage")),
    consent: async () => decodeServerAiConsentV1(await requestJson<unknown>(CONSENT_PATH)),
    agreeToServerAi: (noticeVersion) => setConsent({ agree: true, version: noticeVersion }),
    withdrawServerAiConsent: () => setConsent({ agree: false }),
    install: () => postJson<{ ok: boolean; started: boolean }>("/api/assistant/install", {}),
    installStatus: () =>
      requestJson<{
        ok: boolean;
        running: boolean;
        phase: string;
        percent: number;
        error: string;
        errorCode?: string;
      }>("/api/assistant/install/status"),
    ...createAssistantJobsHttpGateway(state),
    ...createAssistantRelayHttpGateway(state),
    ...createProviderCallGateway(),
    progress: (id: string) =>
      requestJson<{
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
