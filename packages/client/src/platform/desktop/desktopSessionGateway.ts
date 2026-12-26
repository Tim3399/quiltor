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
 * The desktop window's way back in after its session ended (T-460).
 *
 * The system browser is no way back: the server only lets the window's own owner cookie in
 * and refuses /login to every other client. The bridge hands the window a fresh one-time open
 * code; the application gateway spends it on the window's own origin, which sets the cookie
 * again. The page stays where it is, so what was typed since is still there to be saved.
 * Null where there is no desktop window.
 */
export function desktopSessionGateway(
  createRequestId: () => string = nextNativeRequestId,
): { openCode(): Promise<string | null> } | null {
  const nativeBridge = bridge();
  if (!nativeBridge) return null;
  return {
    async openCode() {
      try {
        const requestId = createRequestId();
        return parseSessionReopenResponse(
          await nativeBridge.invoke(sessionReopenRequest(requestId)),
          requestId,
        );
      } catch {
        return null;
      }
    },
  };
}
