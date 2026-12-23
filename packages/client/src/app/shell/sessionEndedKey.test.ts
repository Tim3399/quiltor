import { describe, expect, it } from "vitest";
import { shared as de } from "../../../../../locales/de/shared";
import { shared as en } from "../../../../../locales/en/shared";
import { sessionEndedKey } from "./sessionEndedKey";

describe("sessionEndedKey", () => {
  it.each([
    [true, false, "saveSessionEnded"],
    [false, false, "saveSessionEndedNotKept"],
    [true, true, "saveSessionEndedInPlace"],
    [false, true, "saveSessionEndedNotKeptInPlace"],
  ] as const)("draft kept %s, in place %s -> %s", (draftKept, inPlace, key) => {
    expect(sessionEndedKey(draftKept, inPlace)).toBe(key);
  });

  it("has the web and the desktop sentence in both languages, and the web ones as before", () => {
    for (const messages of [de, en]) {
      const web = [messages.saveSessionEnded, messages.saveSessionEndedNotKept];
      const desktop = [messages.saveSessionEndedInPlace, messages.saveSessionEndedNotKeptInPlace];
      expect(new Set([...web, ...desktop]).size).toBe(4);
    }
    expect(de.saveSessionEnded).toContain("in einem neuen Tab");
    expect(de.saveSessionEndedNotKept).toContain("in einem neuen Tab");
    expect(de.saveSessionEndedInPlace).not.toContain("Tab");
    expect(de.saveSessionEndedNotKeptInPlace).not.toContain("Tab");
    // The English sentences by what they say, not only as four strings that differ.
    expect(en.saveSessionEnded).toContain("in a new tab");
    expect(en.saveSessionEndedNotKept).toContain("in a new tab");
    expect(en.saveSessionEndedInPlace).toContain("Sign in again");
    expect(en.saveSessionEndedNotKeptInPlace).toContain("Sign in again");
    expect(en.saveSessionEndedInPlace).not.toContain("tab");
    expect(en.saveSessionEndedNotKeptInPlace).not.toContain("tab");
  });
});
