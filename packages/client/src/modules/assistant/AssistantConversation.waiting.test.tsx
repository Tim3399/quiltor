import { act, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { describe, expect, it, vi } from "vitest";
import { I18nProvider, translateUiMessage } from "../../i18n";
import { CapabilitiesProvider } from "../../shared/capabilities";
import { AssistantConversation } from "./AssistantConversation";
import type { AssistantBatchProgress } from "./conversationTypes";
import { createModelStore } from "./engines/webllm/modelStore";

// The real store and its state, so the conversation follows what the executor reports (T-433).
const engine = vi.hoisted(() => ({
  store: null as null | import("./engines/webllm/modelStore").ModelStore,
}));
vi.mock("./engines/registry", () => ({
  clientEngineSlots: (instance: { clientAi?: boolean } | null) =>
    instance?.clientAi
      ? {
          webllm: {
            executor: { execute: vi.fn() },
            wire: () => ({ kind: "webllm" }),
            waiting: {
              subscribe: (listener: () => void) => engine.store?.subscribe(listener) ?? (() => {}),
              get: () => engine.store?.getState().phase === "waiting",
            },
          },
        }
      : {},
}));

const WAITING = translateUiMessage("de", "webllmWaitingShort");
const EXPLAINED = translateUiMessage("de", "webllmWaiting");
const SEARCHING = translateUiMessage("de", "assistantSearchingWorld");
const PROGRESS: AssistantBatchProgress = { done: 1, total: 3 };

function conversation({
  sending = true,
  batchProgress = null,
  clientAi = true,
}: {
  sending?: boolean;
  batchProgress?: AssistantBatchProgress | null;
  clientAi?: boolean;
} = {}) {
  engine.store = createModelStore(
    { load: vi.fn(), isCached: async () => true, remove: async () => {} },
    {},
  );
  const none = vi.fn();
  render(
    <I18nProvider>
      <CapabilitiesProvider value={{ multiUser: true, signOut: true, deviceSync: true, clientAi }}>
        <AssistantConversation
          entries={[{ id: "e", question: "Wer ist Ada?", applied: [] }]}
          sending={sending}
          batchProgress={batchProgress}
          batchProgressId="p"
          figures={{ nodes: [], edges: [] }}
          endRef={createRef()}
          onDraftChange={none}
          onRetry={none}
          onSendExplicit={none}
          onRunBatch={none}
          onOpenChapterPicker={none}
          onNavigate={none}
          onApply={none}
          onDismiss={none}
          onStartEdit={none}
          onClassifyClaim={none}
        />
      </CapabilitiesProvider>
    </I18nProvider>,
  );
  return engine.store;
}

describe("a running request that waits for the GPU (T-433)", () => {
  it("says so instead of searching, and searches again afterwards", () => {
    const store = conversation();
    expect(screen.getByText(SEARCHING)).toBeInTheDocument();
    act(() => store.setWaiting(true));
    expect(screen.getByText(WAITING)).toBeInTheDocument();
    expect(screen.queryByText(SEARCHING)).not.toBeInTheDocument();
    // The panel explains; the conversation does not repeat it (D-390).
    expect(screen.queryByText(EXPLAINED)).not.toBeInTheDocument();
    act(() => store.setWaiting(false));
    expect(screen.getByText(SEARCHING)).toBeInTheDocument();
    expect(screen.queryByText(WAITING)).not.toBeInTheDocument();
  });

  it("announces nothing itself: the engine's panel does", () => {
    const store = conversation();
    act(() => store.setWaiting(true));
    for (const role of ["status", "alert", "log"]) {
      expect(screen.queryByRole(role)).not.toBeInTheDocument();
    }
    expect(screen.getByText(WAITING).closest("[aria-live]")).toBeNull();
  });

  it("says so beside the progress of a world update", () => {
    const store = conversation({ batchProgress: PROGRESS });
    expect(screen.queryByText(SEARCHING)).not.toBeInTheDocument();
    act(() => store.setWaiting(true));
    expect(screen.getByText(WAITING)).toBeInTheDocument();
    expect(screen.getByRole("progressbar")).toBeInTheDocument();
  });

  it("says nothing without a running request", () => {
    const store = conversation({ sending: false });
    act(() => store.setWaiting(true));
    expect(screen.queryByText(WAITING)).not.toBeInTheDocument();
  });

  it("says nothing for a job where no browser engine is on offer", () => {
    const store = conversation({ clientAi: false });
    act(() => store.setWaiting(true));
    expect(screen.queryByText(WAITING)).not.toBeInTheDocument();
    expect(screen.getByText(SEARCHING)).toBeInTheDocument();
  });
});
