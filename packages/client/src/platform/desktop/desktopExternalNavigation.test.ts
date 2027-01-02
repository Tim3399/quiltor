import { afterEach, describe, expect, it, vi } from "vitest";
import requestFixture from "../../../../../contracts/fixtures/native-bridge/browser-open-request.v1.json";
import successFixture from "../../../../../contracts/fixtures/native-bridge/browser-open-success.v1.json";
import schema from "../../../../../contracts/native-bridge/v1.schema.json";
import { createPlatformGateway } from "../createPlatformGateway";
import { installBrokenHost, installDesktopHost } from "../testing/desktopHost";
import { desktopExternalNavigation } from "./desktopExternalNavigation";

afterEach(() => {
  delete window.pywebview;
  vi.restoreAllMocks();
});

describe("external navigation", () => {
  it("opens an address through browser.open in the desktop and never calls window.open", async () => {
    const invoke = vi.fn(async (request: { id: string }) => ({
      ...successFixture,
      id: request.id,
    }));
    installDesktopHost(invoke as never);
    const windowOpen = vi.spyOn(window, "open").mockReturnValue(null);
    const gateway = createPlatformGateway();

    const opened = await gateway.externalNavigation.open(requestFixture.payload.url);

    expect(opened).toBe(true);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith({ ...requestFixture, id: expect.any(String) });
    expect(windowOpen).not.toHaveBeenCalled();
  });

  it("sends the encoded form of an address, the only one the host takes", async () => {
    const invoke = vi.fn().mockResolvedValue({ ...successFixture, id: "normal" });
    installDesktopHost(invoke);

    await desktopExternalNavigation({ open: vi.fn() }, () => "normal").open(
      'HTTPS://M\u00fcnchen.example/a b"c?d=\u00fc',
    );

    expect(invoke.mock.calls[0]?.[0].payload.url).toBe(
      "https://xn--mnchen-3ya.example/a%20b%22c?d=%C3%BC",
    );
  });

  it("encodes a backslash that the URL standard leaves in query and fragment", async () => {
    const invoke = vi.fn().mockResolvedValue({ ...successFixture, id: "backslash" });
    installDesktopHost(invoke);

    await desktopExternalNavigation({ open: vi.fn() }, () => "backslash").open(
      "https://example.org/a\\b?next=C:\\x#c\\d",
    );

    const sent: string = invoke.mock.calls[0]?.[0].payload.url;
    expect(sent).toBe("https://example.org/a/b?next=C:%5Cx#c%5Cd");
    const rule = schema.$defs.browserOpenPayload.properties.url.pattern;
    expect(sent).toMatch(new RegExp(rule, "u"));
  });

  it("uses window.open in the browser and never touches a bridge", async () => {
    const windowOpen = vi.spyOn(window, "open").mockReturnValue(null);
    const gateway = createPlatformGateway();

    await expect(gateway.externalNavigation.open("https://quiltor.app/login")).resolves.toBe(true);

    expect(windowOpen).toHaveBeenCalledWith(
      "https://quiltor.app/login",
      "_blank",
      "noopener,noreferrer",
    );
  });

  it("leaves an address of this server to the browser even in the desktop", () => {
    const invoke = vi.fn();
    installDesktopHost(invoke as never);
    const windowOpen = vi.spyOn(window, "open").mockReturnValue(null);

    createPlatformGateway().externalNavigation.open("/login?ui_locales=de");

    expect(invoke).not.toHaveBeenCalled();
    expect(windowOpen).toHaveBeenCalledTimes(1);
  });

  it.each([
    "native_bridge.invalid_request",
    "native_bridge.capability_unavailable",
    "native_bridge.rate_limited",
    "native_bridge.internal_error",
  ])("says that nothing was opened on %s and warns without the address", async (code) => {
    const invoke = vi.fn().mockResolvedValue({
      version: 1,
      id: requestFixture.id,
      ok: false,
      error: { code, retryable: false },
    });
    installDesktopHost(invoke);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fallback = { open: vi.fn() };

    await expect(
      desktopExternalNavigation(fallback, () => requestFixture.id).open(
        "https://quiltor.app/?state=secret-state",
      ),
    ).resolves.toBe(false);

    expect(fallback.open).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0])).toContain(code);
    expect(String(warn.mock.calls[0])).not.toContain("secret-state");
  });

  it.each([
    ["nonsense", { nonsense: true }],
    ["the answer to another request", { ...successFixture, id: "somebody-else" }],
    ["an answer of another version", { ...successFixture, version: 2 }],
    ["another status word", { ...successFixture, result: { status: "saved" } }],
    ["a second field in the result", { ...successFixture, result: { status: "opened", x: 1 } }],
    ["a second field in the answer", { ...successFixture, x: 1 }],
  ])("tries window.open and reports failure on %s", async (_name, answer) => {
    installDesktopHost(vi.fn().mockResolvedValue(answer));
    const fallback = { open: vi.fn().mockResolvedValue(true) };

    await expect(
      desktopExternalNavigation(fallback, () => successFixture.id).open("https://quiltor.app/"),
    ).resolves.toBe(false);

    expect(fallback.open).toHaveBeenCalledWith("https://quiltor.app/");
  });

  it("leaves an address alone that the host took without an answer (T-277)", async () => {
    vi.useFakeTimers();
    try {
      installDesktopHost(() => new Promise(() => undefined));
      const fallback = { open: vi.fn().mockResolvedValue(true) };
      vi.spyOn(console, "warn").mockImplementation(() => undefined);

      const opened = desktopExternalNavigation(fallback).open("https://quiltor.app/");
      await vi.advanceTimersByTimeAsync(10_000);

      await expect(opened).resolves.toBe(false);
      expect(fallback.open).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("tries window.open and reports failure when the bridge rejects", async () => {
    installBrokenHost();
    const fallback = { open: vi.fn().mockResolvedValue(true) };

    await expect(
      desktopExternalNavigation(fallback).open("https://quiltor.app/login"),
    ).resolves.toBe(false);

    expect(fallback.open).toHaveBeenCalledWith("https://quiltor.app/login");
  });
});
