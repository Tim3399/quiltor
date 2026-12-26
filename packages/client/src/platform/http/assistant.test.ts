import { afterEach, describe, expect, it, vi } from "vitest";
import { createPlatformGateway } from "../createPlatformGateway";
import { createHttpApplicationGateway } from ".";

const answer = (body: unknown) =>
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(body)));

afterEach(() => vi.unstubAllGlobals());

// The polls of an open drawer refresh no token and may not know the account's roles (D-722).
describe("the assistant's polls", () => {
  const { assistant } = createHttpApplicationGateway(createPlatformGateway());

  it.each(["status", "usage"] as const)("answer null for %s while it is unknown", async (poll) => {
    answer({ ok: true, state: "unknown" });
    await expect(assistant[poll]()).resolves.toBeNull();
  });

  it("pass a status that says something on", async () => {
    answer({ ok: true, available: false, premium: false });
    await expect(assistant.status()).resolves.toEqual({
      ok: true,
      available: false,
      premium: false,
    });
  });
});
