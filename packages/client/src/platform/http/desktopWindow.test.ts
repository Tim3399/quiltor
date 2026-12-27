import { afterEach, describe, expect, it, vi } from "vitest";
import fixture from "../../../../../contracts/fixtures/application-api/capabilities/desktop-disposable.v1.json";
import local from "../../../../../contracts/fixtures/application-api/capabilities/local.v1.json";
import { createPlatformGateway } from "../createPlatformGateway";
import { rememberDesktopWindow } from "../desktopWindow";
import { saveTextFile } from "../fileSave";
import { installDesktopHost } from "../testing/desktopHost";
import { createCapabilitiesHttpGateway } from "./capabilities";

afterEach(() => {
  delete window.pywebview;
  rememberDesktopWindow(false);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function serverSays(capabilities: unknown) {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(capabilities)));
  await createCapabilitiesHttpGateway().current();
}

function watchDownloads() {
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test");
  return vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
}

describe("a desktop window without its bridge (T-277)", () => {
  it("reports no file as saved and says that the connection is missing", async () => {
    await serverSays(fixture);
    const click = watchDownloads();
    const platform = createPlatformGateway();

    await expect(platform.files.save("Kapitel.md", new Blob(["Text"]))).resolves.toEqual({
      status: "failed",
      code: "native_bridge.not_connected",
    });
    await expect(saveTextFile(platform, "Kapitel.md", "Text", "Export failed")).rejects.toThrow(
      "Das Fenster hat keine Verbindung zum Programm. Es wurde keine Datei gespeichert.",
    );
    expect(click).not.toHaveBeenCalled();
  });

  it("does not count an external address as opened", async () => {
    await serverSays(fixture);
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const { externalNavigation } = createPlatformGateway();

    await expect(externalNavigation.open("https://quiltor.app/")).resolves.toBe(false);
    await expect(externalNavigation.open("/login")).resolves.toBe(true);
    expect(open).toHaveBeenCalledTimes(2);
  });

  it("saves through the bridge where it is there", async () => {
    await serverSays(fixture);
    installDesktopHost((request: { id: string }) => ({
      version: 1,
      id: request.id,
      ok: true,
      result: { status: "saved" },
    }));

    await expect(
      createPlatformGateway().files.save("Kapitel.md", new Blob(["Text"])),
    ).resolves.toEqual({ status: "saved" });
  });

  it("leaves a browser its downloads", async () => {
    await serverSays(local);
    const click = watchDownloads();

    await expect(
      createPlatformGateway().files.save("Kapitel.md", new Blob(["Text"])),
    ).resolves.toEqual({ status: "saved" });
    expect(click).toHaveBeenCalledTimes(1);
  });
});
