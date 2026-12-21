import { useCallback, useEffect, useRef, useState } from "react";
import { quiltorClient } from "../../platform";
import { useStatusTick } from "../../shared/hooks/useStatusTick";
import type { AssistantUsage } from "./model";

/**
 * The share of the server engine's limits this account has used (T-584). The server answers
 * `metered: false` for the single local owner and wherever no limits apply, so nothing shows
 * there (F-584-1). Re-read with the status tick while the drawer is open, and when a request
 * ends, which may have used the rest or been refused. A failed read (an older server, a blocked
 * account) shows nothing rather than an old or made-up share.
 */
export function useAssistantUsage(open: boolean, sending: boolean) {
  const [usage, setUsage] = useState<AssistantUsage | null>(null);
  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);

  const read = useCallback(() => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    quiltorClient.application.assistant
      .usage()
      .then((next) => {
        if (mountedRef.current) setUsage(next);
      })
      .catch(() => {
        if (mountedRef.current) setUsage(null);
      })
      .finally(() => {
        inFlightRef.current = false;
      });
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // On opening, and once more when a request has ended.
  useEffect(() => {
    if (open && !sending) read();
  }, [open, sending, read]);

  useStatusTick(read, open);

  return usage;
}
