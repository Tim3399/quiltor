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

type Loaded = { instance: InstanceCapabilities; user: UserCapabilities; unreached: boolean };

/** No server answered: only then does asking again refresh nothing and keep no session alive. */
function isUnreached(error: unknown): boolean {
  if (error instanceof TypeError) return true;
  return error instanceof ApplicationGatewayError && [502, 503, 504].includes(error.status ?? 0);
}

async function load(): Promise<Loaded> {
  let unreached = false;
  try {
    const answer = await quiltorClient.application.capabilities.current();
    if (answer) {
      return { instance: fromServer(answer.instance), user: answer.user, unreached };
    }
  } catch (error) {
    // 404 from an older server, or no network: fall back below.
    unreached = isUnreached(error);
  }
  return { instance: await fromWhoami(), user: {}, unreached };
}

// The capabilities are asked again while the server could not be reached and only the whoami
// fallback stands in for them: it says nothing about the browser engine, and a stored choice of
// it must not be dropped because one request failed (D-T-275-F5).
export const CAPABILITIES_RETRY_MS = 5000;

/**
 * `instance` is read once at start and is null until it is known. `user` is read
 * again so a premium role granted or withdrawn shows without a reload (T-102 D,
 * F-102-2), and only on an action of the author: when the assistant drawer is
 * opened, and when the window gains focus or becomes visible. No timer asks:
 * every request may refresh the token, so it would keep the OIDC session alive
 * past its idle limit (D-T-102-F1, F-102-8, D-722). Only a multi-user server has
 * a session and roles to re-read. A 401 or 404 ends re-reading for good; any
 * other failure keeps what was known.
 */
export function useCapabilities(drawerOpen = false): {
  instance: InstanceCapabilities | null;
  user: UserCapabilities;
} {
  const [instance, setInstance] = useState<InstanceCapabilities | null>(null);
  const [user, setUser] = useState<UserCapabilities>({});
  const [stopped, setStopped] = useState(false);
  const mounted = useRef(true);
  const inFlight = useRef(false);

  useEffect(() => {
    mounted.current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const attempt = () => {
      void load().then((next) => {
        if (!mounted.current) return;
        setInstance(next.instance);
        setUser(next.user);
        if (next.unreached) timer = setTimeout(attempt, CAPABILITIES_RETRY_MS);
      });
    };
    attempt();
    return () => {
      mounted.current = false;
      clearTimeout(timer);
    };
  }, []);

  const refreshUser = useCallback(() => {
    // focus and visibilitychange arrive together; one request answers both.
    if (inFlight.current) return;
    inFlight.current = true;
    quiltorClient.application.capabilities
      .current()
      .then((answer) => {
        if (answer && mounted.current) setUser(answer.user);
      })
      .catch((error: unknown) => {
        const category = error instanceof ApplicationGatewayError ? error.category : undefined;
        if ((category === "unauthorized" || category === "not_found") && mounted.current) {
          setStopped(true);
        }
      })
      .finally(() => {
        inFlight.current = false;
      });
  }, []);

  const rereading = instance?.multiUser === true && !stopped;
  // Opening the drawer is a click; the answer is not asked for again while it stays open.
  const wasOpenRef = useRef(drawerOpen);
  useEffect(() => {
    const opened = drawerOpen && !wasOpenRef.current;
    wasOpenRef.current = drawerOpen;
    if (opened && rereading) refreshUser();
  }, [drawerOpen, rereading, refreshUser]);

  useEffect(() => {
    if (!rereading) return;
    const onVisibility = () => {
      if (document.visibilityState === "visible") refreshUser();
    };
    window.addEventListener("focus", refreshUser);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", refreshUser);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [rereading, refreshUser]);

  return { instance, user };
}
