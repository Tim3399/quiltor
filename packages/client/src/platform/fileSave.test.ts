import { afterEach, describe, expect, it, vi } from "vitest";
import { uiLocaleStorageKey } from "../i18n";
import { createPlatformGateway } from "./createPlatformGateway";
import { saveTextFile } from "./fileSave";
import { quiltorClient } from "./index";

type Bridge = { invoke: ReturnType<typeof vi.fn> };

function installBridge(invoke: Bridge["invoke"]) {
  (window as unknown as { pywebview?: { api: Bridge } }).pywebview = { api: { invoke } };
}

function response(status: "saved" | "cancelled") {
  return vi
    .fn()
    .mockImplementation((request) =>
      Promise.resolve({ version: 1, id: request.id, ok: true, result: { status } }),
    );
}

afterEach(() => {
  delete (window as unknown as { pywebview?: unknown }).pywebview;
  quiltorClient.platform.preferences.remove(uiLocaleStorageKey);
  vi.restoreAllMocks();
});

describe("host file save", () => {
  it("downloads through an anchor in the browser", async () => {
    let download = "";
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      download = this.download;
    });
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test");
    await saveTextFile(
      createPlatformGateway(),
      "Prolog / Rückkehr.md",
      "# Kapitel\n",
      "Export failed",
    );
    expect(click).toHaveBeenCalledOnce();
    expect(download).toBe("Prolog - Rückkehr.md");
  });

  it("hands the export to the native bridge in the desktop app instead of to an anchor", async () => {
    // An <a download> is, in the desktop app, precisely the path that produces nothing and
    // on macOS blocks the window as well -- see src/quiltor/hosts/desktop/bridge/api.py.
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => undefined);
    const save = response("saved");
    installBridge(save);
    await saveTextFile(
      createPlatformGateway(),
      "Prolog / Rückkehr.md",
      "# Kapitel\n",
      "Export failed",
    );
    expect(click).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        version: 1,
        operation: "file.save",
        payload: {
          name: "Prolog - Rückkehr.md",
          content: btoa("# Kapitel\n"),
          encoding: "base64",
        },
      }),
    );
  });

  it("stays quiet when the save dialog is cancelled", async () => {
    installBridge(response("cancelled"));
    await expect(
      saveTextFile(createPlatformGateway(), "Kapitel.md", "Text", "Export failed"),
    ).resolves.toBeUndefined();
  });

  it("reports a failed export instead of swallowing it", async () => {
    installBridge(
      vi.fn().mockImplementation((request) =>
        Promise.resolve({
          version: 1,
          id: request.id,
          ok: false,
          error: { code: "file.unheard_of", retryable: true },
        }),
      ),
    );
    await expect(
      saveTextFile(createPlatformGateway(), "Kapitel.md", "Text", "Export failed"),
    ).rejects.toThrow("Export failed");
  });

  it("names a failed write instead of the generic fallback", async () => {
    installBridge(
      vi.fn().mockImplementation((request) =>
        Promise.resolve({
          version: 1,
          id: request.id,
          ok: false,
          error: { code: "file.write_failed", retryable: true },
        }),
      ),
    );
    await expect(
      saveTextFile(createPlatformGateway(), "Kapitel.md", "Text", "Export failed"),
    ).rejects.toThrow("Die Datei konnte nicht geschrieben werden.");
  });

  it.each([
    [
      "file.dialog_failed",
      "Der Speichern-Dialog ließ sich nicht öffnen. Versuche es erneut.",
      "The save dialog could not be opened. Try again.",
    ],
    [
      "file.write_failed",
      "Die Datei konnte nicht geschrieben werden. Prüfe Speicherplatz und Schreibrechte und versuche es erneut.",
      "The file could not be written. Check storage space and write permissions, and try again.",
    ],
    [
      "native_bridge.not_ready",
      "Die Desktop-App ist noch nicht bereit. Versuche es gleich erneut.",
      "The desktop app is not ready yet. Try again in a moment.",
    ],
    [
      "native_bridge.capability_unavailable",
      "Speichern ist in dieser Fassung der Desktop-App nicht verfügbar.",
      "Saving is not available in this version of the desktop app.",
    ],
    ["file.decode_failed", "Export failed", "Export failed"],
    ["constructor", "Export failed", "Export failed"],
  ])("words the code %s in the interface language", async (code, german, english) => {
    installBridge(
      vi.fn().mockImplementation((request) =>
        Promise.resolve({
          version: 1,
          id: request.id,
          ok: false,
          error: { code, retryable: true },
        }),
      ),
    );
    const save = () =>
      saveTextFile(createPlatformGateway(), "Kapitel.md", "Text", "Export failed").then(
        () => "",
        (error: Error) => error.message,
      );
    await expect(save()).resolves.toBe(german);
    quiltorClient.platform.preferences.set(uiLocaleStorageKey, "en");
    await expect(save()).resolves.toBe(english);
  });

  it("reports a bridge failure without a verdict too", async () => {
    installBridge(vi.fn().mockRejectedValue(new Error("bridge is gone")));
    await expect(
      saveTextFile(createPlatformGateway(), "Kapitel.md", "Text", "Export failed"),
    ).rejects.toThrow("Export failed");
  });
});
