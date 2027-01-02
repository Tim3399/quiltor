import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { quiltorClient } from "../../platform";
import type { AssistantReply } from "./model";
import { useAssistantConversation } from "./useAssistantConversation";

// F-N21s2-1: whoami has named the user, but the server has not said yet whether it has accounts.

const WITHOUT_ACCOUNT = "quiltor-assistant:welt";
const OF_ADA = "quiltor-assistant.v2:ada:welt";
const EARLIER = [{ id: "alt", question: "Früher?", applied: [], error: "Nein." }];
let stored: Map<string, string>;

beforeEach(() => {
  stored = new Map([[OF_ADA, JSON.stringify(EARLIER)]]);
  const { preferences } = quiltorClient.platform;
  vi.spyOn(preferences, "get").mockImplementation((key) => stored.get(key) ?? null);
  vi.spyOn(preferences, "set").mockImplementation((key, value) => void stored.set(key, value));
  vi.spyOn(preferences, "remove").mockImplementation((key) => void stored.delete(key));
});
afterEach(() => vi.restoreAllMocks());

const questions = (key: string) =>
  JSON.parse(stored.get(key) ?? "[]").map((entry: { question: string }) => entry.question);

function open() {
  let answer: (reply: AssistantReply) => void = () => {};
  vi.spyOn(quiltorClient.application.assistant, "chat").mockImplementation(
    () => new Promise((resolve) => (answer = resolve)),
  );
  const hook = renderHook(
    ({ accountSub }: { accountSub?: string | null }) =>
      useAssistantConversation({
        worldId: "welt",
        accountSub,
        figures: { nodes: [], edges: [] },
        forcedChapterIds: [],
        onApply: () => ({ appliedIndices: [], skipped: [] }),
        onBeforeSend: async () => {},
        t: (key) => key,
      }),
    { initialProps: { accountSub: null as string | null | undefined } },
  );
  const reply = () => answer({ message: "Antwort.", citations: [], proposals: [] } as never);
  return { ...hook, reply };
}

describe("a conversation before it is known whose it is", () => {
  it("stays in memory, then joins the stored one of the account", async () => {
    const { result, rerender, reply } = open();
    expect(result.current.entries).toEqual([]);
    await act(async () => void result.current.send(undefined, undefined, "Jetzt?"));
    expect(stored.has(WITHOUT_ACCOUNT)).toBe(false);
    expect(questions(OF_ADA)).toEqual(["Früher?"]);

    // Known while the answer is still on its way: the answer goes to the account's history too.
    rerender({ accountSub: "ada" });
    expect(questions(OF_ADA)).toEqual(["Früher?", "Jetzt?"]);
    await act(async () => reply());
    expect(result.current.entries.map((entry) => entry.question)).toEqual(["Früher?", "Jetzt?"]);
    expect(JSON.parse(stored.get(OF_ADA) ?? "[]")[1].reply.message).toBe("Antwort.");
    expect(stored.has(WITHOUT_ACCOUNT)).toBe(false);
  });

  it("names a stored send that was left before its job, and offers it again", async () => {
    const left = { id: "left", question: "Noch da?", applied: [], requestId: "anfrage-1" };
    stored.set(OF_ADA, JSON.stringify([...EARLIER, left]));
    const { result, rerender } = open();
    rerender({ accountSub: "ada" });
    expect(result.current.entries.map((entry) => entry.error)).toEqual([
      "Nein.",
      "assistantLeftBeforeAnswer",
    ]);
    // The key stays, so a retry fetches the job the server may already have.
    expect(JSON.parse(stored.get(OF_ADA) ?? "[]")[1]).toMatchObject({
      requestId: "anfrage-1",
      error: "assistantLeftBeforeAnswer",
    });
  });

  it("joins the stored one of a server without accounts", async () => {
    stored.set(WITHOUT_ACCOUNT, JSON.stringify(EARLIER));
    const { result, rerender } = open();
    await act(async () => void result.current.send(undefined, undefined, "Jetzt?"));
    expect(questions(WITHOUT_ACCOUNT)).toEqual(["Früher?"]);
    rerender({ accountSub: undefined });
    expect(questions(WITHOUT_ACCOUNT)).toEqual(["Früher?", "Jetzt?"]);
  });
});
