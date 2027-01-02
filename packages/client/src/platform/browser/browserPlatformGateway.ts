import type {
  ClipboardGateway,
  ExternalNavigationGateway,
  FileGateway,
  PreferenceStore,
  SaveFileResult,
  SecretStore,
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

const SECRET_PREFIX = "quiltor-secret:";
const memorySecrets = new Map<string, string>();

/** One of the browser's stores, or null where the browser refuses it. */
function domStorage(kind: "sessionStorage" | "localStorage"): Storage | null {
  try {
    return globalThis[kind];
  } catch {
    return null;
  }
}

function secretNames(store: Storage | null): string[] {
  return Array.from({ length: store?.length ?? 0 }, (_, index) => store?.key(index) ?? "").filter(
    (key) => key.startsWith(SECRET_PREFIX),
  );
}

let secretHolder: string | null = null;
const secretListeners = new Set<() => void>();
const secretsChanged = () => {
  for (const listener of secretListeners) listener();
};
// The holder's part is encoded, so it cannot end in another one's name.
const secretKey = (name: string) =>
  `${SECRET_PREFIX}${encodeURIComponent(secretHolder ?? "")}:${name}`;

/** Names from before secrets had a holder: nobody reads them, and nobody could forget them. */
function removeSecretsWithoutHolder() {
  for (const kind of ["sessionStorage", "localStorage"] as const) {
    const store = domStorage(kind);
    for (const key of secretNames(store)) {
      if (!key.slice(SECRET_PREFIX.length).includes(":")) store?.removeItem(key);
    }
  }
}

export const browserSecrets: SecretStore = {
  setHolder(holder) {
    if (holder === secretHolder) return;
    secretHolder = holder;
    removeSecretsWithoutHolder();
    secretsChanged();
  },
  subscribe(listener) {
    if (!secretListeners.size) globalThis.addEventListener("storage", secretsChanged);
    secretListeners.add(listener);
    return () => {
      secretListeners.delete(listener);
      if (!secretListeners.size) globalThis.removeEventListener("storage", secretsChanged);
    };
  },
  get(name) {
    const key = secretKey(name);
    return (
      domStorage("sessionStorage")?.getItem(key) ??
      domStorage("localStorage")?.getItem(key) ??
      memorySecrets.get(key) ??
      null
    );
  },
  set(name, value, { remember }) {
    this.remove(name);
    const key = secretKey(name);
    try {
      const store = domStorage(remember ? "localStorage" : "sessionStorage");
      if (store && secretHolder !== null) {
        store.setItem(key, value);
        return;
      }
    } catch {
      // A full or refused store: the secret then lasts as long as the page.
    }
    memorySecrets.set(key, value);
  },
  remembered(name) {
    return (domStorage("localStorage")?.getItem(secretKey(name)) ?? null) !== null;
  },
  remove(name) {
    const key = secretKey(name);
    memorySecrets.delete(key);
    domStorage("sessionStorage")?.removeItem(key);
    domStorage("localStorage")?.removeItem(key);
  },
  endSession() {
    memorySecrets.clear();
    const session = domStorage("sessionStorage");
    for (const key of secretNames(session)) session?.removeItem(key);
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
