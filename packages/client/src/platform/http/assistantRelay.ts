import type { AssistantRelayGateway } from "../application";
import { decodeRelayRequestV1, decodeRelayResumeV1 } from "../contracts/v1/assistantRelay";
import { askAgainWhileExporting } from "./askAgain";
import { type HttpApplicationState, withWorldQuery } from "./request";

const NEXT_PATH = "/api/assistant/relay/next";
const RESUME_PATH = "/api/assistant/relay/resume";
const ANSWER_PATH = "/api/assistant/relay/answer";

function isFinal(status: number): boolean {
  return status >= 400 && status < 500;
}

class RelayTransportError extends Error {
  constructor(readonly status: number) {
    super(`Relay request failed with HTTP ${status}.`);
    this.name = "RelayTransportError";
  }
}

export function createAssistantRelayHttpGateway(
  state: HttpApplicationState,
): AssistantRelayGateway {
  return {
    async relayNext(jobId, runner, signal) {
      const url = withWorldQuery(
        state,
        `${NEXT_PATH}?job=${encodeURIComponent(jobId)}&runner=${encodeURIComponent(runner)}`,
      );
      const response = await askAgainWhileExporting(
        () => fetch(url, { cache: "no-store", signal }),
        signal,
      );
      if (response.status === 204) return { kind: "idle" };
      if (isFinal(response.status)) return { kind: "ended", status: response.status };
      if (!response.ok) throw new RelayTransportError(response.status);
      const request = decodeRelayRequestV1(await response.json().catch(() => null));
      return request ? { kind: "request", request } : { kind: "idle" };
    },
    async relayResume(jobId, runner, signal) {
      const response = await askAgainWhileExporting(
        () =>
          fetch(withWorldQuery(state, RESUME_PATH), {
            method: "POST",
            cache: "no-store",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ job: jobId, runner }),
            signal,
          }),
        signal,
      );
      if (isFinal(response.status)) return { kind: "ended", status: response.status };
      const engine = response.ok
        ? decodeRelayResumeV1(await response.json().catch(() => null))
        : null;
      // Anything else, a garbled body among it, is asked again: the same runner changes nothing.
      if (!engine) throw new RelayTransportError(response.status);
      return { kind: "ok", engine };
    },
    async relayAnswer(answer, signal) {
      const response = await askAgainWhileExporting(
        () =>
          fetch(withWorldQuery(state, ANSWER_PATH), {
            method: "POST",
            cache: "no-store",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(answer),
            signal,
          }),
        signal,
      );
      if (isFinal(response.status)) return { kind: "ended", status: response.status };
      if (!response.ok) throw new RelayTransportError(response.status);
      return { kind: "ok" };
    },
  };
}
