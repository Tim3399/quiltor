import { renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { passageRange, usePassageTarget } from "./usePassageTarget";

const BODY = "Der Morgen lag still.\n\n  Anna wartete am Kai.  \n\nDas Schiff kam spät.";

describe("passageRange (T-432)", () => {
  it("finds the paragraph a part begins with, although the server trimmed it", () => {
    const from = BODY.indexOf("Anna");
    expect(passageRange(BODY, "Anna wartete am Kai.\n\nDas Schiff kam spät.")).toEqual({
      from,
      to: from + "Anna wartete am Kai.".length,
    });
  });
  it("takes the next paragraph of the part when the first one was rewritten", () => {
    const from = BODY.indexOf("Das Schiff");
    expect(passageRange(BODY, "Anna ging fort.\n\nDas Schiff kam spät.")?.from).toBe(from);
  });
  it("knows when nothing of the passage is left", () => {
    expect(passageRange(BODY, "Ein ganz anderer Satz.")).toBeNull();
    expect(passageRange(BODY, "  ")).toBeNull();
  });
});

describe("passageRange: the cited part, or nothing (F-N19s1-5)", () => {
  it("goes where most of the part still follows each other, not to the first scene break", () => {
    const body = "Eins.\n\n* * *\n\nZwei neu.\n\n* * *\n\nDrei.";
    expect(passageRange(body, "Zwei.\n\n* * *\n\nDrei.")).toEqual({ from: 25, to: 30 });
  });
  it("takes no scene break and no half paragraph for the place", () => {
    expect(passageRange("Eins.\n\n* * *\n\nZwei.", "Fort.\n\n* * *\n\nWeg.")).toBeNull();
    expect(passageRange("Er sagte Ja. und ging.", "Ja.")).toBeNull();
  });
  it("says nothing when two places are equally good", () => {
    expect(passageRange("Ja.\n\nNein.\n\nJa.", "Fort.\n\nJa.")).toBeNull();
  });
  it("finds a piece of a paragraph that is longer than a part", () => {
    const long = `${"a".repeat(1400)} und das Ende.`;
    expect(passageRange(long, "a".repeat(1400))).toEqual({ from: 0, to: 1400 });
  });
});

describe("usePassageTarget: the notice (F-N19s1-10, -11)", () => {
  const editor = { current: null };
  const base = {
    passage: "Fort.",
    targetId: "a",
    targetRequestId: 1,
    targetExists: true,
    current: { id: "a", body: "Da." },
    editor,
  };
  const setup = (initialProps: Parameters<typeof usePassageTarget>[0]) =>
    renderHook(usePassageTarget, { initialProps });

  it("goes when another chapter is opened", () => {
    const hook = setup(base);
    expect(hook.result.current.passageMissing).toBe(true);
    hook.rerender({ ...base, current: { id: "b", body: "Dort." } });
    expect(hook.result.current.passageMissing).toBe(false);
    hook.rerender(base);
    expect(hook.result.current.passageMissing).toBe(false);
  });

  it("comes up for a deleted chapter and leaves no request behind", () => {
    const gone = { ...base, targetExists: false, current: { id: "b", body: "Dort." } };
    const hook = setup(gone);
    expect(hook.result.current.passageMissing).toBe(true);
    // Restored and opened later: nothing pulls the caret or speaks up.
    hook.rerender(base);
    expect(hook.result.current.passageMissing).toBe(false);
  });
});
