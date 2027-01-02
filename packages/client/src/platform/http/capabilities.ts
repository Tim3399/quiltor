import type { CapabilitiesGateway } from "../application";
import { decodeCapabilitiesV1 } from "../contracts/v1/capabilities";
import { rememberDesktopWindow } from "../desktopWindow";
import { requestJson } from "./request";

export function createCapabilitiesHttpGateway(): CapabilitiesGateway {
  return {
    current: async () => {
      const answer = decodeCapabilitiesV1(await requestJson<unknown>("/api/capabilities"));
      if (answer) rememberDesktopWindow(answer.instance.desktopWindow === true);
      return answer;
    },
  };
}
