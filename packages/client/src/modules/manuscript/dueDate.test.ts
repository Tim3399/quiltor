import { afterEach, describe, expect, it } from "vitest";
import { calendarDay } from "../../shared/calendarDay";
import { daysThrough, duePlan } from "./dueDate";
import type { Manuscript } from "./model";

const words = (count: number) => Array(count).fill("wort").join(" ");
const book = (count: number, rest: Partial<Manuscript> = {}): Manuscript => ({
  chapters: [
    { id: "c1", title: "Eins", body: words(count), note: "" },
    { id: "c2", title: "Zwei", body: words(50), note: "", inBook: false },
  ],
  writingGoal: { wordTarget: 1000, dueDate: "2026-03-30" },
  ...rest,
});

describe("the days of a due date", () => {
  const zone = process.env.TZ;
  afterEach(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });

  it.each([
    [new Date(2026, 2, 28), "2026-03-30"],
    [new Date(2026, 9, 24), "2026-10-26"],
  ])("are three over the change of the clocks in Berlin: %s", (from, last) => {
    process.env.TZ = "Europe/Berlin";
    for (const hour of [0, 12, 23]) {
      const first = new Date(from.getFullYear(), from.getMonth(), from.getDate(), hour, 30);
      expect(daysThrough(calendarDay(first), last)).toBe(3);
    }
  });

  it("are one on the day itself and none after it", () => {
    expect(daysThrough("2026-03-30", "2026-03-30")).toBe(1);
    expect(daysThrough("2026-03-31", "2026-03-30")).toBe(0);
  });
});

describe("what the due date asks of today", () => {
  it("shares the rest among the days, today included, and rounds up", () => {
    expect(duePlan(book(0), "2026-03-28")).toEqual({ state: "open", days: 3, perDay: 334 });
  });

  it("asks for the whole rest on the due day", () => {
    expect(duePlan(book(400), "2026-03-30")).toEqual({ state: "open", days: 1, perDay: 600 });
  });

  it("does not move while the author writes", () => {
    // 100 this morning, 200 written since.
    const later = book(300, { writingDays: { "2026-03-28": 200, "2026-03-27": 9 } });
    expect(duePlan(later, "2026-03-28")).toEqual({ state: "open", days: 3, perDay: 300 });
    const removed = book(80, { writingDays: { "2026-03-28": -20 } });
    expect(duePlan(removed, "2026-03-28")).toMatchObject({ perDay: 300 });
    // More removed today than is missing: still a number to write.
    const cut = book(999, { writingDays: { "2026-03-28": -20 } });
    expect(duePlan(cut, "2026-03-28")).toMatchObject({ perDay: 1 });
  });

  it("says when the day is over, the goal is reached, or there is none", () => {
    expect(duePlan(book(400), "2026-03-31")).toEqual({ state: "past", missing: 600 });
    expect(duePlan(book(1000), "2026-03-28")).toEqual({ state: "reached" });
    expect(duePlan(book(1000), "2026-04-28")).toEqual({ state: "reached" });
    expect(duePlan(book(1, { writingGoal: { dueDate: "2026-03-30" } }), "2026-03-28")).toEqual({
      state: "noGoal",
    });
    expect(duePlan(book(1, { writingGoal: { wordTarget: 5 } }), "2026-03-28")).toBeNull();
  });
});
