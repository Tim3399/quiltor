import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { quiltorClient } from "../../platform";
import { CapabilitiesProvider } from "../../shared/capabilities";
import { forgetGpuPage } from "./engines/webllm/gpuPage";
import { useAssistantConversation } from "./useAssistantConversation";

afterEach(() => {
  forgetGpuPage();
  vi.restoreAllMocks();
});

describe("a send while the capabilities are not loaded (D-T-275-F5)", () => {
  it("sends nothing when the browser engine is the stored choice: a job without its engine would run on the server", async () => {
    vi.spyOn(quiltorClient.platform.preferences, "get").mockReturnValue("webllm");
    const chat = vi.spyOn(quiltorClient.application.assistant, "chat");
    const { result } = renderHook(
      () =>
        useAssistantConversation({
          worldId: "relay-fixture",
          figures: { nodes: [], edges: [] },
          forcedChapterIds: [],
          onApply: () => ({ appliedIndices: [], skipped: [] }),
          onBeforeSend: async () => {},
          t: (key) => key,
        }),
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <CapabilitiesProvider value={null}>{children}</CapabilitiesProvider>
        ),
      },
    );
    await act(async () => result.current.send(undefined, undefined, "Wer ist Tarek?"));
    expect(chat).not.toHaveBeenCalled();
    expect(result.current.entries).toEqual([]);
  });
});

describe("a send where the browser engine cannot run (T-585)", () => {
  it.each([true, false])("creates no job, with the server AI allowed: %s", async (serverAi) => {
    const hosted = { multiUser: true, signOut: false, deviceSync: true, clientAi: true };
    vi.spyOn(quiltorClient.platform.preferences, "get").mockImplementation((key) =>
      key === "quiltor-assistant-engine" ? "webllm" : null,
    );
    const chat = vi.spyOn(quiltorClient.application.assistant, "chat");
    const { result } = renderHook(
      () =>
        useAssistantConversation({
          worldId: "relay-fixture",
          figures: { nodes: [], edges: [] },
          forcedChapterIds: [],
          onApply: () => ({ appliedIndices: [], skipped: [] }),
          onBeforeSend: async () => {},
          t: (key) => key,
        }),
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <CapabilitiesProvider value={hosted} user={{ serverAi }}>
            {children}
          </CapabilitiesProvider>
        ),
      },
    );
    // jsdom has no navigator.gpu; the first send comes before the check has answered.
    await act(async () => result.current.send(undefined, undefined, "Wer ist Tarek?"));
    await act(async () => result.current.send(undefined, undefined, "Wer ist Tarek?"));
    expect(chat).not.toHaveBeenCalled();
    expect(result.current.entries).toEqual([]);
  });
});
