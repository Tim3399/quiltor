import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { readUiLocale } from "../../i18n";
import { loginUrl } from "../../modules/identity";
import { type IdentityLogoutResult, NetworkFailure, quiltorClient } from "../../platform";
import type { useCapabilities } from "./useCapabilities";

// `sub` keys the drafts a refused save keeps on this device (T-58 P7b).
type ShellAccount = { sub?: string; email?: string; name?: string };

/**
 * Whose work this page holds: an account's, or the one person's of a local server. Null as
 * long as the server has not said; nothing is kept or offered on a guess (T-427).
 */
type ShellHolder = { kind: "user"; sub: string } | { kind: "local" };

/** Who is asking comes from whoami, whether accounts exist here from the capabilities (T-188). */
function holderOf(who: ShellAccount | null, multiUser: boolean | null): ShellHolder | null {
  if (!who || multiUser === null) return null;
  if (!multiUser) return { kind: "local" };
  return who.sub ? { kind: "user", sub: who.sub } : null;
}

export function logoutDestination(result: IdentityLogoutResult): string {
  return result.logoutUrl || loginUrl(readUiLocale());
}

/**
 * Ends the session at the server. A lost connection is tried once more: the first request may
 * have ended the session with only its answer lost, and ending an ended session is the same
 * success. Rejects while the session may still be alive.
 */
async function endSession(): Promise<IdentityLogoutResult> {
  const { identity } = quiltorClient.application;
  try {
    return await identity.logout();
  } catch (reason) {
    if (!(reason instanceof NetworkFailure)) throw reason;
    return identity.logout();
  }
}

function leave(result: IdentityLogoutResult): void {
  location.href = logoutDestination(result);
}

export function useShellStatus({
  instance,
  known,
  refresh,
}: Pick<ReturnType<typeof useCapabilities>, "instance" | "known" | "refresh">) {
  const [who, setWho] = useState<ShellAccount | null>(null);
  const multiUser = known && instance ? instance.multiUser : null;
  // The account keys drafts (T-58 P7b) and stays tied to a signed-in user of
  // a shared server, not to whether signing out is offered (F-102-3).
  const account = multiUser ? who : null;
  const holder = useMemo(() => holderOf(who, multiUser), [who, multiUser]);
  const [version, setVersion] = useState("");
  const asking = useRef(false);

  const ask = useCallback(() => {
    if (asking.current) return;
    asking.current = true;
    quiltorClient.application.identity
      .current()
      .then((result) => setWho(result.ok ? result : null))
      .catch(() => {})
      .finally(() => {
        asking.current = false;
      });
  }, []);
  // One failed question must not cost the page its drafts for as long as it is open (F-427-3).
  const askAgain = useCallback(() => {
    if (holder) return;
    ask();
    if (!known) refresh();
  }, [holder, ask, known, refresh]);
  useEffect(() => {
    if (holder) return;
    window.addEventListener("online", askAgain);
    return () => window.removeEventListener("online", askAgain);
  }, [holder, askAgain]);

  useEffect(() => {
    ask();
    quiltorClient.application.metadata
      .version()
      .then((result) => setVersion(result.version))
      .catch(() => {});
  }, [ask]);

  return { account, holder, askAgain, version, logout: endSession, leave };
}
