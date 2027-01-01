import { useCallback, useEffect, useState } from "react";
import { quiltorClient } from "../../platform";
import type { ServerAiConsent } from "./model";

/**
 * The version of the notice the panel shows (locales `assistantConsent*`). Agreeing sends it, so
 * a tab with an older text cannot agree to a newer one. It moves with the server's
 * NOTICE_VERSION; a Python test compares the two.
 */
export const SERVER_AI_NOTICE_VERSION = 1;

export type ServerAiConsentControl = {
  /** The server's answer; null while unknown or where nothing is asked. */
  consent: ServerAiConsent | null;
  /** The server engine waits for her agreement. */
  missing: boolean;
  busy: boolean;
  error: string;
  agree(): Promise<boolean>;
  withdraw(): Promise<boolean>;
};

/**
 * Whether this hosted account has agreed that its texts go to the server's outside AI provider
 * (T-713). Read when the drawer opens and when a request ends, which another tab's withdrawal
 * may have got refused. A read that fails asks nothing here; the server is the gate.
 */
export function useServerAiConsent(enabled: boolean, sending: boolean): ServerAiConsentControl {
  const [consent, setConsent] = useState<ServerAiConsent | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!enabled || sending) return;
    let current = true;
    quiltorClient.application.assistant.consent().then(
      (next) => current && setConsent(next),
      () => {},
    );
    return () => {
      current = false;
    };
  }, [enabled, sending]);

  const change = useCallback(async (request: () => Promise<ServerAiConsent>) => {
    setBusy(true);
    setError("");
    try {
      setConsent(await request());
      return true;
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
      return false;
    } finally {
      setBusy(false);
    }
  }, []);
  const agree = useCallback(
    () =>
      change(() => quiltorClient.application.assistant.agreeToServerAi(SERVER_AI_NOTICE_VERSION)),
    [change],
  );
  const withdraw = useCallback(
    () => change(() => quiltorClient.application.assistant.withdrawServerAiConsent()),
    [change],
  );

  const shown = enabled ? consent : null;
  return {
    consent: shown,
    missing: shown?.required === true && !shown.agreed,
    busy,
    error,
    agree,
    withdraw,
  };
}
