import { afterEach, describe, expect, it, vi } from "vitest";
import { type MessageKey, translateUiMessage, type UiLocale } from "../i18n";
import { IS_APPLE_OS, shortcut } from "./shortcut";

const inLanguage = (locale: UiLocale) => (key: MessageKey) => translateUiMessage(locale, key);

// IS_APPLE_OS is read once at module load, so the branch that runs here is the one this machine
// would show. Both branches are asserted through the constant rather than by stubbing navigator,
// which would no longer be read after the module has been evaluated.
describe("shortcut notation", () => {
  it("writes Apple modifiers as symbols and everyone else spelled out", () => {
    expect(shortcut("K", inLanguage("de"))).toBe(IS_APPLE_OS ? "⌘K" : "Strg+K");
    expect(shortcut("K", inLanguage("en"))).toBe(IS_APPLE_OS ? "⌘K" : "Ctrl+K");
  });

  it("adds the shift modifier in the notation the platform uses", () => {
    expect(shortcut("Z", inLanguage("de"), { shift: true })).toBe(
      IS_APPLE_OS ? "⇧⌘Z" : "Strg+Umschalt+Z",
    );
    expect(shortcut("Z", inLanguage("en"), { shift: true })).toBe(
      IS_APPLE_OS ? "⇧⌘Z" : "Ctrl+Shift+Z",
    );
  });
});

describe("the search and replace shortcut", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });
  const on = async (platform: string) => {
    vi.resetModules();
    vi.stubGlobal("navigator", { platform, userAgent: "" });
    const { isReplaceShortcut, replaceShortcut } = await import("./shortcut");
    const takes = (keys: KeyboardEventInit) =>
      isReplaceShortcut(new KeyboardEvent("keydown", { key: "h", ...keys }));
    return { takes, label: replaceShortcut(inLanguage("de")) };
  };

  it("is ⇧⌘H on macOS, where Ctrl+H deletes and ⌘H hides", async () => {
    const { takes, label } = await on("MacIntel");
    expect(label).toBe("⇧⌘H");
    expect(takes({ key: "H", metaKey: true, shiftKey: true })).toBe(true);
    expect(takes({ ctrlKey: true })).toBe(false);
    expect(takes({ metaKey: true })).toBe(false);
  });

  it("is Ctrl+H elsewhere", async () => {
    const { takes, label } = await on("Win32");
    expect(label).toBe("Strg+H");
    expect(takes({ ctrlKey: true })).toBe(true);
    expect(takes({ ctrlKey: true, shiftKey: true })).toBe(false);
    expect(takes({})).toBe(false);
  });
});
