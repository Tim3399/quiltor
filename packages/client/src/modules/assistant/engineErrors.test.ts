import { describe, expect, it } from "vitest";
import { ApplicationGatewayError, ASSISTANT_UNREACHABLE_CODE } from "../../platform";
import { assistantErrorMessage } from "./engineErrors";

const key = (name: string) => name;

describe("assistantErrorMessage", () => {
  it("words an unreachable server from the locale, not from the browser", () => {
    const error = new ApplicationGatewayError("Failed to fetch", ASSISTANT_UNREACHABLE_CODE);
    expect(assistantErrorMessage(error, key as never)).toBe("assistantErrorUnreachable");
  });

  it("keeps a plain TypeError's own text, it is not a network failure", () => {
    expect(
      assistantErrorMessage(new TypeError("Cannot read properties of undefined"), key as never),
    ).toBe("Cannot read properties of undefined");
  });
});
