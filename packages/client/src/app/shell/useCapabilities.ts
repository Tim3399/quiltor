import { useCallback, useEffect, useRef, useState } from "react";
import { ApplicationGatewayError, quiltorClient } from "../../platform";
import type { InstanceCapabilitiesV1 } from "../../platform/contracts/v1/capabilities";
import type { InstanceCapabilities, UserCapabilities } from "../../shared/capabilities";

function fromServer(instance: InstanceCapabilitiesV1): InstanceCapabilities {
  return {
    ...instance,
    multiUser: instance.multiUser ?? false,
    signOut: instance.signOut ?? false,
    deviceSync: instance.deviceSync ?? true,
  };
}

// What the page goes by while no server has said. `known` is false then: `multiUser` is no answer.
const UNKNOWN: InstanceCapabilities = { multiUser: false, signOut: false, deviceSync: false };

type Loaded = {
  instance: InstanceCapabilities;
  user: UserCapabilities;
  /** Whether the server has said if there are accounts here; whose work the page holds hangs on it. */
  known: boolean;
};

const NO_USER: UserCapabilities = {};
const NOTHING_SAID: Loaded = { instance: UNKNOWN, user: NO_USER, known: false };

function loadedFrom(answer: { instance: InstanceCapabilitiesV1; user: UserCapabilities }): Loaded {
  return {
    instance: fromServer(answer.instance),
    user: answer.user,
    known: answer.instance.multiUser !== undefined,
  };
}

/** What is known already stays: the instance as first answered, everything after a failure. */
function merged(now: Loaded | null, next: Loaded | null): Loaded {
  if (!next) return now ?? NOTHING_SAID;
  return now?.known ? { ...next, instance: now.instance, known: true } : next;
}

/** Signed out, or an older server without the endpoint: asking again cannot help. */
function endsReading(error: unknown): boolean {
  const category = error instanceof ApplicationGatewayError ? error.category : undefined;
  return category === "unauthorized" || category === "not_found";
}

async function load(): Promise<{ loaded: Loaded | null; error?: unknown }> {
  let error: unknown;
  try {
    const answer = await quiltorClient.application.capabilities.current();
    if (answer) return { loaded: loadedFrom(answer) };
  } catch (failure) {
    // A failed request, or no network: nothing is known yet.
    error = failure;
  }
  return { loaded: null, error };
}

// The capabilities are asked again while the server has not said: a stored choice of the browser
// engine must not stay blocked because one request failed (D-T-275-F5), and drafts are kept only
// once it is known whose they are. After an answered failure too (F-N21s1-2): an answer may refresh
// the token, but only until the server has said once whether there are accounts.
export const CAPABILITIES_RETRY_MS = 5000;

/**
 * `instance` is null until the start request is through, and stays as the server first
 * answered it; while `known` is false, a re-read replaces it. `user` is read
 * again so a premium role granted or withdrawn shows without a reload (T-102 D,
 * F-102-2), and only on an action of the author: when the assistant drawer is
 * opened, and when the window gains focus or becomes visible. Once the instance is
 * known, no timer asks: every request may refresh the token, so it would keep the OIDC
 * session alive past its idle limit (D-T-102-F1, F-102-8, D-722), and only a
 * multi-user server has a session and roles to re-read. A 401 or 404 ends re-reading for good; any
 * other failure keeps what was known. `refresh` is one such re-read.
 */
export function useCapabilities(drawerOpen = false): {
  instance: InstanceCapabilities | null;
  user: UserCapabilities;
  known: boolean;
  refresh: () => void;
} {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [stopped, setStopped] = useState(false);
  const mounted = useRef(true);
  const inFlight = useRef(false);
  const retry = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // An action learned the instance, or that asking cannot help: the start retry has no work left.
  const retryOver = useRef(false);

  useEffect(() => {
    mounted.current = true;
    const attempt = () => {
      void load().then((next) => {
        if (!mounted.current) return;
        // An action may have brought the real answer while this request was on its way.
        setLoaded((now) => (now?.known ? now : merged(now, next.loaded)));
        if (endsReading(next.error)) setStopped(true);
        else if (!next.loaded?.known && !retryOver.current) {
          retry.current = setTimeout(attempt, CAPABILITIES_RETRY_MS);
        }
      });
    };
    attempt();
    return () => {
      mounted.current = false;
      clearTimeout(retry.current);
    };
  }, []);

  const endRetry = useCallback(() => {
    retryOver.current = true;
    clearTimeout(retry.current);
  }, []);

  const refresh = useCallback(() => {
    // focus and visibilitychange arrive together; one request answers both.
    if (inFlight.current) return;
    inFlight.current = true;
    quiltorClient.application.capabilities
      .current()
      .then((answer) => {
        if (!answer || !mounted.current) return;
        const next = loadedFrom(answer);
        if (next.known) endRetry();
        setLoaded((now) => merged(now, next));
      })
      .catch((error: unknown) => {
        if (!endsReading(error) || !mounted.current) return;
        endRetry();
        setStopped(true);
      })
      .finally(() => {
        inFlight.current = false;
      });
  }, [endRetry]);

  const rereading = loaded !== null && (!loaded.known || loaded.instance.multiUser) && !stopped;
  // Opening the drawer is a click; the answer is not asked for again while it stays open.
  const wasOpenRef = useRef(drawerOpen);
  useEffect(() => {
    const opened = drawerOpen && !wasOpenRef.current;
    wasOpenRef.current = drawerOpen;
    if (opened && rereading) refresh();
  }, [drawerOpen, rereading, refresh]);

  useEffect(() => {
    if (!rereading) return;
    const onVisibility = () => {
      if (document.visibilityState === "visible") refresh();
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [rereading, refresh]);

  return {
    instance: loaded?.instance ?? null,
    user: loaded?.user ?? NO_USER,
    known: loaded?.known ?? false,
    refresh,
  };
}
