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

// The sources the client read before T-102, for a server without the endpoint.
async function fromWhoami(): Promise<InstanceCapabilities> {
  try {
    const whoami = await quiltorClient.application.identity.current();
    const multiUser = whoami.ok && whoami.multiUser === true;
    return { multiUser, signOut: multiUser, deviceSync: whoami.syncAvailable ?? true };
  } catch {
    return { multiUser: false, signOut: false, deviceSync: true };
  }
}

type Loaded = {
  instance: InstanceCapabilities;
  user: UserCapabilities;
  /** False while the whoami fallback stands in for the server's answer. */
  known: boolean;
};

const NO_USER: UserCapabilities = {};

/** No server answered: only then does asking again refresh nothing and keep no session alive. */
function isUnreached(error: unknown): boolean {
  if (error instanceof TypeError) return true;
  return error instanceof ApplicationGatewayError && [502, 503, 504].includes(error.status ?? 0);
}

/** Signed out, or an older server without the endpoint: asking again cannot help. */
function endsReading(error: unknown): boolean {
  const category = error instanceof ApplicationGatewayError ? error.category : undefined;
  return category === "unauthorized" || category === "not_found";
}

async function load(): Promise<{ loaded: Loaded; error?: unknown }> {
  let error: unknown;
  try {
    const answer = await quiltorClient.application.capabilities.current();
    if (answer) {
      return { loaded: { instance: fromServer(answer.instance), user: answer.user, known: true } };
    }
  } catch (failure) {
    // 404 from an older server, or no network: fall back below.
    error = failure;
  }
  return { loaded: { instance: await fromWhoami(), user: NO_USER, known: false }, error };
}

// The capabilities are asked again while only the whoami fallback stands in for them: it says
// nothing about the browser engine, and a stored choice of it must not stay blocked because one
// request failed (D-T-275-F5). On this timer only while no server was reached; after an answered
// failure the author's next action asks (F-584s8-1).
export const CAPABILITIES_RETRY_MS = 5000;

/**
 * `instance` is null until the start request is through, and stays as the server first
 * answered it; while the whoami fallback stands in, a re-read replaces it. `user` is read
 * again so a premium role granted or withdrawn shows without a reload (T-102 D,
 * F-102-2), and only on an action of the author: when the assistant drawer is
 * opened, and when the window gains focus or becomes visible. No timer asks:
 * every request may refresh the token, so it would keep the OIDC session alive
 * past its idle limit (D-T-102-F1, F-102-8, D-722). Once the instance is known, only a
 * multi-user server has a session and roles to re-read. A 401 or 404 ends re-reading for good; any
 * other failure keeps what was known.
 */
export function useCapabilities(drawerOpen = false): {
  instance: InstanceCapabilities | null;
  user: UserCapabilities;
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
        setLoaded((now) => (now?.known ? now : next.loaded));
        if (endsReading(next.error)) setStopped(true);
        if (isUnreached(next.error) && !retryOver.current) {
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
        endRetry();
        setLoaded((now) => ({
          instance: now?.known ? now.instance : fromServer(answer.instance),
          user: answer.user,
          known: true,
        }));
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

  return { instance: loaded?.instance ?? null, user: loaded?.user ?? NO_USER };
}
