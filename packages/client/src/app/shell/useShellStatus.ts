import { useCallback, useEffect, useRef, useState } from "react";
import { readUiLocale } from "../../i18n";
import { loginUrl } from "../../modules/identity";
import { type IdentityLogoutResult, NetworkFailure, quiltorClient } from "../../platform";

// `sub` keys the drafts a refused save keeps on this device (T-58 P7b).
type ShellAccount = { sub?: string; email?: string; name?: string };

/**
 * Whose work this page holds: an account's, or the one person's of a local server. Null as
 * long as the server has not said; nothing is kept or offered on a guess (T-427).
 */
type ShellHolder = { kind: "user"; sub: string } | { kind: "local" };

function holderOf(result: { ok: boolean; multiUser?: boolean; sub?: string }): ShellHolder | null {
  if (!result.ok) return null;
  if (result.multiUser === false) return { kind: "local" };
  return result.multiUser && result.sub ? { kind: "user", sub: result.sub } : null;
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

export function useShellStatus() {
  const [account, setAccount] = useState<ShellAccount | null>(null);
  const [holder, setHolder] = useState<ShellHolder | null>(null);
  const [version, setVersion] = useState("");
  const asking = useRef(false);

  const ask = useCallback(() => {
    if (asking.current) return;
    asking.current = true;
    quiltorClient.application.identity
      .current()
      .then((result) => {
        // The account keys drafts (T-58 P7b) and stays tied to a signed-in user of
        // a shared server, not to whether signing out is offered (F-102-3).
        setAccount(result.ok && result.multiUser ? result : null);
        setHolder(holderOf(result));
      })
      .catch(() => setAccount(null))
      .finally(() => {
        asking.current = false;
      });
  }, []);
  // One failed question must not cost the page its drafts for as long as it is open (F-427-3).
  const askAgain = useCallback(() => {
    if (!holder) ask();
  }, [holder, ask]);
  useEffect(() => {
    if (holder) return;
    window.addEventListener("online", ask);
    return () => window.removeEventListener("online", ask);
  }, [holder, ask]);

  useEffect(() => {
    ask();
    quiltorClient.application.metadata
      .version()
      .then((result) => setVersion(result.version))
      .catch(() => {});
  }, [ask]);

  return { account, holder, askAgain, version, logout: endSession, leave };
}
