import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isOutcomeUnknown, RestoreKeys } from "../application/requestKeys";
import { createBackupHttpGateway } from "./backup";
import { createHistoryHttpGateway } from "./history";
import { createHttpApplicationState } from "./request";

let fetchMock: ReturnType<typeof vi.fn>;
const sentKeys = () =>
  fetchMock.mock.calls.map(
    ([, init]) => (init.headers as Record<string, string>)["Idempotency-Key"],
  );
const answer = (status: number, body: string) =>
  new Response(body, { status, headers: { "Content-Type": "application/json" } });
const coded = (code: string) => JSON.stringify({ ok: false, error: { code, params: {} } });

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function clicks() {
  const keys = new RestoreKeys();
  const state = createHttpApplicationState();
  const backup = createBackupHttpGateway(state);
  const history = createHistoryHttpGateway(state);
  return {
    backup: (name: string) =>
      keys.attempt(`backup:${name}`, (key) => backup.restore(name, key)).catch((reason) => reason),
    version: (id: string) =>
      keys.attempt(`version:${id}`, (key) => history.restore(id, key)).catch((reason) => reason),
  };
}

describe("RestoreKeys", () => {
  it.each([
    ["a lost connection", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["a 500 without a code", () => Promise.resolve(answer(500, "<html>"))],
    ["a 502 of a proxy", () => Promise.resolve(answer(502, "bad gateway"))],
    ["a 520 of a proxy", () => Promise.resolve(answer(520, ""))],
    ["a 200 that was cut off", () => Promise.resolve(answer(200, '{"ok":tr'))],
  ])("sends the same key again after %s", async (_name, outcome) => {
    fetchMock.mockImplementation(outcome);
    const click = clicks();
    expect(isOutcomeUnknown(await click.backup("one"))).toBe(true);
    await click.backup("one");
    const [first, second] = sentKeys();
    expect(first).toMatch(/^[A-Za-z0-9-]{8,64}$/);
    expect(second).toBe(first);
  });

  it.each([
    ["a 503 the server names", () => Promise.resolve(answer(503, coded("storage.locked")))],
    ["a 500 the server names", () => Promise.resolve(answer(500, coded("server.error")))],
    ["a 409", () => Promise.resolve(answer(409, coded("backup.restore_target_changed")))],
    ["a 400 without a code", () => Promise.resolve(answer(400, ""))],
    ["a success", () => Promise.resolve(answer(200, '{"ok":true}'))],
  ])("takes a new key after %s", async (_name, outcome) => {
    fetchMock.mockImplementation(outcome);
    const click = clicks();
    expect(isOutcomeUnknown(await click.backup("one"))).toBe(false);
    await click.backup("one");
    const [first, second] = sentKeys();
    expect(second).not.toBe(first);
  });

  it("counts a version as restored once the 200 is there, readable or not", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(answer(200, '{"ok":tr')));
    const click = clicks();
    await click.version("one");
    await click.version("one");
    const [first, second] = sentKeys();
    expect(second).not.toBe(first);
  });

  it("keeps a key of its own for every target", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    const click = clicks();
    await click.backup("one");
    await click.backup("two");
    await click.version("one");
    await click.backup("one");
    const [one, two, version, again] = sentKeys();
    expect(new Set([one, two, version]).size).toBe(3);
    expect(again).toBe(one);
  });

  it("gives the key up ten minutes after the first click", async () => {
    vi.useFakeTimers();
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    const click = clicks();
    await click.backup("one");
    vi.setSystemTime(Date.now() + 10 * 60 * 1000 - 1);
    await click.backup("one");
    vi.setSystemTime(Date.now() + 1);
    await click.backup("one");
    const [first, second, third] = sentKeys();
    expect(second).toBe(first);
    expect(third).not.toBe(first);
  });

  it("forgets the key once the second click has its answer", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    fetchMock.mockImplementation(() => Promise.resolve(answer(200, '{"ok":true}')));
    const click = clicks();
    await click.backup("one");
    await click.backup("one");
    await click.backup("one");
    const [first, second, third] = sentKeys();
    expect(second).toBe(first);
    expect(third).not.toBe(first);
  });
});
