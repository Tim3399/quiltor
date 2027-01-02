let desktop = false;

/** The server has said whether the page runs in the desktop app's window (T-277). */
export function rememberDesktopWindow(value: boolean): void {
  desktop = value;
}

/**
 * True in the desktop app's window even where its bridge is missing. That window refuses downloads
 * and may drop new tabs, so without the bridge neither counts as done.
 */
export function isDesktopWindow(): boolean {
  return desktop;
}
