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
          if (!parseBrowserOpenResponse(raw, requestId)) fallback.open(url);
        })
        .catch(() => fallback.open(url));
    },
  };
}
