import { describe, expect, it } from "vitest";
import { passageRange } from "./usePassageTarget";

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
