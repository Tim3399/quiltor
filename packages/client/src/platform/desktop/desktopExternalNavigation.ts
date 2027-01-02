import { isDesktopWindow } from "../desktopWindow";
import type { ExternalNavigationGateway } from "../PlatformGateway";
import { desktopPort } from "./desktopPort";
import {
  browserOpenRequest,
  nextNativeRequestId,
  parseBrowserOpenResponse,
} from "./nativeBridgeV1";

/**
 * The address in the form the host takes, or null for one of this server (relative). `href`
 * leaves a backslash in query and fragment as it is, so that one is encoded here.
 */
function absoluteUrl(url: string): string | null {
  try {
    return new URL(url).href.replaceAll("\\", "%5C");
  } catch {
    return null;
  }
}

/**
 * pywebview's Cocoa backend drops windows opened by script, so in the desktop an
 * external address goes to the system browser through the bridge (T-278). Without a
 * bridge, or for an address of this server (relative), `fallback` keeps the old way; in a desktop
 * window that has lost its bridge an external address does not count as opened.
 *
 * Only the host's `opened` counts as opened; it also says so when the launcher has given no
 * verdict after 5 seconds. Any refusal, a failed launcher included, is the host's verdict and
 * answers false: `window.open` would reach the same launcher on Windows and nothing at all on
 * macOS. The same goes for a host that took the request and then fell silent. A bridge that never
 * takes it, or gives no readable answer, is broken: `fallback` still tries, which helps on Windows
 * only, so the answer is false as well.
 */
export function desktopExternalNavigation(
  fallback: ExternalNavigationGateway,
  createRequestId: () => string = nextNativeRequestId,
): ExternalNavigationGateway {
  return {
    async open(url) {
      const nativeBridge = desktopPort();
      const address = absoluteUrl(url);
      if (!nativeBridge || address === null) {
        const opened = await fallback.open(url);
        return opened && (address === null || !isDesktopWindow());
      }
      const requestId = createRequestId();
      try {
        const raw = await nativeBridge.invoke(browserOpenRequest(requestId, address));
        const response = parseBrowserOpenResponse(raw, requestId);
        if (response?.ok) return true;
        if (response) {
          // For developers: the code, never the address.
          console.warn(`browser.open refused by the host: ${response.error.code}`);
          return false;
        }
      } catch {
        // Falls through to the broken bridge.
      }
      await fallback.open(url);
      return false;
    },
  };
}
