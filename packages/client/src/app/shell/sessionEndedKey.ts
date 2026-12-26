import type { MessageKey } from "../../i18n";

/**
 * The sentence for a sign-in that ended while the author was typing (T-460). The desktop window
 * signs in again on the spot, so its sentences say "again"; the web sends the author to a new tab.
 */
export function sessionEndedKey(draftKept: boolean, inPlace: boolean): MessageKey {
  if (inPlace) return draftKept ? "saveSessionEndedInPlace" : "saveSessionEndedNotKeptInPlace";
  return draftKept ? "saveSessionEnded" : "saveSessionEndedNotKept";
}
