import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { translateUiMessage } from "../../i18n";
import { ApplicationGatewayError, quiltorClient } from "../../platform";
import type { AssistantEngineKind } from "./engines/types";
import { useAssistantConversation } from "./useAssistantConversation";

const offer = vi.hoisted(() => ({ available: [] as string[] }));

vi.mock("./engines/useEngineChoice", () => ({
  useEngineChoice: () => ({
    available: offer.available,
    current: () => ({ engine: "server", slot: null }),
  }),
}));

afterEach(() => vi.restoreAllMocks());

const UNAFFECTED = "Die KI im Browser ist davon nicht betroffen.";

async function refusedMessage(available: AssistantEngineKind[]): Promise<string | undefined> {
  offer.available = available;
  localStorage.clear();
  vi.spyOn(quiltorClient.application.assistant, "chat").mockRejectedValue(
    new ApplicationGatewayError("Too many requests", "assistant.quota_exceeded", { params: {} }),
  );
  const { result } = renderHook(() =>
    useAssistantConversation({
      worldId: `usage-${available.join("-")}`,
      figures: { nodes: [], edges: [] },
      forcedChapterIds: [],
      onApply: () => ({ appliedIndices: [], skipped: [] }),
      onBeforeSend: async () => {},
      t: (key, params) => translateUiMessage("de", key, params),
    }),
  );
  await act(async () => result.current.send(undefined, undefined, "Wer ist Tarek?"));
  return result.current.entries.at(-1)?.error;
}

// F-584-12: the refusal names the browser engine only where one can be picked.
describe("a usage refusal in the conversation", () => {
  it("says the browser engine is unaffected where it is offered", async () => {
    expect(await refusedMessage(["server", "webllm"])).toContain(UNAFFECTED);
  });

  it.each([
    ["the server engine alone", ["server"]],
    ["a provider of one's own beside it", ["server", "cloud"]],
  ] as [string, AssistantEngineKind[]][])("does not name it with %s", async (_, available) => {
    expect(await refusedMessage(available)).toBe(
      "Dein Kontingent für die Server-KI ist aufgebraucht.",
    );
  });
});
