import {
  type NativeBridgeV1,
  nextNativeRequestId,
  parseSessionReopenResponse,
  sessionReopenRequest,
} from "./nativeBridgeV1";

function bridge(): NativeBridgeV1 | null {
  const candidate = globalThis.window.pywebview?.api;
  return candidate && typeof candidate.invoke === "function" ? (candidate as NativeBridgeV1) : null;
}

/**
 * Signs the desktop window in again without leaving the page (T-460).
 *
 * The system browser is no way back in: the server only lets the window's own owner
 * cookie in, and refuses /login to every other client. The bridge hands the window a fresh
 * one-time open code, and a request on the window's own origin spends it, so the server
 * sets the owner cookie again. The page stays where it is: what was typed since the
 * session ended is still there to be saved. Null where there is no desktop window.
 */
export function desktopSessionGateway(
  createRequestId: () => string = nextNativeRequestId,
  request: typeof fetch = (input, init) => globalThis.fetch(input, init),
): { reopen(): Promise<boolean> } | null {
  const nativeBridge = bridge();
  if (!nativeBridge) return null;
  return {
    async reopen() {
      try {
        const requestId = createRequestId();
        const code = parseSessionReopenResponse(
          await nativeBridge.invoke(sessionReopenRequest(requestId)),
          requestId,
        );
        if (!code) return false;
        const response = await request(`/?code=${encodeURIComponent(code)}`, {
          credentials: "same-origin",
          cache: "no-store",
        });
        return response.ok;
      } catch {
        return false;
      }
    },
  };
}
