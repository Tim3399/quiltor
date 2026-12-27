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
  const {
    anchorNode = null,
    anchorOffset = 0,
    focusNode = null,
    focusOffset = 0,
  } = selection ?? {};
  const inControl = focused?.matches("input, textarea") === true;
  const field = document.createElement("textarea");
  field.value = text;
  field.readOnly = true;
  field.style.position = "fixed";
  field.style.opacity = "0";
  // The body takes the focus under every overlay of the app: none of them makes it inert.
  document.body.append(field);
  try {
    field.focus({ preventScroll: true });
    field.select();
    if (!document.execCommand?.("copy")) {
      throw new Error("Clipboard access is unavailable in this host.");
    }
  } finally {
    field.remove();
    focused?.focus({ preventScroll: true });
    if (!inControl && anchorNode && focusNode) {
      // Base and extent, so that a selection made backwards stays backwards.
      selection?.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset);
      // A selection set inside editable text takes the focus there in Chromium and Safari.
      if (document.activeElement !== focused) focused?.focus({ preventScroll: true });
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
  async open(url) {
    // With "noopener" window.open answers null either way, so there is no failure to report.
    globalThis.window.open(url, "_blank", "noopener,noreferrer");
    return true;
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
