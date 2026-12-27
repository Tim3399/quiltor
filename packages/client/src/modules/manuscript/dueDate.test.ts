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
    [2, 28, "2026-03-30"],
    [9, 24, "2026-10-26"],
  ])("are three over the change of the clocks in Berlin: month %i, day %i", (month, day, last) => {
    process.env.TZ = "Europe/Berlin";
    // No date is made before the zone is set, or it would be one of the machine's zone.
    for (const hour of [0, 12, 23]) {
      const first = new Date(2026, month, day, hour, 30);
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
    expect(duePlan(book(0), "2026-03-28")).toEqual({
      state: "open",
      days: 3,
      perDay: 334,
      share: 334,
    });
  });

  it("asks for the whole rest on the due day", () => {
    expect(duePlan(book(400), "2026-03-30")).toEqual({
      state: "open",
      days: 1,
      perDay: 600,
      share: 600,
    });
  });

  it("has a share for the day that does not move while the author writes", () => {
    // 100 this morning, 200 written since.
    const later = book(300, { writingDays: { "2026-03-28": 200, "2026-03-27": 9 } });
    expect(duePlan(later, "2026-03-28")).toMatchObject({ days: 3, share: 300 });
    const removed = book(80, { writingDays: { "2026-03-28": -20 } });
    expect(duePlan(removed, "2026-03-28")).toMatchObject({ share: 300 });
    // 900 this morning, 150 written since: the goal of the day stays although the book is done.
    const done = book(1050, { writingDays: { "2026-03-28": 150 } });
    expect(duePlan(done, "2026-03-28")).toEqual({ state: "reached", share: 34 });
  });

  it.each([
    ["500 this morning, 400 written", 900, 400, "2026-03-30", 100, 500],
    ["700 this morning, 200 cut", 500, -200, "2026-03-30", 500, 300],
    ["1,200 this morning, 700 cut", 500, -700, "2026-03-30", 500, 500],
    ["the same with ten days left", 500, -700, "2026-03-21", 50, 50],
  ])("names what is missing now: %s", (_name, now, written, today, perDay, share) => {
    const manuscript = book(now, { writingDays: { [today]: written } });
    expect(duePlan(manuscript, today)).toMatchObject({ state: "open", perDay, share });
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
