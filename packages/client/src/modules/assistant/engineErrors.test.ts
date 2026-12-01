import { describe, expect, it } from "vitest";
import { NetworkFailure } from "../../platform";
import { assistantCallErrorMessage, assistantErrorMessage } from "./engineErrors";

const key = (name: string) => name;

describe("assistantErrorMessage", () => {
  it("words a lost connection from the locale, not from the browser", () => {
    const error = new NetworkFailure("general", new TypeError("Failed to fetch"));
    expect(assistantErrorMessage(error, key as never)).toBe("assistantErrorUnreachable");
  });

  it("keeps a plain TypeError's own text, it is not a lost connection", () => {
    expect(
      assistantErrorMessage(new TypeError("Cannot read properties of undefined"), key as never),
    ).toBe("Cannot read properties of undefined");
  });
});

describe("assistantCallErrorMessage", () => {
  it("words a lost connection in German and keeps any other text", () => {
    expect(
      assistantCallErrorMessage(new NetworkFailure("general", new TypeError("Load failed"))),
    ).toBe("Der Server ist nicht erreichbar. Prüfe deine Verbindung und versuche es noch einmal.");
    expect(assistantCallErrorMessage(new TypeError("x is not a function"))).toBe(
      "x is not a function",
    );
  });
});
