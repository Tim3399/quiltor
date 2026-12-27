import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import { ApplicationGatewayError, NetworkFailure } from "../../platform";
import { keepsDraft, useAutosave } from "./useAutosave";

// T-427: the moments at which unsaved work is handed over to be kept on the device.

function wrapper({ children }: { children: ReactNode }) {
  return <I18nProvider>{children}</I18nProvider>;
}

const gatewayError = (code: string, category: ApplicationGatewayError["category"]) =>
  new ApplicationGatewayError("Text", code, { category });

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function autosave(save: (value: { body: string }) => Promise<unknown>) {
  const onUnsaved = vi.fn();
  const onSaved = vi.fn();
  const hook = renderHook(
    ({ value }) => useAutosave(value, save, undefined, { onUnsaved, onSaved }),
    { initialProps: { value: { body: "geladen" } }, wrapper },
  );
  const type = (body: string) => hook.rerender({ value: { body } });
  return { ...hook, onUnsaved, onSaved, type };
}

const hanging = () => new Promise<never>(() => undefined);
const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

describe("a failure that keeps a draft", () => {
  it.each([
    ["a lost connection", new NetworkFailure("Text", new TypeError("Failed to fetch")), true],
    ["a proxy without a server", gatewayError("unavailable", "unavailable"), true],
    ["a server that is busy", gatewayError("server.busy", "unavailable"), true],
    ["an ended session", gatewayError("auth.unauthenticated", "unauthorized"), true],
    ["an account over its limit", gatewayError("world.quota", "forbidden"), true],
    ["a world that is gone (T-528)", gatewayError("request.not_found", "not_found"), true],
    ["a server without the route", gatewayError("route_not_found", "not_found"), false],
    ["a 404 of a proxy", gatewayError("not_found", "not_found"), false],
    ["a conflict", gatewayError("document.revision_conflict", "conflict"), false],
    ["a refused document", gatewayError("document.invalid_wire", "invalid_request"), false],
    [
      "a document the client cannot send (T-700)",
      gatewayError("save.client_invalid", "invalid_request"),
      true,
    ],
    ["another refusal", gatewayError("forbidden", "forbidden"), false],
    ["a mistake of our own", new TypeError("x is not a function"), false],
  ])("is %s: %s", (_name, reason, keeps) => {
    expect(keepsDraft(reason)).toBe(keeps);
  });
});

describe("a save that does not answer", () => {
  it("hands the text over after three seconds, and not before", async () => {
    const { type, onUnsaved } = autosave(hanging);
    type("neu");
    await advance(800);
    await advance(2999);
    expect(onUnsaved).not.toHaveBeenCalled();
    await advance(1);
    expect(onUnsaved).toHaveBeenCalledExactlyOnceWith({ body: "neu" }, { kind: "pending" });
  });

  it("hands over what is typed meanwhile, at most every 800 ms", async () => {
    const { type, onUnsaved } = autosave(hanging);
    type("neu");
    await advance(3800);
    onUnsaved.mockClear();
    type("neu 1");
    await advance(400);
    type("neu 2");
    await advance(399);
    expect(onUnsaved).not.toHaveBeenCalled();
    await advance(1);
    expect(onUnsaved).toHaveBeenCalledExactlyOnceWith({ body: "neu 2" }, { kind: "pending" });
    await advance(5000);
    expect(onUnsaved).toHaveBeenCalledOnce();
  });

  it("is no longer waited for once it answers", async () => {
    let answer: (value: unknown) => void = () => undefined;
    const { type, onUnsaved, onSaved } = autosave(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    type("neu");
    await advance(2000);
    await act(async () => answer(undefined));
    await advance(5000);
    expect(onSaved).toHaveBeenCalledExactlyOnceWith({ body: "neu" });
    expect(onUnsaved).not.toHaveBeenCalled();
  });

  it("is no longer waited for once it failed", async () => {
    let fail: (reason: unknown) => void = () => undefined;
    const { type, onUnsaved } = autosave(
      () =>
        new Promise((_resolve, reject) => {
          fail = reject;
        }),
    );
    type("neu");
    await advance(2000);
    await act(async () => fail(new Error("x")));
    expect(onUnsaved).toHaveBeenCalledOnce();
    await advance(5000);
    expect(onUnsaved).toHaveBeenCalledOnce();
  });

  it("is watched the same way when it is a decision about a conflict", async () => {
    const { rerender, result, onUnsaved } = autosave(() => Promise.resolve());
    const draft = { body: "neu" };
    rerender({ value: draft });
    act(() => void result.current.resolve(draft, hanging).catch(() => undefined));
    await advance(2999);
    expect(onUnsaved).not.toHaveBeenCalled();
    await advance(1);
    expect(onUnsaved).toHaveBeenCalledExactlyOnceWith(draft, { kind: "pending" });
  });
});

describe("a page that goes", () => {
  const hide = (state: "hidden" | "visible") => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
    document.dispatchEvent(new Event("visibilitychange"));
  };

  it("hands over what is not saved yet, before the first save as well", () => {
    const { type, onUnsaved } = autosave(hanging);
    type("eben getippt");
    act(() => void window.dispatchEvent(new Event("pagehide")));
    expect(onUnsaved).toHaveBeenCalledExactlyOnceWith(
      { body: "eben getippt" },
      { kind: "leaving" },
    );
  });

  it("does so when it is hidden, not when it is shown again", () => {
    const { type, onUnsaved } = autosave(hanging);
    type("eben getippt");
    act(() => hide("visible"));
    expect(onUnsaved).not.toHaveBeenCalled();
    act(() => hide("hidden"));
    expect(onUnsaved).toHaveBeenCalledOnce();
  });

  it("hands over nothing when everything is saved", async () => {
    const { type, onUnsaved } = autosave(() => Promise.resolve());
    window.dispatchEvent(new Event("pagehide"));
    type("neu");
    await advance(900);
    window.dispatchEvent(new Event("pagehide"));
    act(() => hide("hidden"));
    expect(onUnsaved).not.toHaveBeenCalled();
  });
});
