import { afterEach, describe, expect, it, vi } from "vitest";
import { randomId, uid } from "./id";

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

afterEach(() => vi.unstubAllGlobals());

describe("ids at a plain http address, where crypto.randomUUID is missing", () => {
  it("makes distinct version 4 ids from getRandomValues", () => {
    const real = globalThis.crypto;
    vi.stubGlobal("crypto", { getRandomValues: real.getRandomValues.bind(real) });
    const first = randomId();
    expect(first).toMatch(UUID_V4);
    expect(randomId()).not.toBe(first);
    expect(uid("n_")).toMatch(/^n_[0-9a-f]{8}$/);
  });
});
