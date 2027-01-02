import { act, cleanup, renderHook } from "@testing-library/react";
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

it("shows nothing for a day on which only a typo was mended", () => {
  const { result, rerender } = open(book({ writingDays: { "2026-03-29": 0 } }));
  expect(result.current.shown).toBe(false);
  // Cut more than written, as before the garden.
  rerender({ manuscript: book({ writingDays: { "2026-03-29": -4 } }), worldId: "a" });
  expect(result.current).toMatchObject({ shown: true, words: 0 });
  rerender({ manuscript: book({ writingDays: { "2026-03-29": 0 } }), worldId: "a" });
  expect(result.current.shown).toBe(true);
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

it("keeps the share of the day when the book reaches its goal", () => {
  const words = (count: number, written: number) =>
    book({
      chapters: [{ id: "c1", title: "", body: "wort ".repeat(count), note: "" }],
      writingGoal: { wordTarget: 100, dueDate: "2026-03-30" },
      writingDays: { "2026-03-29": written },
    });
  const { result, rerender } = open(words(60, 40));
  expect(result.current).toMatchObject({ shown: true, words: 40, target: 40 });
  rerender({ manuscript: words(120, 100), worldId: "a" });
  expect(result.current).toMatchObject({ shown: true, words: 100, target: 40 });
});

it.each([
  [undefined, false],
  [500, true],
])("begins the new day at midnight, with a goal of %s", (dailyWords, shown) => {
  const { result } = open(
    book({
      writingDays: { "2026-03-29": 3 },
      ...(dailyWords && { writingGoal: { dailyWords } }),
    }),
  );
  expect(result.current).toMatchObject({ today: "2026-03-29", words: 3, shown: true });
  act(() => vi.advanceTimersByTime(12 * 3_600_000));
  expect(result.current).toMatchObject({ today: "2026-03-30", words: 0, shown });
});
