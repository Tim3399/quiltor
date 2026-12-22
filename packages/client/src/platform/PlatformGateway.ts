export type SaveFileResult =
  | { status: "saved"; path?: string }
  | { status: "cancelled" }
  | { status: "failed"; error?: string; code?: string };

export interface PreferenceStore {
  get(key: string): string | null;
  set(key: string, value: string): void;
  remove(key: string): void;
  /** Writes to the store that outlives the page, and only there; false when it did not stay. */
  setDurable(key: string, value: string): boolean;
  /** Every key of the store that outlives the page. */
  keys(): string[];
}

export interface ClipboardGateway {
  writeText(text: string): Promise<void>;
}

export interface ExternalNavigationGateway {
  open(url: string): void;
}

export interface SessionGateway {
  /**
   * Signs the window in again where the host can, without leaving the page. False where the
   * host has no way (a browser tab signs in on the provider's page instead) or it failed.
   */
  reopen(): Promise<boolean>;
}

export interface FileGateway {
  save(name: string, content: Blob): Promise<SaveFileResult>;
}

/**
 * Capabilities supplied by the current host. Product modules depend on this
 * contract instead of browser, WebView, Windows, macOS, iOS or Android APIs.
 * A mobile or store host can replace one capability without imitating a browser.
 */
export interface PlatformGateway {
  readonly preferences: PreferenceStore;
  readonly clipboard: ClipboardGateway;
  readonly externalNavigation: ExternalNavigationGateway;
  readonly files: FileGateway;
  readonly session: SessionGateway;
}
