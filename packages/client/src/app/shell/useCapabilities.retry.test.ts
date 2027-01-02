import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import hostedFixture from "../../../../../contracts/fixtures/application-api/capabilities/hosted.v1.json";
import { ApplicationGatewayError, quiltorClient } from "../../platform";
import { CAPABILITIES_RETRY_MS, useCapabilities } from "./useCapabilities";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const NO_ACCOUNTS_NAMED = { instance: { deviceSync: true }, user: {} };
const refused = (status: number) => new ApplicationGatewayError("refused", "unknown", { status });

describe("useCapabilities asks again after a failed start (D-T-275-F5)", () => {
  it("replaces what stands in by the real answer once the request goes through", async () => {
    vi.useFakeTimers();
    let up = false;
    const current = vi
      .spyOn(quiltorClient.application.capabilities, "current")
      .mockImplementation(async () => {
        if (!up) throw new TypeError("Failed to fetch");
        return { instance: hostedFixture.instance, user: { serverAi: true } };
      });
    const { result, unmount } = renderHook(() => useCapabilities());
    await act(async () => {});
    expect(result.current.instance?.clientAi).toBeUndefined();

    up = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CAPABILITIES_RETRY_MS);
    });
    expect(result.current.instance).toEqual(hostedFixture.instance);
    expect(result.current.user).toEqual({ serverAi: true });

    // Answered: it does not ask again.
    const calls = current.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CAPABILITIES_RETRY_MS * 3);
    });
    expect(current).toHaveBeenCalledTimes(calls);
    unmount();
  });

  // Without an answer the page keeps no drafts, so an answered failure is asked again as well.
  it.each([
    ["an answer that is not v1", () => Promise.resolve(null)],
    ["an answer that does not name accounts", () => Promise.resolve(NO_ACCOUNTS_NAMED)],
    ["a 500", () => Promise.reject(refused(500))],
    ["a 429", () => Promise.reject(refused(429))],
  ])(
    "asks again on the timer after %s, until the server has said (F-N21s1-2)",
    async (_, answer) => {
      vi.useFakeTimers();
      const current = vi
        .spyOn(quiltorClient.application.capabilities, "current")
        .mockImplementationOnce(answer)
        .mockImplementationOnce(answer)
        .mockResolvedValue({ instance: hostedFixture.instance, user: {} });
      const { result, unmount } = renderHook(() => useCapabilities());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(CAPABILITIES_RETRY_MS);
      });
      expect(current).toHaveBeenCalledTimes(2);
      expect(result.current.known).toBe(false);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(CAPABILITIES_RETRY_MS * 4);
      });
      expect(current).toHaveBeenCalledTimes(3);
      expect(result.current.known).toBe(true);
      unmount();
    },
  );

  const focused = () => act(async () => void window.dispatchEvent(new Event("focus")));
  const saying = (...answers: (() => Promise<unknown>)[]) => {
    vi.useFakeTimers();
    const current = vi.spyOn(quiltorClient.application.capabilities, "current");
    for (const answer of answers) current.mockImplementationOnce(answer as never);
    return current.mockResolvedValue({ instance: hostedFixture.instance, user: {} });
  };

  it("keeps the timer when an action gets an answer that does not name accounts", async () => {
    const current = saying(
      () => Promise.reject(refused(500)),
      () => Promise.resolve(NO_ACCOUNTS_NAMED),
    );
    const { result } = renderHook(() => useCapabilities());
    await act(async () => {});
    await focused();
    expect(current).toHaveBeenCalledTimes(2);
    expect(result.current.known).toBe(false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CAPABILITIES_RETRY_MS);
    });
    expect(current).toHaveBeenCalledTimes(3);
    expect(result.current.known).toBe(true);
  });

  it("stays known when a later answer does not name accounts", async () => {
    const current = saying(
      () => Promise.resolve({ instance: hostedFixture.instance, user: {} }),
      () => Promise.resolve({ ...NO_ACCOUNTS_NAMED, user: { serverAi: true } }),
    );
    const { result } = renderHook(() => useCapabilities());
    await act(async () => {});
    await focused();
    expect(current).toHaveBeenCalledTimes(2);
    // The answer was read, and took nothing away.
    expect(result.current.user).toEqual({ serverAi: true });
    expect(result.current.known).toBe(true);
    expect(result.current.instance?.multiUser).toBe(true);
  });

  it.each([401, 404])("does not ask again on the timer after a %i", async (status) => {
    vi.useFakeTimers();
    const code = status === 401 ? "unauthorized" : "not_found";
    const current = vi
      .spyOn(quiltorClient.application.capabilities, "current")
      .mockRejectedValue(new ApplicationGatewayError("refused", code, { status }));
    const { unmount } = renderHook(() => useCapabilities());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CAPABILITIES_RETRY_MS * 3);
    });
    expect(current).toHaveBeenCalledTimes(1);
    unmount();
  });
});

