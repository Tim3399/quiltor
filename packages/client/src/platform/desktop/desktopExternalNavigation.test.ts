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

  it("does not second-guess a refusal of the host", async () => {
    const invoke = vi.fn().mockResolvedValue({
      version: 1,
      id: requestFixture.id,
      ok: false,
      error: { code: "native_bridge.invalid_request", retryable: false },
    });
    installBridge(invoke as never);
    const fallback = { open: vi.fn() };

    desktopExternalNavigation(fallback, () => requestFixture.id).open("javascript:alert(1)");
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
    await Promise.resolve();

    expect(fallback.open).not.toHaveBeenCalled();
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
