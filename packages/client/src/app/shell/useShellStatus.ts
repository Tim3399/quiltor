import { useEffect, useState } from "react";
import { readUiLocale } from "../../i18n";
import { loginUrl } from "../../modules/identity";
import { type IdentityLogoutResult, NetworkFailure, quiltorClient } from "../../platform";

// `sub` keys the drafts a refused save keeps on this device (T-58 P7b).
type ShellAccount = { sub?: string; email?: string; name?: string };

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
  const [version, setVersion] = useState("");

  useEffect(() => {
    quiltorClient.application.identity
      .current()
      .then((result) => {
        // The account keys drafts (T-58 P7b) and stays tied to a signed-in user of
        // a shared server, not to whether signing out is offered (F-102-3).
        setAccount(result.ok && result.multiUser ? result : null);
      })
      .catch(() => setAccount(null));
    quiltorClient.application.metadata
      .version()
      .then((result) => setVersion(result.version))
      .catch(() => {});
  }, []);

  return { account, version, logout: endSession, leave };
}