describe("useCapabilities after an answered failure at start (F-584s8-1)", () => {
  type Hook = { rerender: (props: { open: boolean }) => void };
  const focus = () => window.dispatchEvent(new Event("focus"));
  const visible = () => document.dispatchEvent(new Event("visibilitychange"));
  const openDrawer = ({ rerender }: Hook) => rerender({ open: true });
  const failure = (code: string, status: number) => () =>
    Promise.reject(new ApplicationGatewayError("refused", code, { status }));
  const notV1 = () => Promise.resolve(null);

  function start(first: () => Promise<unknown>) {
    const answer = { instance: hostedFixture.instance, user: { serverAi: true } };
    const current = vi
      .spyOn(quiltorClient.application.capabilities, "current")
      .mockImplementationOnce(first as typeof quiltorClient.application.capabilities.current)
      .mockImplementation(async () => structuredClone(answer));
    const hook = renderHook(({ open }) => useCapabilities(open), {
      initialProps: { open: false },
    });
    return { current, hook };
  }

  it.each([
    ["500, then focus", failure("unavailable", 500), focus],
    ["429, then visible", failure("unknown", 429), visible],
    ["an answer that is not v1, then the drawer", notV1, openDrawer],
  ] as const)("reads the instance on the next action: %s", async (_, first, action) => {
    const { current, hook } = start(first);
    await act(async () => {});
    expect(hook.result.current.instance?.clientAi).toBeUndefined();
    expect(current).toHaveBeenCalledTimes(1);

    await act(async () => action(hook));
    expect(hook.result.current.instance).toEqual(hostedFixture.instance);
    expect(hook.result.current.user).toEqual({ serverAi: true });
    expect(current).toHaveBeenCalledTimes(2);

    // Known now: a later re-read leaves the instance as it is.
    const known = hook.result.current.instance;
    await act(async () => focus());
    expect(current).toHaveBeenCalledTimes(3);
    expect(hook.result.current.instance).toBe(known);
  });

  it.each([
    ["401", "unauthorized", 401],
    ["404", "not_found", 404],
  ])("does not ask again after a %s", async (_, code, status) => {
    const { current, hook } = start(failure(code, status));
    await act(async () => {});
    await act(async () => focus());
    await act(async () => openDrawer(hook));
    expect(current).toHaveBeenCalledTimes(1);
  });

  it("ends the retry of an unreached server once an action brought the answer", async () => {
    vi.useFakeTimers();
    const { current, hook } = start(() => Promise.reject(new TypeError("Failed to fetch")));
    await act(async () => {});
    await act(async () => focus());
    expect(hook.result.current.instance).toEqual(hostedFixture.instance);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CAPABILITIES_RETRY_MS * 3);
    });
    expect(current).toHaveBeenCalledTimes(2);
  });
});

describe("useCapabilities when an action overtakes the start retry (F-584s10-1, F-584s11-1)", () => {
  type Answer = Awaited<ReturnType<typeof quiltorClient.application.capabilities.current>>;
  const focus = () => window.dispatchEvent(new Event("focus"));
  const unreached = () => new TypeError("Failed to fetch");
  const signedOut = () => new ApplicationGatewayError("refused", "unauthorized", { status: 401 });
  const answer = (serverAi: boolean) =>
    ({ instance: structuredClone(hostedFixture.instance), user: { serverAi } }) as Answer;

  /** The start request reaches no server; every later request is settled by the test, in order. */
  async function start() {
    vi.useFakeTimers();
    const requests: { resolve: (value: Answer) => void; reject: (error: Error) => void }[] = [];
    const current = vi
      .spyOn(quiltorClient.application.capabilities, "current")
      .mockImplementationOnce(() => Promise.reject(unreached()))
      .mockImplementation(
        () => new Promise<Answer>((resolve, reject) => requests.push({ resolve, reject })),
      );
    const hook = renderHook(() => useCapabilities());
    await act(async () => {});
    expect(current).toHaveBeenCalledTimes(1);
    return { current, hook, requests };
  }

  const wait = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });

  /** The retry is on its way (request 0) when the window gains focus (request 1). */
  async function startWithRetryOnItsWay() {
    const started = await start();
    await wait(CAPABILITIES_RETRY_MS);
    await act(async () => focus());
    expect(started.current).toHaveBeenCalledTimes(3);
    return started;
  }

  it("schedules no further retry once an action brought the answer", async () => {
    const { current, hook, requests } = await startWithRetryOnItsWay();
    await act(async () => requests[1]?.resolve(answer(true)));
    await act(async () => requests[0]?.reject(unreached()));
    await wait(CAPABILITIES_RETRY_MS * 3);
    expect(current).toHaveBeenCalledTimes(3);
    expect(hook.result.current.instance).toEqual(hostedFixture.instance);
  });

  it("drops the waiting retry once an action met a 401", async () => {
    const { current, requests } = await start();
    await act(async () => focus());
    await act(async () => requests[0]?.reject(signedOut()));
    await wait(CAPABILITIES_RETRY_MS * 3);
    expect(current).toHaveBeenCalledTimes(2);
  });

  it("schedules no further retry once an action met a 401", async () => {
    const { current, requests } = await startWithRetryOnItsWay();
    await act(async () => requests[1]?.reject(signedOut()));
    await act(async () => requests[0]?.reject(unreached()));
    await wait(CAPABILITIES_RETRY_MS * 3);
    expect(current).toHaveBeenCalledTimes(3);
  });

  it("keeps what an action answered when the older start request answers late", async () => {
    const { hook, requests } = await startWithRetryOnItsWay();
    await act(async () => requests[1]?.resolve(answer(true)));
    const known = hook.result.current.instance;
    await act(async () => requests[0]?.resolve(answer(false)));
    expect(hook.result.current.user).toEqual({ serverAi: true });
    expect(hook.result.current.instance).toBe(known);
  });
});
