import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Manuscript } from "../../modules/manuscript";
import { useTodayWords } from "./useTodayWords";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 2, 29, 12));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const book = (rest: Partial<Manuscript> = {}): Manuscript => ({ chapters: [], ...rest });
const open = (manuscript: Manuscript, worldId = "a") =>
  renderHook((props) => useTodayWords(props.manuscript, props.worldId), {
    initialProps: { manuscript, worldId },
  });

it("shows nothing new without a goal and without a word", () => {
  expect(open(book({ writingDays: { "2026-03-28": 12 } })).result.current.shown).toBe(false);
  // The goal of the book says nothing about today.
  expect(open(book({ writingGoal: { wordTarget: 9 } })).result.current.shown).toBe(false);
});

it("shows the goal of the day before the first word", () => {
  const { result } = open(book({ writingGoal: { dailyWords: 500 } }));
  expect(result.current).toMatchObject({ shown: true, words: 0, target: 500 });
});

it("takes the share of the due date where no goal of a day is set", () => {
  const due = { wordTarget: 300, dueDate: "2026-03-31" };
  expect(open(book({ writingGoal: due })).result.current).toMatchObject({
    shown: true,
    target: 100,
  });
  const own = open(book({ writingGoal: { ...due, dailyWords: 500 } }));
  expect(own.result.current.target).toBe(500);
  const past = open(book({ writingGoal: { ...due, dueDate: "2026-03-28" } }));
  expect(past.result.current).toMatchObject({ shown: false, target: undefined });
});

it("stays for the day once it was shown, in this world only", () => {
  const { result, rerender } = open(book({ writingDays: { "2026-03-29": 3 } }));
  expect(result.current).toMatchObject({ shown: true, words: 3 });
  rerender({ manuscript: book(), worldId: "a" });
  expect(result.current).toMatchObject({ shown: true, words: 0 });
  rerender({ manuscript: book(), worldId: "b" });
  expect(result.current.shown).toBe(false);
});
