import type {
  ClipboardGateway,
  ExternalNavigationGateway,
  FileGateway,
  PreferenceStore,
  SaveFileResult,
} from "../PlatformGateway";

const memoryPreferences = new Map<string, string>();
export const browserPreferences: PreferenceStore = {
  get(key) {
    try {
      return globalThis.localStorage.getItem(key);
    } catch {
      return memoryPreferences.get(key) ?? null;
    }
  },
  set(key, value) {
    memoryPreferences.set(key, value);
    try {
      globalThis.localStorage.setItem(key, value);
    } catch {
      // Sandboxed WebViews can disable DOM storage; the session fallback remains usable.
    }
  },
  remove(key) {
    memoryPreferences.delete(key);
    try {
      globalThis.localStorage.removeItem(key);
    } catch {
      // See set(): a blocked persistence layer must not prevent the app from opening.
    }
  },
  setDurable(key, value) {
    try {
      globalThis.localStorage.setItem(key, value);
      return globalThis.localStorage.getItem(key) === value;
    } catch {
      return false;
    }
  },
  keys() {
    try {
      const { localStorage } = globalThis;
      return Array.from({ length: localStorage.length }, (_, index) =>
        localStorage.key(index),
      ).filter((key) => key !== null);
    } catch {
      return [];
    }
  },
};

// At a plain http address other than localhost the browser offers no navigator.clipboard
// (T-685). The older copy command still works there, from a selection made for it.
function copyThroughSelection(text: string) {
  const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  // Selecting the field below drops the page's selection; a text control keeps its own.
  const selection = document.getSelection();
  const ranges: Range[] = [];
  if (selection && !focused?.matches("input, textarea")) {
    for (let index = 0; index < selection.rangeCount; index += 1) {
      ranges.push(selection.getRangeAt(index).cloneRange());
    }
  }
  const field = document.createElement("textarea");
  field.value = text;
  field.readOnly = true;
  field.style.position = "fixed";
  field.style.opacity = "0";
  // Inside an open modal dialog: everything outside it is inert and takes no focus.
  (focused?.closest("dialog") ?? document.body).append(field);
  try {
    field.focus({ preventScroll: true });
    field.select();
    if (!document.execCommand?.("copy")) {
      throw new Error("Clipboard access is unavailable in this host.");
    }
  } finally {
    field.remove();
    focused?.focus({ preventScroll: true });
    if (ranges.length) {
      selection?.removeAllRanges();
      for (const range of ranges) selection?.addRange(range);
    }
  }
}

export const browserClipboard: ClipboardGateway = {
  async writeText(text) {
    if (!globalThis.navigator.clipboard?.writeText) {
      copyThroughSelection(text);
      return;
    }
    await globalThis.navigator.clipboard.writeText(text);
  },
};

export const browserExternalNavigation: ExternalNavigationGateway = {
  open(url) {
    globalThis.window.open(url, "_blank", "noopener,noreferrer");
  },
};

export const browserFiles: FileGateway = {
  async save(name, content): Promise<SaveFileResult> {
    const url = URL.createObjectURL(content);
    try {
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = name;
      anchor.click();
      return { status: "saved" };
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 0);
    }
  },
};
