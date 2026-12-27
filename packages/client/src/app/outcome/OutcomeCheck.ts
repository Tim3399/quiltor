import {
  ApplicationGatewayError,
  type CloudSyncStatus,
  isOutcomeUnknown,
  type OutcomeAttempt,
  type StoredRevisions,
} from "../../platform";
import { DOCUMENT_FAMILIES } from "../workspace/documentFamilies";

/** When the stored state is looked at after the attempt; after that every minute. */
const AFTER_MS = [0, 3_000, 8_000, 20_000, 60_000];
const THEN_EVERY_MS = 60_000;
const UNTIL_MS = 10 * 60_000;
/** Between an answer and the next question, whoever asks. */
const GAP_MS = 5_000;
const SYNC_GAP_MS = 15_000;

export interface OutcomeState {
  attempt: OutcomeAttempt;
  /** Whether the attempt was confirmed. Once it is known, only a changed state is worth a word. */
  unclear: boolean;
  /** The last comparison that counted. */
  checkedAt: number | null;
  /** The last look at the stored state failed. */
  failed: boolean;
  /** This server cannot say what is stored; asking again is no use (F-447-7). */
  unsupported: boolean;
  /** The families found stored in another version than the page's, with both revisions then. */
  found: Partial<Record<keyof StoredRevisions, { stored: number; own: number }>>;
  /** The message was closed over this finding; a new one shows it again. */
  closedOver: string | null;
  syncStatus: CloudSyncStatus | null;
}

export interface OutcomeSource {
  stored: () => Promise<StoredRevisions>;
  own: () => StoredRevisions;
  /** A save of this page is out: what is stored may be its own doing. */
  saving: () => boolean;
  syncStatus: () => Promise<CloudSyncStatus>;
}

/** What of the last finding still holds: a family saved or loaded since is not the one compared. */
function findingOf(state: OutcomeState, own: StoredRevisions): string {
  return DOCUMENT_FAMILIES.filter((family) => state.found[family]?.own === own[family])
    .map((family) => `${family}:${state.found[family]?.stored}`)
    .join(",");
}

export type OutcomeView = "unclear" | "changed" | "changed-unsaved";

/** What there is to say now (plan 3.2). Derived every time, never a final answer. */
export function outcomeView(
  state: OutcomeState,
  own: StoredRevisions,
  unsaved: boolean,
): OutcomeView | null {
  const finding = findingOf(state, own);
  if (state.closedOver === finding) return null;
  if (finding) return unsaved ? "changed-unsaved" : "changed";
  return state.unclear ? "unclear" : null;
}

/**
 * Looks at what is stored after a restore or sync whose answer was lost (T-447). It asks for
 * three numbers, one question at a time, and loads nothing. Neither a finding nor a load ends it:
 * the request may still be on its way to the server.
 */
export class OutcomeCheck {
  private state: OutcomeState | null = null;
  private readonly listeners = new Set<() => void>();
  private startedAt = 0;
  private step = 0;
  private planned: number | undefined;
  private wanted: number | undefined;
  private asking = false;
  private answeredAt = Number.NEGATIVE_INFINITY;
  private askingSync = false;
  private syncAskedAt = Number.NEGATIVE_INFINITY;

  constructor(private readonly source: OutcomeSource) {}

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  readonly current = () => this.state;

  /** The attempt failed. Says whether its outcome is unclear; a known failure may end a look. */
  readonly failed = (attempt: OutcomeAttempt, reason: unknown): boolean => {
    const unclear = isOutcomeUnknown(reason);
    const serverFailed =
      reason instanceof ApplicationGatewayError &&
      ((reason.status ?? 0) >= 500 || reason.code === "backup.restore_failed");
    if (!unclear) {
      const open = this.state?.unclear ? this.state.attempt : null;
      if (open) {
        // The same restore once more carries the same key (T-446): the server's answer to it
        // is the answer to both. Any other failure says nothing about the open attempt.
        const answered =
          attempt.kind === "restore" &&
          open.kind === "restore" &&
          open.target === attempt.target &&
          reason instanceof ApplicationGatewayError &&
          reason.code.startsWith("backup.");
        if (!answered) return false;
      } else if (!serverFailed) return false;
    }
    this.begin(attempt, unclear);
    return unclear;
  };

  /** Asks as soon as the gap allows; several wishes become one question. */
  readonly ask = () => {
    if (!this.state || this.state.unsupported || this.wanted !== undefined) return;
    this.wanted = window.setTimeout(
      this.askNow,
      Math.max(this.asking ? GAP_MS : 0, this.answeredAt + GAP_MS - Date.now()),
    );
  };

  private readonly askNow = () => {
    clearTimeout(this.wanted);
    this.wanted = undefined;
    // The question that is out is followed by another: it may have been asked too early.
    if (this.asking || Date.now() < this.answeredAt + GAP_MS) this.ask();
    else void this.look();
  };

  /** Focus, the page shown again, the network back: only while the look goes on. */
  readonly nudge = () => {
    if (this.planned !== undefined) this.ask();
  };

