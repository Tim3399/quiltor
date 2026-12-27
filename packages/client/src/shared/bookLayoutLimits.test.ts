import { describe, expect, it } from "vitest";
import schema from "../../../../contracts/application-api/manuscript/v1.schema.json";
import {
  BOOK_LAYOUT_LIMITS,
  BOOK_PAGE_SIDES,
  type BookLayoutNumber,
  leavesTextArea,
  withinBookLayoutLimits,
} from "./bookLayoutLimits";

describe("the limits of the book layout", () => {
  // tests/python/test_document_wire_v1.py holds the server's against the same schema.
  it("are those of the contract, number by number", () => {
    const contract = Object.entries(
      schema.$defs.bookLayout.properties as Record<
        string,
        { type?: string; minimum?: number; maximum?: number }
      >,
    )
      .filter(([, rule]) => rule.type === "number" || rule.type === "integer")
      .map(([key, { type, minimum, maximum }]) => [
        key,
        { min: minimum, max: maximum, ...(type === "integer" ? { whole: true } : {}) },
      ]);
    expect(BOOK_LAYOUT_LIMITS).toEqual(Object.fromEntries(contract));
  });

  it("leave the text its room for any margins that have to shrink", () => {
    const short: string[] = [];
    for (const page of [80, 100.3])
      for (let inner = 20.1; inner <= 100; inner += 6.7)
        for (let outer = 40.2; outer <= 100; outer += 5.9)
          for (const gutter of [0, 19.7, 39.4]) {
            const layout = {
              pageWidthMm: page,
              marginInnerMm: Math.round(inner * 10) / 10,
              marginOuterMm: Math.round(outer * 10) / 10,
              gutterMm: gutter,
              pageHeightMm: page,
              marginTopMm: Math.round(inner * 10) / 10,
              marginBottomMm: Math.round(outer * 10) / 10,
            } as Record<BookLayoutNumber, number>;
            const fitted = withinBookLayoutLimits(layout);
            if (!BOOK_PAGE_SIDES.every((side) => leavesTextArea(fitted, side)))
              short.push(JSON.stringify(layout));
          }
    expect(short).toEqual([]);
  });
});
