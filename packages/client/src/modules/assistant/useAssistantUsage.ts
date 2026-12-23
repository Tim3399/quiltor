import { useCallback, useEffect, useRef, useState } from "react";
import { ApplicationGatewayError, quiltorClient } from "../../platform";
import { useStatusTick } from "../../shared/hooks/useStatusTick";
import type { AssistantUsage } from "./model";

// A blocked account and unusable limits stay so until the operator acts, and the server logs a
// line for every such answer (F-584s6-2).
const REFUSED = new Set(["assistant.account_blocked", "assistant.usage_unavailable"]);

/**
 * The share of the server engine's limits this account has used (T-584). The server answers
 * `metered: false` for the single local owner and wherever no limits apply, so nothing shows
 * there (F-584-1). Read on opening the drawer and when a request ends, which may have used the
 * rest or been refused; re-read with the status tick while the drawer is open and the server
 * meters. A 401 or 404 (signed out, an older server) ends reading for good. A blocked account or
 * unusable limits end only the tick, until a read on one of the other occasions gets by. A
 * failed read shows nothing rather than an old or made-up share.
 */
export function useAssistantUsage(open: boolean, sending: boolean) {
  const [usage, setUsage] = useState<AssistantUsage | null>(null);
  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const stoppedRef = useRef(false);
  const [stopped, setStopped] = useState(false);
  const [refused, setRefused] = useState(false);

  const read = useCallback(() => {
    if (inFlightRef.current || stoppedRef.current) return;
    inFlightRef.current = true;
    quiltorClient.application.assistant
      .usage()
      .then((next) => {
        // Null: the server cannot say just now (D-722).
        if (!mountedRef.current || !next) return;
        setUsage(next);
        setRefused(false);
      })
      .catch((error) => {
        const category = error instanceof ApplicationGatewayError ? error.category : undefined;
        stoppedRef.current = category === "unauthorized" || category === "not_found";
        if (!mountedRef.current) return;
        setStopped(stoppedRef.current);
        setRefused(error instanceof ApplicationGatewayError && REFUSED.has(error.code));
        setUsage(null);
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

  useStatusTick(read, open && !stopped && !refused && usage?.metered !== false);

  return usage;
}
