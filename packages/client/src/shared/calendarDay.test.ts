import { afterEach, expect, it } from "vitest";
import { calendarDay } from "./calendarDay";

const zone = process.env.TZ;
afterEach(() => {
  if (zone === undefined) delete process.env.TZ;
  else process.env.TZ = zone;
});

it.each([
  ["Europe/Berlin", "2026-07-15T22:30:00Z", "2026-07-16"],
  ["Europe/Berlin", "2026-07-15T21:30:00Z", "2026-07-15"],
  ["America/New_York", "2026-07-15T04:30:00Z", "2026-07-15"],
  ["America/New_York", "2026-07-16T03:30:00Z", "2026-07-15"],
])("half past midnight and before it belong to the day there: %s, %s", (tz, moment, day) => {
  process.env.TZ = tz;
  const date = new Date(moment);
  // The zone is really set, otherwise the test says nothing.
  expect([0, 23]).toContain(date.getHours());
  expect(calendarDay(date)).toBe(day);
});

it("writes month and day with two digits", () => {
  expect(calendarDay(new Date(2026, 2, 4, 12))).toBe("2026-03-04");
});
