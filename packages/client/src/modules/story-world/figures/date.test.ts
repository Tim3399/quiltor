import { describe, expect, it } from "vitest";
import { type MessageKey, translateUiMessage, type UiLocale } from "../../../i18n";
import { formatDuration, formatMomentDate, momentDateDiffDays } from "./date";

const translate =
  (locale: UiLocale) => (key: MessageKey, params?: Record<string, string | number>) =>
    translateUiMessage(locale, key, params);

describe("momentDateDiffDays", () => {
  it("returns undefined when either date is missing", () => {
    expect(momentDateDiffDays(undefined, "1420-03-12")).toBeUndefined();
    expect(momentDateDiffDays("1420-03-12", undefined)).toBeUndefined();
    expect(momentDateDiffDays(undefined, undefined)).toBeUndefined();
  });

  it("returns undefined for malformed dates", () => {
    expect(momentDateDiffDays("not-a-date", "1420-03-12")).toBeUndefined();
  });

  it("returns 0 for the same day", () => {
    expect(momentDateDiffDays("1420-03-12", "1420-03-12")).toBe(0);
  });

  it("counts days correctly across a month boundary", () => {
    expect(momentDateDiffDays("1420-03-30", "1420-04-02")).toBe(3);
  });

  it("counts days correctly across a year boundary", () => {
    expect(momentDateDiffDays("1420-12-30", "1421-01-02")).toBe(3);
  });

  it("returns a negative count when the dates are reversed", () => {
    expect(momentDateDiffDays("1420-03-12", "1420-03-10")).toBe(-2);
  });
});

describe("formatDuration", () => {
  it("formats zero, singular, and plural day counts", () => {
    const t = translate("de");
    expect(formatDuration(0, t)).toBe("am selben Tag");
    expect(formatDuration(1, t)).toBe("1 Tag");
    expect(formatDuration(3, t)).toBe("3 Tage");
  });

  it("speaks the language of the interface (T-299)", () => {
    const t = translate("en");
    expect([0, 1, 3].map((days) => formatDuration(days, t))).toEqual([
      "on the same day",
      "1 day",
      "3 days",
    ]);
  });
});

describe("formatMomentDate", () => {
  it("writes the date as the interface language does (T-299)", () => {
    expect(formatMomentDate("1420-03-12", "de")).toBe("12.03.1420");
    expect(formatMomentDate("1420-03-12", "en")).toBe("03/12/1420");
    expect(formatMomentDate("not-a-date", "en")).toBe("not-a-date");
  });
});
