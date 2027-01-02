import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import hostedFixture from "../../../../../contracts/fixtures/application-api/capabilities/hosted.v1.json";
import { ApplicationGatewayError, quiltorClient } from "../../platform";
import { installAllowed } from "../../shared/capabilities";
import { STATUS_POLL_MS } from "../../shared/hooks/useStatusTick";
import { useCapabilities } from "./useCapabilities";

afterEach(() => vi.restoreAllMocks());

function render(capabilities: () => Promise<unknown>) {
  vi.spyOn(quiltorClient.application.capabilities, "current").mockImplementation(
    capabilities as typeof quiltorClient.application.capabilities.current,
  );
  const identity = vi.spyOn(quiltorClient.application.identity, "current");
  return { ...renderHook(() => useCapabilities()), identity };
}

const notFound = () => Promise.reject(new ApplicationGatewayError("Not found", "not_found"));

describe("useCapabilities", () => {
  it("is null until the server answers, then reports its flags", async () => {
    let answer!: (value: unknown) => void;
    const { result, identity } = render(() => new Promise((resolve) => (answer = resolve)));
    expect(result.current.instance).toBeNull();
    expect(result.current.known).toBe(false);
    answer({ instance: hostedFixture.instance, user: {} });
    await waitFor(() => expect(result.current.instance).toEqual(hostedFixture.instance));
    expect(result.current.known).toBe(true);
    expect(identity).not.toHaveBeenCalled();
  });

  it.each([
    ["a 404", notFound],
    ["no network", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["an answer that is not v1", () => Promise.resolve(null)],
  ])(
    "offers neither sync nor signing out and asks nobody else on %s (T-188)",
    async (_, answer) => {
      const { result, identity } = render(answer);
      await waitFor(() =>
        expect(result.current.instance).toEqual({
          multiUser: false,
          signOut: false,
          deviceSync: false,
        }),
      );
      expect(result.current.known).toBe(false);
      expect(identity).not.toHaveBeenCalled();
    },
  );

  it("takes an answer that does not say whether there are accounts as not known (F-N21s1-3)", async () => {
    const { multiUser: _, ...rest } = hostedFixture.instance;
    const { result } = render(() => Promise.resolve({ instance: rest, user: { serverAi: true } }));
    await waitFor(() => expect(result.current.user).toEqual({ serverAi: true }));
    expect(result.current.known).toBe(false);
  });
});

describe("useCapabilities user flags (T-102 D, D-T-102-F1)", () => {
  afterEach(() => vi.useRealTimers());

  const local = { ...hostedFixture.instance, multiUser: false };

  function serve(instance = hostedFixture.instance) {
    const state = { serverAi: false };
    const current = vi
      .spyOn(quiltorClient.application.capabilities, "current")
      .mockImplementation(async () => ({ instance, user: { serverAi: state.serverAi } }));
    return { state, current };
  }

  async function tick(ms = STATUS_POLL_MS) {
    await act(async () => {
      vi.advanceTimersByTime(ms);
    });
  }

  it("re-reads serverAi when the drawer is opened, and never on a timer while it stays open", async () => {
    vi.useFakeTimers();
    const { state, current } = serve();
    const { result, rerender } = renderHook(({ open }) => useCapabilities(open), {
      initialProps: { open: false },
    });
    await act(async () => {});
    expect(result.current.user).toEqual({ serverAi: false });

    state.serverAi = true;
    await act(async () => rerender({ open: true }));
    expect(result.current.user).toEqual({ serverAi: true });
    expect(current).toHaveBeenCalledTimes(2);

    await tick(10 * 60_000);
    await act(async () => rerender({ open: false }));
    await tick(10 * 60_000);
    expect(current).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["gains focus", () => window.dispatchEvent(new Event("focus"))],
    ["becomes visible", () => document.dispatchEvent(new Event("visibilitychange"))],
  ])("re-reads once when the window %s", async (_, signal) => {
    vi.useFakeTimers();
    const { current } = serve();
    renderHook(() => useCapabilities(false));
    await act(async () => {});
    await act(async () => {
      signal();
    });
    expect(current).toHaveBeenCalledTimes(2);
  });

  it("re-reads exactly once when the window gains focus and becomes visible", async () => {
    vi.useFakeTimers();
    const { state, current } = serve();
    const { result } = renderHook(() => useCapabilities(false));
    await act(async () => {});
    state.serverAi = true;
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(current).toHaveBeenCalledTimes(2);
    expect(result.current.user).toEqual({ serverAi: true });
    await tick(60_000);
    expect(current).toHaveBeenCalledTimes(2);
  });

  it("ignores a visibilitychange to hidden", async () => {
    vi.useFakeTimers();
    const { current } = serve();
    renderHook(() => useCapabilities(false));
    await act(async () => {});
    const hidden = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    hidden.mockRestore();
    expect(current).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["401", "unauthorized"],
    ["404", "not_found"],
  ])("ends re-reading on a %s", async (_, code) => {
    const current = vi
      .spyOn(quiltorClient.application.capabilities, "current")
      .mockResolvedValueOnce({ instance: hostedFixture.instance, user: { serverAi: true } })
      .mockRejectedValue(new ApplicationGatewayError("refused", code));
    const { result, rerender } = renderHook(({ open }) => useCapabilities(open), {
      initialProps: { open: false },
    });
    await act(async () => {});
    await act(async () => rerender({ open: true }));
    expect(current).toHaveBeenCalledTimes(2);
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      rerender({ open: false });
    });
    await act(async () => rerender({ open: true }));
    expect(current).toHaveBeenCalledTimes(2);
    expect(result.current.user).toEqual({ serverAi: true });
  });

  it("never re-reads without a session, drawer opened or not", async () => {
    const { current } = serve(local);
    const { rerender } = renderHook(({ open }) => useCapabilities(open), {
      initialProps: { open: false },
    });
    await act(async () => {});
    await act(async () => rerender({ open: true }));
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(current).toHaveBeenCalledTimes(1);
  });

  it("keeps the known user flags when a re-read fails otherwise, and asks again next time", async () => {
    const current = vi
      .spyOn(quiltorClient.application.capabilities, "current")
      .mockResolvedValueOnce({ instance: hostedFixture.instance, user: { serverAi: true } })
      .mockRejectedValue(new TypeError("Failed to fetch"));
    const { result } = renderHook(() => useCapabilities());
    await act(async () => {});
    for (let focus = 0; focus < 2; focus += 1) {
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });
    }
    expect(current).toHaveBeenCalledTimes(3);
    expect(result.current.user).toEqual({ serverAi: true });
  });
});

describe("installAllowed", () => {
  it("prefers the capability, then the status route, then allows", () => {
    expect(installAllowed(false, true)).toBe(false);
    expect(installAllowed(true, false)).toBe(true);
    expect(installAllowed(undefined, false)).toBe(false);
    expect(installAllowed(undefined, true)).toBe(true);
    expect(installAllowed(undefined, undefined)).toBe(true);
  });
});
