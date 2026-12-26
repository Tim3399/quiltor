import type { ReactNode } from "react";
import type { CloudSyncAction, CloudSyncStatus } from "./synchronization";

/** A restore or sync the author asked for. `target` names what is restored. */
export type OutcomeAttempt =
  | { kind: "restore"; target: string }
  | { kind: "sync"; action: CloudSyncAction };

/** What the dialogs tell the page about their restores and syncs, and show of it (T-447). */
export interface OutcomeTracking {
  /** The message about an attempt without a confirmation; nothing while there is none. */
  notice: ReactNode;
  /** What is said to screen readers only; its place must be there before the words are. */
  announcement: ReactNode;
  /** The attempt whose outcome is unclear right now. */
  unclear: OutcomeAttempt["kind"] | null;
  /** What the sync turned out to be, once the server could say so. */
  syncStatus: CloudSyncStatus | null;
  /** Counts the states loaded into the page: lists and status are read again after each. */
  loads: number;
  /** The POST itself failed. True where its outcome is unclear, and `notice` says so. */
  failed: (attempt: OutcomeAttempt, reason: unknown) => boolean;
  /** A sync was confirmed: it ends only the doubt about a sync, never a finding or a restore. */
  synced: () => void;
}
