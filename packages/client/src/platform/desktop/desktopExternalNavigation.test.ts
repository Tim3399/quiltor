import { afterEach, describe, expect, it, vi } from "vitest";
import requestFixture from "../../../../../contracts/fixtures/native-bridge/browser-open-request.v1.json";
import successFixture from "../../../../../contracts/fixtures/native-bridge/browser-open-success.v1.json";
import { createPlatformGateway } from "../createPlatformGateway";
import { desktopExternalNavigation } from "./desktopExternalNavigation";
import type { NativeBridgeV1 } from "./nativeBridgeV1";

function installBridge(invoke: ReturnType<typeof vi.fn>) {
  window.pywebview = { api: { invoke: invoke as NativeBridgeV1["invoke"] } };
}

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
    installBridge(invoke as never);
    const windowOpen = vi.spyOn(window, "open").mockReturnValue(null);
    const gateway = createPlatformGateway();

    gateway.externalNavigation.open(requestFixture.payload.url);
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));

    expect(invoke).toHaveBeenCalledWith({ ...requestFixture, id: expect.any(String) });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(windowOpen).not.toHaveBeenCalled();
  });

  it("uses window.open in the browser and never touches a bridge", () => {
    const windowOpen = vi.spyOn(window, "open").mockReturnValue(null);
    const gateway = createPlatformGateway();

    gateway.externalNavigation.open("https://quiltor.app/login");

    expect(windowOpen).toHaveBeenCalledWith(
      "https://quiltor.app/login",
      "_blank",
      "noopener,noreferrer",
    );
  });

  it("leaves an address of this server to the browser even in the desktop", () => {
    const invoke = vi.fn();
    installBridge(invoke as never);
    const windowOpen = vi.spyOn(window, "open").mockReturnValue(null);

    createPlatformGateway().externalNavigation.open("/login?ui_locales=de");

    expect(invoke).not.toHaveBeenCalled();
    expect(windowOpen).toHaveBeenCalledTimes(1);
  });

  it.each(["native_bridge.invalid_request", "native_bridge.capability_unavailable"])(
    "does not second-guess the host's verdict %s but warns without the address",
    async (code) => {
      const invoke = vi.fn().mockResolvedValue({
        version: 1,
        id: requestFixture.id,
        ok: false,
        error: { code, retryable: false },
      });
      installBridge(invoke as never);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const fallback = { open: vi.fn() };

      desktopExternalNavigation(fallback, () => requestFixture.id).open(
        "https://quiltor.app/?state=secret-state",
      );
      await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1));

      expect(fallback.open).not.toHaveBeenCalled();
      expect(String(warn.mock.calls[0])).toContain(code);
      expect(String(warn.mock.calls[0])).not.toContain("secret-state");
    },
  );

  it("falls back to the browser when the launcher failed", async () => {
    const invoke = vi.fn().mockResolvedValue({
      version: 1,
      id: requestFixture.id,
      ok: false,
      error: { code: "native_bridge.internal_error", retryable: true },
    });
    installBridge(invoke as never);
    const fallback = { open: vi.fn() };

    desktopExternalNavigation(fallback, () => requestFixture.id).open("https://quiltor.app/login");

    await vi.waitFor(() => expect(fallback.open).toHaveBeenCalledWith("https://quiltor.app/login"));
  });

  it("falls back to the browser when the bridge fails or answers garbage", async () => {
    const fallback = { open: vi.fn() };
    installBridge(vi.fn().mockRejectedValue(new Error("gone")));
    desktopExternalNavigation(fallback).open("https://quiltor.app/login");
    await vi.waitFor(() => expect(fallback.open).toHaveBeenCalledTimes(1));

    installBridge(vi.fn().mockResolvedValue({ nonsense: true }));
    desktopExternalNavigation(fallback).open("https://quiltor.app/login");
    await vi.waitFor(() => expect(fallback.open).toHaveBeenCalledTimes(2));
  });
});
