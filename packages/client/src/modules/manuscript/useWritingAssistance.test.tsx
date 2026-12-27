import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import { ApplicationGatewayError } from "../../platform";
import type { ManuscriptEditorHandle } from "./ManuscriptEditor";
import type { Chapter, Manuscript } from "./model";
import type { WorkspaceSelection } from "./workspaceTypes";

const assistance = vi.hoisted(() => ({
  status: vi.fn(),
  checkGrammar: vi.fn(),
}));

vi.mock("../../platform", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../platform")>();
  return {
    ...original,
    quiltorClient: {
      ...original.quiltorClient,
      application: { ...original.quiltorClient.application, writingAssistance: assistance },
    },
  };
});

import { useWritingAssistance } from "./useWritingAssistance";

const manuscript: Manuscript = { chapters: [] };
const figures = { nodes: [], edges: [] };

beforeEach(() => {
  assistance.status.mockResolvedValue({
    installed: false,
    grammar: { supported: true, available: true },
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function wrapper({ children }: { children: ReactNode }) {
  return <I18nProvider>{children}</I18nProvider>;
}

function setup(
  initial: { selectionKey: string; current: Chapter },
  grammarMode: Manuscript["grammarMode"] = "manual",
) {
  return renderHook(
    (props: { selectionKey: string; current: Chapter }) =>
      useWritingAssistance({
        ...props,
        manuscript: { ...manuscript, grammarMode },
        figures,
        onChange: vi.fn(),
        onUpdateCurrent: vi.fn(),
        onInspectorOpen: vi.fn(),
        onShowWritingAid: vi.fn(),
        onError: vi.fn(),
      }),
    { wrapper, initialProps: initial },
  );
}

const chapter = (body: string): Chapter => ({ id: "c1", title: "Eins", body, note: "" });
const selectionOf = (body: string, from: number, text: string): WorkspaceSelection =>
  ({ chapterId: "c1", revision: body, from, to: from + text.length, text }) as WorkspaceSelection;

describe("useWritingAssistance", () => {
  it("drops everything bound to a selection when the edited item changes", async () => {
    const body = "Hafen und Hafen";
    const { result, rerender } = setup({ selectionKey: "a", current: chapter(body) });
    await act(async () => {});
    act(() => result.current.onSelection(selectionOf(body, 0, "Hafen")));
    act(() => result.current.setQuery("von Hand"));
    expect(result.current.selection).not.toBeNull();
    expect(result.current.query).toBe("von Hand");

    rerender({ selectionKey: "b", current: chapter(body) });

    expect(result.current.selection).toBeNull();
    expect(result.current.query).toBe("");
  });

  it("refills the query from a live selection, also when the same text is selected elsewhere", async () => {
    const body = "Hafen und Hafen";
    const { result } = setup({ selectionKey: "a", current: chapter(body) });
    await act(async () => {});

    act(() => result.current.onSelection(selectionOf(body, 0, "Hafen")));
    expect(result.current.query).toBe("Hafen");

    act(() => result.current.setQuery("von Hand"));
    act(() => result.current.onSelection(selectionOf(body, 10, "Hafen")));
    expect(result.current.query).toBe("Hafen");
  });

  it("aborts a running grammar check when the edited item changes", async () => {
    assistance.checkGrammar.mockReturnValue(new Promise(() => {}));
    const { result, rerender } = setup({ selectionKey: "a", current: chapter("Alt") });
    await act(async () => {});
    act(() => result.current.checkGrammar());
    const signal = assistance.checkGrammar.mock.calls[0][2] as AbortSignal;
    expect(signal.aborted).toBe(false);

    rerender({ selectionKey: "b", current: chapter("Alt") });

    expect(signal.aborted).toBe(true);
  });

  it("drops a grammar result when the chapter text changed while it was checked", async () => {
    let resolveCheck: (value: { issues: never[] }) => void = () => {};
    assistance.checkGrammar.mockReturnValue(
      new Promise((resolve) => {
        resolveCheck = resolve;
      }),
    );
    const { result, rerender } = setup({ selectionKey: "a", current: chapter("Alt") });
    await act(async () => {});
    act(() => result.current.checkGrammar());
    expect(result.current.grammarPhase).toBe("checking");

    rerender({ selectionKey: "a", current: chapter("Neu") });
    await act(async () => resolveCheck({ issues: [] }));

    expect(result.current.grammarPhase).toBe("idle");
    expect(result.current.grammarChecked).toBe(false);
  });

  describe("a grammar suggestion after its text has moved (F-204s7-1)", () => {
    const typed = "Herr Kern hat ein Fahrad.";
    const issue = { id: "i1", from: 18, to: 24, message: "m", replacements: ["Fahrrad"] };

    /** The hook with `typed` checked, and an editor that writes into the text it is given. */
    async function checked() {
      assistance.checkGrammar.mockResolvedValue({ issues: [issue] });
      const view = setup({ selectionKey: "a", current: chapter(typed) });
      await act(async () => {});
      await act(async () => view.result.current.checkGrammar());
      let text = typed;
      view.result.current.editor.current = {
        replaceSelection: (from: number, to: number, expected: string, words: string) => {
          if (text.slice(from, to) !== expected) return false;
          text = text.slice(0, from) + words + text.slice(to);
          return true;
        },
      } as ManuscriptEditorHandle;
      return {
        ...view,
        text: () => text,
        /** As undo, redo and another tab do it: the body changes, the editor reports nothing. */
        body: (next: string) => {
          text = next;
          view.rerender({ selectionKey: "a", current: chapter(next) });
        },
      };
    }

    it("is written where its words are", async () => {
      const { result, text } = await checked();
      const [found] = result.current.grammarIssues;
      act(() => result.current.setSelectedIssue(found));
      act(() => result.current.applyIssue(found, "Fahrrad"));
      expect(text()).toBe("Herr Kern hat ein Fahrrad.");
      expect(result.current.grammarIssues).toEqual([]);
      expect(result.current.selectedIssue).toBeNull();
    });

    it.each([
      ["an undo", "Kern hat ein Fahrad. Und Lau auch."],
      ["a change from another tab", "Am Morgen. Herr Kern hat ein Fahrad."],
    ])("leaves the list and the text alone after %s", async (_, moved) => {
      const { result, text, body } = await checked();
      const [found] = result.current.grammarIssues;
      act(() => result.current.setSelectedIssue(found));
      expect(result.current.selectedIssue).not.toBeNull();

      body(moved);
      expect(result.current.grammarIssues).toEqual([]);
      expect(result.current.selectedIssue).toBeNull();
      // A click that was already on its way.
      act(() => result.current.applyIssue(found, "Fahrrad"));
      expect(text()).toBe(moved);
    });

    it("leaves the list and the text alone when the earlier text was checked and a redo follows", async () => {
      const { result, text, body } = await checked();
      const earlier = "Kern hat ein Fahrad.";
      body(earlier);
      assistance.checkGrammar.mockResolvedValue({ issues: [{ ...issue, from: 13, to: 19 }] });
      await act(async () => result.current.checkGrammar());
      const [found] = result.current.grammarIssues;
      expect(found.words).toBe("Fahrad");
      act(() => result.current.setSelectedIssue(found));

      body(typed);
      expect(result.current.grammarIssues).toEqual([]);
      expect(result.current.selectedIssue).toBeNull();
      act(() => result.current.applyIssue(found, "Fahrrad"));
      expect(text()).toBe(typed);
    });

    it("counts as checked only with the text that was (F-706s1-3)", async () => {
      const { result, body } = await checked();
      expect(result.current.grammarChecked).toBe(true);
      body("Neu");
      expect(result.current.grammarChecked).toBe(false);
      body(typed);
      expect(result.current.grammarChecked).toBe(true);
    });

    it("is back with its words after the redo", async () => {
      const { result, text, body } = await checked();
      body("Kern hat ein Fahrad. Und Lau auch.");
      body(typed);
      const [found] = result.current.grammarIssues;
      act(() => result.current.applyIssue(found, "Fahrrad"));
      expect(text()).toBe("Herr Kern hat ein Fahrrad.");
    });

    it("leaves the list when its words are not the ones it was found with", async () => {
      const { result, text } = await checked();
      const [found] = result.current.grammarIssues;
      act(() => result.current.applyIssue({ ...found, words: "Fahrat" }, "Fahrrad"));
      expect(text()).toBe(typed);
      expect(result.current.grammarIssues).toEqual([]);
    });

    it("stops the running check of the old text and frees the button", async () => {
      assistance.checkGrammar.mockImplementation(
        (_text: string, _words: string[], signal: AbortSignal) =>
          new Promise((_, reject) =>
            signal.addEventListener("abort", () =>
              reject(new DOMException("aborted", "AbortError")),
            ),
          ),
      );
      const { result, rerender } = setup({ selectionKey: "a", current: chapter(typed) });
      await act(async () => {});
      act(() => result.current.checkGrammar());
      expect(result.current.grammarPhase).toBe("checking");
      await act(async () => rerender({ selectionKey: "a", current: chapter("Neu") }));
      expect(result.current.grammarPhase).toBe("idle");
      expect(result.current.grammarChecked).toBe(false);
    });
  });

  it("rides out a 429 silently and checks the newest text once after the pause", async () => {
    const issue = { id: "i1", from: 0, to: 3, message: "m", replacements: [] };
    assistance.checkGrammar.mockResolvedValueOnce({ issues: [issue] });
    const { result, rerender } = setup({ selectionKey: "a", current: chapter("Alt") });
    await act(async () => {});
    await act(async () => result.current.checkGrammar());
    expect(result.current.grammarIssues).toHaveLength(1);

    vi.useFakeTimers();
    try {
      assistance.checkGrammar.mockRejectedValueOnce(
        new ApplicationGatewayError("busy", "writing_assistance.rate_limited", {
          retryable: true,
          params: { retryAfter: 2 },
        }),
      );
      await act(async () => result.current.checkGrammar());
      expect(result.current.grammarPhase).toBe("idle");
      expect(result.current.grammarError).toBe("");
      expect(result.current.grammarIssues).toHaveLength(1);

      rerender({ selectionKey: "a", current: chapter("Alt") });
      assistance.checkGrammar.mockResolvedValueOnce({ issues: [] });
      await act(async () => vi.advanceTimersByTime(1999));
      expect(assistance.checkGrammar).toHaveBeenCalledTimes(2);
      await act(async () => vi.advanceTimersByTime(1));
      expect(assistance.checkGrammar).toHaveBeenCalledTimes(3);
      await act(async () => vi.advanceTimersByTime(10_000));
      expect(assistance.checkGrammar).toHaveBeenCalledTimes(3);
      expect(result.current.grammarIssues).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  const busy = (retryAfter: number) =>
    new ApplicationGatewayError("busy", "writing_assistance.rate_limited", {
      retryable: true,
      params: { retryAfter },
    });

  it("forgets the pause of a 429 with an edit, also when an undo brings the text back (F-706s1-4)", async () => {
    vi.useFakeTimers();
    try {
      const { result, rerender } = setup({ selectionKey: "a", current: chapter("Alt") });
      await act(async () => {});
      assistance.checkGrammar.mockRejectedValueOnce(busy(2));
      await act(async () => result.current.checkGrammar());
      rerender({ selectionKey: "a", current: chapter("Neu") });
      rerender({ selectionKey: "a", current: chapter("Alt") });
      await act(async () => vi.advanceTimersByTime(60_000));
      expect(assistance.checkGrammar).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("checks an edited text by itself only once the pause of a 429 is over", async () => {
    vi.useFakeTimers();
    try {
      const { rerender } = setup({ selectionKey: "a", current: chapter("Alt") }, "automatic");
      await act(async () => {});
      assistance.checkGrammar.mockRejectedValueOnce(busy(5));
      await act(async () => vi.advanceTimersByTime(900));
      expect(assistance.checkGrammar).toHaveBeenCalledTimes(1);
      assistance.checkGrammar.mockResolvedValue({ issues: [] });
      rerender({ selectionKey: "a", current: chapter("Neu") });
      await act(async () => vi.advanceTimersByTime(4999));
      expect(assistance.checkGrammar).toHaveBeenCalledTimes(1);
      await act(async () => vi.advanceTimersByTime(1));
      expect(assistance.checkGrammar).toHaveBeenCalledTimes(2);
      expect(assistance.checkGrammar.mock.calls[1][0]).toBe("Neu");
      await act(async () => vi.advanceTimersByTime(60_000));
      expect(assistance.checkGrammar).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops a superseded check silently and never checks again for it", async () => {
    const issue = { id: "i1", from: 0, to: 3, message: "m", replacements: [] };
    assistance.checkGrammar.mockResolvedValueOnce({ issues: [issue] });
    const { result } = setup({ selectionKey: "a", current: chapter("Alt") });
    await act(async () => {});
    await act(async () => result.current.checkGrammar());
    expect(assistance.checkGrammar).toHaveBeenCalledTimes(1);

    vi.useFakeTimers();
    try {
      assistance.checkGrammar.mockRejectedValueOnce(
        new ApplicationGatewayError("replaced", "writing_assistance.superseded", {
          retryable: false,
        }),
      );
      await act(async () => result.current.checkGrammar());
      expect(result.current.grammarPhase).toBe("idle");
      expect(result.current.grammarError).toBe("");
      expect(result.current.grammarIssues).toHaveLength(1);
      await act(async () => vi.advanceTimersByTime(240_000));
      expect(assistance.checkGrammar).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
