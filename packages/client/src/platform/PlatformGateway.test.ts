import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPlatformGateway } from "./createPlatformGateway";
import type { PlatformGateway } from "./PlatformGateway";
import { createQuiltorClient } from "./QuiltorClient";
import { createApplicationGatewayStub } from "./testing/createApplicationGatewayStub";
import { installDesktopHost } from "./testing/desktopHost";

describe("PlatformGateway", () => {
  beforeEach(() => {
    localStorage.clear();
    delete window.pywebview;
  });

  afterEach(() => vi.restoreAllMocks());

  it("keeps host preferences behind the client boundary", () => {
    const platform = createPlatformGateway();
    platform.preferences.set("theme", "dark");
    expect(platform.preferences.get("theme")).toBe("dark");
    platform.preferences.remove("theme");
    expect(platform.preferences.get("theme")).toBeNull();
  });

  it("forgets at the sign-out what was not to stay on this device (T-264)", () => {
    const { secrets } = createPlatformGateway();
    localStorage.setItem("quiltor-secret:from-before-holders", "c");
    secrets.setHolder("local");
    expect(localStorage.getItem("quiltor-secret:from-before-holders")).toBeNull();
    secrets.set("for-the-tab", "a", { remember: false });
    secrets.set("for-the-device", "b", { remember: true });
    secrets.endSession();
    expect(secrets.get("for-the-tab")).toBeNull();
    expect(secrets.get("for-the-device")).toBe("b");
    secrets.remove("for-the-device");
    secrets.setHolder(null);
  });

  it.each([
    ["de", "NUL-Datei.md"],
    ["en", "NUL-File.md"],
  ])("renames a Windows device name in the page's language %s (T-299)", async (lang, name) => {
    const save = vi.fn().mockResolvedValue({ status: "saved" });
    document.documentElement.lang = lang;
    try {
      await createPlatformGateway({ files: { save } }).files.save("NUL.md", new Blob(["Text"]));
      expect(save).toHaveBeenCalledWith(name, expect.any(Blob));
    } finally {
      document.documentElement.lang = "";
    }
  });

  it("composes a host-selected application transport with platform capabilities", () => {
    const platform = createPlatformGateway();
    const application = createApplicationGatewayStub({
      metadata: { version: vi.fn().mockResolvedValue({ ok: true, version: "native-test" }) },
    });

    const client = createQuiltorClient(platform, application);

    expect(client.platform).toBe(platform);
    expect(client.application).toBe(application);
  });

  describe("without navigator.clipboard, as over plain http (T-685)", () => {
    function withoutClipboard(execCommand: () => boolean) {
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
      Object.defineProperty(document, "execCommand", { configurable: true, value: execCommand });
    }

    function pageWithSelection() {
      const button = document.createElement("button");
      const paragraph = document.createElement("p");
      paragraph.textContent = "Ein markierter Satz.";
      document.body.append(button, paragraph);
      button.focus();
      document.getSelection()?.selectAllChildren(paragraph);
      return { button, paragraph };
    }

    afterEach(() => {
      document.body.replaceChildren();
    });

    it("copies through a selection and gives focus and selection back", async () => {
      let copied = "";
      const execCommand = vi.fn(() => {
        const field = document.activeElement as HTMLTextAreaElement;
        copied = field.value.slice(field.selectionStart, field.selectionEnd);
        return true;
      });
      withoutClipboard(execCommand);
      const { button } = pageWithSelection();

      await createPlatformGateway().clipboard.writeText("Quiltor");

      expect(execCommand).toHaveBeenCalledWith("copy");
      expect(copied).toBe("Quiltor");
      expect(document.activeElement).toBe(button);
      expect(String(document.getSelection())).toBe("Ein markierter Satz.");
      expect(document.querySelector("textarea")).toBeNull();
    });

    it("throws when the fallback is refused, and still gives focus and selection back", async () => {
      const execCommand = vi.fn(() => false);
      withoutClipboard(execCommand);
      const { button } = pageWithSelection();

      await expect(createPlatformGateway().clipboard.writeText("Quiltor")).rejects.toThrow();

      expect(execCommand).toHaveBeenCalledWith("copy");
      expect(document.activeElement).toBe(button);
      expect(String(document.getSelection())).toBe("Ein markierter Satz.");
      expect(document.querySelector("textarea")).toBeNull();
    });

    it("leaves the focus on the button when setting the selection pulls it away", async () => {
      withoutClipboard(() => true);
      const { button, paragraph } = pageWithSelection();
      const editor = document.createElement("div");
      editor.tabIndex = 0;
      document.body.append(editor);
      const selection = document.getSelection()!;
      const set = selection.setBaseAndExtent.bind(selection);
      // What Chromium and Safari do for a selection inside editable text.
      const spy = vi.spyOn(selection, "setBaseAndExtent").mockImplementation((...args) => {
        set(...args);
        editor.focus();
      });

      await createPlatformGateway().clipboard.writeText("Quiltor");

      expect(spy).toHaveBeenCalledWith(paragraph, 0, paragraph, 1);
      expect(document.activeElement).toBe(button);
    });

    it("leaves the selection inside a text field as it was", async () => {
      withoutClipboard(() => true);
      const input = document.createElement("input");
      input.value = "Der Hafen";
      document.body.append(input);
      input.focus();
      input.setSelectionRange(4, 9);
      // A text field keeps its own selection; the page's must not be set over it.
      const spy = vi.spyOn(document.getSelection()!, "setBaseAndExtent");

      await createPlatformGateway().clipboard.writeText("Quiltor");

      expect(spy).not.toHaveBeenCalled();

      expect(document.activeElement).toBe(input);
      expect([input.selectionStart, input.selectionEnd]).toEqual([4, 9]);
    });
  });

  it("routes clipboard and external navigation through browser capabilities", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const platform = createPlatformGateway();

    await platform.clipboard.writeText("Quiltor");
    await expect(platform.externalNavigation.open("https://example.com/sign-in")).resolves.toBe(
      true,
    );

    expect(writeText).toHaveBeenCalledWith("Quiltor");
    expect(open).toHaveBeenCalledWith(
      "https://example.com/sign-in",
      "_blank",
      "noopener,noreferrer",
    );
  });

  it("uses the desktop file capability when the native bridge is present", async () => {
    const invoke = vi.fn().mockImplementation((request) =>
      Promise.resolve({
        version: 1,
        id: request.id,
        ok: true,
        result: { status: "saved" },
      }),
    );
    installDesktopHost(invoke);
    const platform: PlatformGateway = createPlatformGateway();

    await expect(platform.files.save("book.md", new Blob(["hello"]))).resolves.toEqual({
      status: "saved",
    });
    expect(invoke).toHaveBeenCalledWith(
      expect.objectContaining({
        version: 1,
        operation: "file.save",
        payload: { name: "book.md", content: "aGVsbG8=", encoding: "base64" },
      }),
    );
  });

  it("hands the page the open code of the desktop bridge, and none without it (T-460)", async () => {
    const platform = createPlatformGateway();
    await expect(platform.session.openCode()).resolves.toBeNull();

    const invoke = vi.fn().mockImplementation((request) =>
      Promise.resolve({
        version: 1,
        id: request.id,
        ok: true,
        result: { code: "b1Zk0xQ2u9d7" },
      }),
    );
    installDesktopHost(invoke);

    await expect(platform.session.openCode()).resolves.toBe("b1Zk0xQ2u9d7");
    expect(invoke).toHaveBeenCalledWith(
      expect.objectContaining({ version: 1, operation: "session.reopen", payload: {} }),
    );
  });

  it("signs in again in place only inside the desktop window (T-460)", () => {
    const platform = createPlatformGateway();
    expect(platform.session.reopensInPlace()).toBe(false);

    installDesktopHost(vi.fn());

    expect(platform.session.reopensInPlace()).toBe(true);
  });
});
