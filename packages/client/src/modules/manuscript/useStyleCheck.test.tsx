import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import { ApplicationGatewayError, type WritingAssistanceStatus } from "../../platform";
import type { Chapter, Manuscript, WritingIssue } from "./model";

const assistance = vi.hoisted(() => ({ checkStyle: vi.fn() }));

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

import { useStyleCheck } from "./useStyleCheck";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const ready = { grammar: { available: true, javaRequired: 17 } } as WritingAssistanceStatus;
const missing = { grammar: { available: false, javaRequired: 17 } } as WritingAssistanceStatus;
const chapter = (body: string, id = "c1"): Chapter => ({ id, title: "", body, note: "" });
const finding = (from: number, to: number, category: string): WritingIssue => ({
  id: `${category}-${from}`,
  from,
  to,
  ruleId: "RULE",
  category,
  message: "",
  replacements: [],
  style: true,
});

type Props = { current: Chapter; manuscript?: Partial<Manuscript>; status?: typeof ready };

function setup(initialProps: Props) {
  return renderHook(
    ({ current, manuscript, status = ready }: Props) =>
      useStyleCheck(current, { chapters: [], ...manuscript }, status),
    {
      initialProps,
      wrapper: ({ children }: { children: ReactNode }) => <I18nProvider>{children}</I18nProvider>,
    },
  );
}

/** A check that is answered by hand. */
function heldAnswer() {
  let resolve: (value: { issues: WritingIssue[] }) => void = () => {};
  let reject: (error: unknown) => void = () => {};
  assistance.checkStyle.mockReturnValueOnce(
    new Promise((yes, no) => {
      resolve = yes;
      reject = no;
    }),
  );
  return {
    answer: (issues: WritingIssue[]) => act(async () => resolve({ issues })),
    fail: (error: unknown) => act(async () => reject(error)),
  };
}

const refused = (code: string) => new ApplicationGatewayError(code, code, { status: 429 });