  readonly close = () => {
    if (this.state) this.set({ closedOver: findingOf(this.state, this.source.own()) });
  };

  /** The page shows the stored state: nothing to say, but a late attempt would still be found. */
  readonly loaded = () => {
    if (!this.state) return;
    if (this.planned === undefined) this.end();
    else this.set({ unclear: false, failed: false, found: {}, closedOver: null });
  };

  /**
   * A sync was confirmed. That answers an unclear one, but says nothing about the page: the sync
   * before may have replaced what is stored, and then this one had nothing left to do (F-447-8).
   */
  readonly synced = () => {
    if (this.state?.attempt.kind !== "sync" || !this.state.unclear) return;
    this.set({ unclear: false });
    this.ask();
  };

  readonly end = () => {
    clearTimeout(this.planned);
    clearTimeout(this.wanted);
    this.planned = undefined;
    this.wanted = undefined;
    if (!this.state) return;
    this.state = null;
    this.tell();
  };

  private begin(attempt: OutcomeAttempt, unclear: boolean) {
    const found = this.state?.found ?? {};
    this.end();
    this.startedAt = Date.now();
    this.step = 0;
    this.syncAskedAt = Number.NEGATIVE_INFINITY;
    this.state = {
      attempt,
      unclear,
      checkedAt: null,
      failed: false,
      unsupported: false,
      found,
      closedOver: null,
      syncStatus: null,
    };
    this.tell();
    this.plan();
  }

  private plan() {
    const at =
      AFTER_MS[this.step] ?? AFTER_MS[4] + (this.step - AFTER_MS.length + 1) * THEN_EVERY_MS;
    this.step += 1;
    if (at > UNTIL_MS) {
      this.planned = undefined;
      // Nothing was found and nothing is unclear: there is nothing left to show.
      if (this.state && !this.state.unclear && !findingOf(this.state, this.source.own()))
        this.end();
      return;
    }
    this.planned = window.setTimeout(
      () => {
        this.askNow();
        this.plan();
      },
      Math.max(0, this.startedAt + at - Date.now()),
    );
  }

  private async look() {
    const attempt = this.state?.attempt;
    if (!attempt) return;
    // A new attempt, the end, or another world make the answer one about something else.
    const stillAsked = () => this.state?.attempt === attempt;
    void this.lookAtSync(attempt, stillAsked);
    this.asking = true;
    const before = this.source.own();
    const savingBefore = this.source.saving();
    try {
      const stored = await this.source.stored();
      this.answeredAt = Date.now();
      if (!stillAsked()) return;
      const own = this.source.own();
      if (
        savingBefore ||
        this.source.saving() ||
        DOCUMENT_FAMILIES.some((family) => own[family] !== before[family])
      ) {
        // The page's own save may be in these numbers: they count for nothing.
        this.ask();
        return;
      }
      const found: OutcomeState["found"] = {};
      for (const family of DOCUMENT_FAMILIES)
        if (stored[family] !== own[family])
          found[family] = { stored: stored[family], own: own[family] };
      this.set({ found, failed: false, checkedAt: this.answeredAt });
      const state = this.state;
      // Closed over "nothing found yet" or an older finding: a new one is shown again.
      if (state?.closedOver && state.closedOver !== findingOf(state, own))
        this.set({ closedOver: findingOf(state, own) ? null : "" });
    } catch (reason) {
      this.answeredAt = Date.now();
      if (!stillAsked()) return;
      const unsupported =
        reason instanceof ApplicationGatewayError && reason.code === "route_not_found";
      if (unsupported) {
        clearTimeout(this.planned);
        clearTimeout(this.wanted);
        this.planned = undefined;
        this.wanted = undefined;
      }
      this.set({ failed: true, unsupported });
    } finally {
      this.asking = false;
    }
  }

  /** What the sync itself says. It waits for a sync that is still running, so it goes its own way. */
  private async lookAtSync(attempt: OutcomeAttempt, stillAsked: () => boolean) {
    if (attempt.kind !== "sync" || !this.state?.unclear || this.askingSync) return;
    if (Date.now() < this.syncAskedAt + SYNC_GAP_MS) return;
    this.askingSync = true;
    this.syncAskedAt = Date.now();
    try {
      const status = await this.source.syncStatus();
      // Confirmed meanwhile: this status may be from before that.
      if (!stillAsked() || !this.state?.unclear) return;
      // In a conflict an ordinary sync changes nothing, so it is over. Taking over one of the
      // versions begins in that very state: there it may still be waiting.
      const over =
        status.state === "synced" ||
        (attempt.action === "sync" && (status.state === "conflict" || status.state === "unlinked"));
      if (over) this.set({ unclear: false, syncStatus: status });
    } catch {
      // Stays unclear.
    } finally {
      this.askingSync = false;
    }
  }

  private set(change: Partial<OutcomeState>) {
    if (!this.state) return;
    this.state = { ...this.state, ...change };
    this.tell();
  }

  private tell() {
    for (const listener of this.listeners) listener();
  }
}
