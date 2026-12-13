import { act, render, renderHook, screen } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import { quiltorClient } from "../../platform";
import { AssistantConversation } from "./AssistantConversation";
import type { AssistantBatchProgress } from "./conversationTypes";
import { advanceProgress, useBatchProgress } from "./useBatchProgress";

const part = (done: number, total: number): AssistantBatchProgress => ({
  done,
  total,
  labelKey: total > 1 ? "chapterGroupPartLabel" : "chapterGroupLabel",
  labelParams: { titles: "Der Hafen", part: done + 1, parts: total },
});

function bar(batchProgress: AssistantBatchProgress) {
  const none = vi.fn();
  const { container } = render(
    <I18nProvider>
      <AssistantConversation
        entries={[{ id: "e", question: "Trage nach", applied: [] }]}
        sending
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
    </I18nProvider>,
  );
  return { container, progress: screen.getByRole("progressbar") };
}

describe("the bar of a world update (T-530)", () => {
  it("moves while nothing is finished, and names no count for one part", () => {
    const { container, progress } = bar(part(0, 1));
    expect(progress).toHaveAttribute("data-indeterminate", "true");
    expect(progress).not.toHaveAttribute("aria-valuenow");
    expect(progress).not.toHaveAttribute("aria-valuetext");
    expect(container.querySelector(".assistant-progress")).toHaveTextContent(/^Liest: Der Hafen$/);
  });

  it("moves during the first of several parts and says which one runs", () => {
    const { container, progress } = bar(part(0, 3));
    expect(progress).toHaveAttribute("data-indeterminate", "true");
    expect(container.querySelector(".assistant-progress")).toHaveTextContent(
      /^Liest: Der Hafen\. Teil 1 von etwa 3$/,
    );
  });

  it("shows the finished parts, still works, and counts once", () => {
    const { container, progress } = bar(part(1, 3));
    expect(progress).toHaveAttribute("aria-valuenow", "1");
    expect(progress).toHaveAttribute("aria-valuemax", "3");
    expect(progress).toHaveAttribute("aria-valuetext", "1 von etwa 3 Teilen fertig");
    expect(progress).toHaveAttribute("data-active", "true");
    expect(container.querySelector(".assistant-progress")).toHaveTextContent(
      /^Liest: Der Hafen\. Teil 2 von etwa 3$/,
    );
    expect(progress.closest("[aria-live], [role=status], [role=alert]")).toBeNull();
  });
});

describe("advanceProgress", () => {
  it("keeps its place when the estimate grows, with the new label", () => {
    const shown = advanceProgress(part(1, 2), part(1, 4));
    expect([shown.done, shown.total]).toEqual([1, 2]);
    expect(shown.labelParams).toEqual(part(1, 4).labelParams);
    const next = advanceProgress(shown, part(3, 4));
    expect([next.done, next.total]).toEqual([3, 4]);
  });

  it("is never full while the job runs", () => {
    const shown = advanceProgress(part(1, 2), part(2, 2));
    expect([shown.done, shown.total]).toEqual([1, 2]);
    expect(advanceProgress(null, part(1, 1)).done).toBe(0);
  });
});

describe("useBatchProgress", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("drops a late answer about an earlier job", async () => {
    const answers: Array<(done: number) => void> = [];
    vi.spyOn(quiltorClient.application.assistant, "progress").mockImplementation(
      () =>
        new Promise((resolve) => {
          answers.push((done) =>
            resolve({ ok: true, progress: { ...part(done, 4), startedAt: 1, updatedAt: 1 } }),
          );
        }),
    );
    const { result } = renderHook(() => useBatchProgress());
    act(() => result.current.finishBatchProgress(result.current.watchBatchProgress("first")));
    let interval = 0;
    act(() => {
      interval = result.current.watchBatchProgress("second");
    });
    await act(async () => answers[0]?.(3));
    expect(result.current.batchProgress?.done).toBe(0);
    await act(async () => answers[1]?.(1));
    expect(result.current.batchProgress?.done).toBe(1);
    act(() => result.current.finishBatchProgress(interval));
    expect(result.current.batchProgress).toBeNull();
  });
});
