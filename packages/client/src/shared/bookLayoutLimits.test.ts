import { describe, expect, it } from "vitest";
import schema from "../../../../contracts/application-api/manuscript/v1.schema.json";
import { BOOK_LAYOUT_LIMITS } from "./bookLayoutLimits";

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
});
