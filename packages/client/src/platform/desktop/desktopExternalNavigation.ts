import type { ExternalNavigationGateway } from "../PlatformGateway";
import { desktopBridge } from "./desktopFileGateway";
import {
  browserOpenRequest,
  nextNativeRequestId,
  parseBrowserOpenResponse,
} from "./nativeBridgeV1";

function isAbsoluteUrl(url: string): boolean {
  try {
    new URL(url);
    return true;
  } catch {
    return false;
  }
}

/**
 * pywebview's Cocoa backend drops windows opened by script, so in the desktop an
 * external address goes to the system browser through the bridge (T-278). Without a
 * bridge, or for an address of this server (relative), `fallback` keeps the old way.
 * The host rejects anything but http(s); that verdict is not second-guessed here.
 */
export function desktopExternalNavigation(
  fallback: ExternalNavigationGateway,
  createRequestId: () => string = nextNativeRequestId,
): ExternalNavigationGateway {
  return {
    open(url) {
      const nativeBridge = desktopBridge();
      if (!nativeBridge || !isAbsoluteUrl(url)) {
        fallback.open(url);
        return;
      }
      const requestId = createRequestId();
      void Promise.resolve()
        .then(() => nativeBridge.invoke(browserOpenRequest(requestId, url)))
        .then((raw) => {
          // An unreadable answer means the bridge is broken, not that the host said no.
          const response = parseBrowserOpenResponse(raw, requestId);
          if (!response) {
            fallback.open(url);
          } else if (!response.ok) {
            // The launcher failed: the author must not be left with a dead click.
            if (response.error.code === "native_bridge.internal_error") fallback.open(url);
            // Any other refusal is the host's verdict; say so for developers, never the address.
            else console.warn(`browser.open refused by the host: ${response.error.code}`);
          }
        })
        .catch(() => fallback.open(url));
    },
  };
}