describe("useStyleCheck", () => {
  it("runs only when asked, with the settings of the world", async () => {
    assistance.checkStyle.mockResolvedValue({ issues: [finding(0, 2, "repeatedWord")] });
    const { result } = setup({
      current: chapter("Es war so."),
      manuscript: { styleGroupsOff: ["passive"], styleThresholds: { longSentence: 30 } },
    });
    await act(async () => {});
    expect(assistance.checkStyle).not.toHaveBeenCalled();
    expect(result.current.checked).toBe(false);

    await act(async () => result.current.check());
    expect(assistance.checkStyle).toHaveBeenCalledExactlyOnceWith(
      "Es war so.",
      { groupsOff: ["passive"], thresholds: expect.objectContaining({ longSentence: 30 }) },
      expect.any(AbortSignal),
    );
    expect(result.current).toMatchObject({ checked: true, outdated: false, phase: "idle" });
    expect(result.current.issues).toHaveLength(1);
  });

  it("asks nothing without LanguageTool or without text", async () => {
    const { result, rerender } = setup({ current: chapter("Es war so."), status: missing });
    act(() => result.current.check());
    expect(result.current.checked).toBe(false);
    rerender({ current: chapter("") });
    act(() => result.current.check());
    expect(result.current).toMatchObject({ checked: true, issues: [] });
    expect(assistance.checkStyle).not.toHaveBeenCalled();
  });

  it("says how far a run came that did not reach the end, and keeps what it found", async () => {
    const issues = [finding(0, 2, "repeatedWord")];
    const answer = (checked: number) => ({ issues, paragraphs: { checked, total: 3 } });
    assistance.checkStyle.mockResolvedValueOnce(answer(2)).mockResolvedValueOnce(answer(3));
    const { result } = setup({ current: chapter("Es war so.") });
    await act(async () => result.current.check());
    expect(result.current).toMatchObject({
      checked: true,
      phase: "idle",
      unfinished: { checked: 2, total: 3 },
    });
    expect(result.current.issues).toHaveLength(1);
    await act(async () => result.current.check());
    expect(result.current.unfinished).toBeNull();
  });

  it("carries its findings through an edit and says that the text has changed", async () => {
    assistance.checkStyle.mockResolvedValue({ issues: [finding(7, 11, "repeatedWord")] });
    const { result, rerender } = setup({ current: chapter("Es war eben so.") });
    await act(async () => result.current.check());

    rerender({ current: chapter("Ja, es war eben so.") });
    const [issue] = result.current.issues;
    expect("Ja, es war eben so.".slice(issue?.from, issue?.to)).toBe("eben");
    expect(result.current.outdated).toBe(true);
  });

  it("puts the answer to a text that was edited meanwhile at its new places", async () => {
    const held = heldAnswer();
    const { result, rerender } = setup({ current: chapter("Es war eben so.") });
    act(() => result.current.check());
    expect(result.current.phase).toBe("checking");
    rerender({ current: chapter("Ja: Es war eben so.") });
    await held.answer([finding(7, 11, "repeatedWord")]);
    expect(result.current.issues[0]).toMatchObject({ from: 11, to: 15 });
    expect(result.current).toMatchObject({ outdated: true, phase: "idle" });
  });

  it("shows the findings of a chapter in that chapter only", async () => {
    assistance.checkStyle.mockResolvedValue({ issues: [finding(0, 2, "repeatedWord")] });
    const { result, rerender } = setup({ current: chapter("Es war so.") });
    await act(async () => result.current.check());
    rerender({ current: chapter("Es war so.", "c2") });
    expect(result.current).toMatchObject({ checked: false, issues: [] });
    rerender({ current: chapter("Es war so.") });
    expect(result.current.issues).toHaveLength(1);
  });

  it("leaves the findings of a chapter alone when the answer for another one arrives", async () => {
    assistance.checkStyle.mockResolvedValueOnce({ issues: [finding(0, 2, "repeatedWord")] });
    const { result, rerender } = setup({ current: chapter("Er kam.", "b") });
    await act(async () => result.current.check());

    rerender({ current: chapter("Es war so.", "a") });
    const held = heldAnswer();
    act(() => result.current.check());
    rerender({ current: chapter("Er kam.", "b") });
    expect(result.current).toMatchObject({ checked: true, phase: "idle" });
    await held.answer([finding(3, 6, "phrase")]);
    expect(result.current.checked).toBe(true);
    expect(result.current.issues.map(({ category }) => category)).toEqual(["repeatedWord"]);
    rerender({ current: chapter("Es war so.", "a") });
    expect(result.current.issues.map(({ category }) => category)).toEqual(["phrase"]);
  });

  it("opens a finding in its own chapter only", async () => {
    // Both chapters begin alike, so the finding of each has the same id.
    assistance.checkStyle.mockResolvedValue({ issues: [finding(0, 2, "repeatedWord")] });
    const { result, rerender } = setup({ current: chapter("Er ging.", "a") });
    await act(async () => result.current.check());
    rerender({ current: chapter("Er kam.", "b") });
    await act(async () => result.current.check());
    act(() => result.current.select(result.current.issues[0] ?? null));
    expect(result.current.selected).not.toBeNull();
    rerender({ current: chapter("Er ging.", "a") });
    expect(result.current.selected).toBeNull();
  });

  it("keeps the open finding open while the text before it changes", async () => {
    const manuscript = { styleWords: ["eben"] };
    const { result, rerender } = setup({ current: chapter("Es war eben so."), manuscript });
    act(() => result.current.select(result.current.issues[0] ?? null));
    expect(result.current.selected).toMatchObject({ from: 7, category: "ownWord" });

    rerender({ current: chapter("Ja, es war eben so."), manuscript });
    expect(result.current.selected).toMatchObject({ from: 11 });
    // Another own word at a place of its own does not take over.
    rerender({ current: chapter("Eben, ja, es war eben so."), manuscript });
    expect(result.current.selected).toMatchObject({ from: 17 });
    rerender({ current: chapter("Eben, ja, es war so."), manuscript });
    expect(result.current.issues).toHaveLength(1);
    expect(result.current.selected).toBeNull();
  });

  it.each([
    [
      "writing_assistance.grammar_unavailable",
      "Die Stilprüfung antwortet gerade nicht. Versuche es gleich erneut.",
    ],
    ["request.invalid", "Die Stilprüfung konnte nicht ausgeführt werden."],
  ])("names the style check when it fails with %s", async (code, sentence) => {
    const held = heldAnswer();
    const { result } = setup({ current: chapter("Es war so.") });
    act(() => result.current.check());
    await held.fail(refused(code));
    expect(result.current).toMatchObject({ phase: "error", error: sentence });
  });

  it("says that a chapter is too long instead of asking", async () => {
    assistance.checkStyle.mockResolvedValue({ issues: [] });
    const { result, rerender } = setup({ current: chapter("a".repeat(200_001)) });
    act(() => result.current.check());
    expect(result.current).toMatchObject({
      phase: "error",
      error: "Das Kapitel ist für die Stilprüfung zu lang. Teile es in kleinere Kapitel auf.",
    });
    expect(assistance.checkStyle).not.toHaveBeenCalled();
    // The server counts an emoji as one character.
    rerender({ current: chapter(`👍${"a".repeat(199_999)}`) });
    await act(async () => result.current.check());
    expect(assistance.checkStyle).toHaveBeenCalledOnce();
    expect(result.current).toMatchObject({ phase: "idle", checked: true });
  });

  it("hides a group at once when it is switched off, and names the changed rules", async () => {
    assistance.checkStyle.mockResolvedValue({
      issues: [finding(0, 2, "fillerWord"), finding(3, 6, "passive")],
    });
    const current = chapter("Es war so.");
    const { result, rerender } = setup({ current, manuscript: { styleGroupsOff: [] } });
    await act(async () => result.current.check());
    expect(result.current.issues).toHaveLength(2);
    rerender({ current, manuscript: { styleGroupsOff: ["passive"] } });
    expect(result.current.issues.map(({ category }) => category)).toEqual(["fillerWord"]);
    expect(result.current.outdated).toBe(true);
  });

  it("drops the answer of a run that a newer one replaced", async () => {
    const first = heldAnswer();
    const second = heldAnswer();
    const { result } = setup({ current: chapter("Es war so.") });
    act(() => result.current.check());
    act(() => result.current.check());
    expect(assistance.checkStyle.mock.calls[0]?.[2].aborted).toBe(true);
    await first.answer([finding(0, 2, "repeatedWord")]);
    expect(result.current.phase).toBe("checking");
    await second.answer([]);
    expect(result.current).toMatchObject({ phase: "idle", issues: [] });
  });

  it("says what failed and keeps the findings it had", async () => {
    assistance.checkStyle.mockResolvedValueOnce({ issues: [finding(0, 2, "repeatedWord")] });
    const { result } = setup({ current: chapter("Es war so.") });
    await act(async () => result.current.check());
    const held = heldAnswer();
    act(() => result.current.check());
    await held.fail(refused("writing_assistance.rate_limited"));
    expect(result.current.phase).toBe("error");
    expect(result.current.error).toBe(
      "Die Schreibhilfe ist gerade ausgelastet. Versuche es gleich erneut.",
    );
    expect(result.current.issues).toHaveLength(1);
  });

  it("stays silent when a newer run of this tab took its place on the server", async () => {
    const held = heldAnswer();
    const { result } = setup({ current: chapter("Es war so.") });
    act(() => result.current.check());
    await held.fail(refused("writing_assistance.superseded"));
    expect(result.current).toMatchObject({ phase: "idle", error: "" });
  });

  it("finds the author's own words without LanguageTool and as the text is written", () => {
    const manuscript = { styleWords: ["eben"] };
    const { result, rerender } = setup({
      current: chapter("Es war eben so."),
      manuscript,
      status: missing,
    });
    expect(result.current.issues).toMatchObject([
      { from: 7, to: 11, category: "ownWord", style: true },
    ]);
    expect(result.current).toMatchObject({ checked: false, outdated: false });
    rerender({ current: chapter("Eben war es eben so."), manuscript, status: missing });
    expect(result.current.issues.map(({ from }) => from)).toEqual([0, 12]);
    expect(assistance.checkStyle).not.toHaveBeenCalled();
  });

  it("reports a place once, as the author's word", async () => {
    assistance.checkStyle.mockResolvedValue({
      issues: [finding(7, 11, "repeatedWord"), finding(0, 15, "longSentence")],
    });
    const { result } = setup({
      current: chapter("Es war eben so."),
      manuscript: { styleWords: ["eben"] },
    });
    await act(async () => result.current.check());
    expect(result.current.issues.map(({ category }) => category)).toEqual([
      "ownWord",
      "longSentence",
    ]);
  });

  it("leaves out an ignored word at once, but not a finding that merely contains it", async () => {
    assistance.checkStyle.mockResolvedValue({
      issues: [finding(0, 4, "repeatedWord"), finding(0, 12, "phrase")],
    });
    const current = chapter("Eben war es.");
    const { result, rerender } = setup({ current });
    await act(async () => result.current.check());
    expect(result.current.issues).toHaveLength(2);
    rerender({ current, manuscript: { styleIgnoredWords: ["eben"] } });
    expect(result.current.issues.map(({ category }) => category)).toEqual(["phrase"]);
    // It is no rule of the run, so the run is still up to date.
    expect(result.current.outdated).toBe(false);
  });
});
