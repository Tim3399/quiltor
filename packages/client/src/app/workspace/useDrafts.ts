import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isDocumentV1, isSameDocumentV1, quiltorClient } from "../../platform";
import { useLatest } from "../../shared/hooks/useLatest";
import {
  type DocumentFamily,
  type DraftHolder,
  type DraftSlot,
  type FoundDraft,
  hasOtherDrafts,
  isExpired,
  keepPageDraft,
  listDrafts,
  markSeen,
  pageDraftKey,
  removeFoundDraft,
  removeStoredDraft,
  removeWorldDrafts,
  rewriteDraft,
  type SaveMark,
  storeIsOpen,
  withSaveMark,
} from "./draftStore";
import { holdPage, newPageId, openPages, whenClosed } from "./openPages";
import { keepsDraft, type UnsavedCause } from "./useAutosave";

/** Drafts of unsaved work: when they are kept, offered and let go of (T-427). */

/** Beyond this size, and where it does not fit, keeping costs time that typing would feel. */
const SLOW_CHARACTERS = 2_500_000;
const SLOW_EVERY_MS = 5000;

/** What became of the newest try to keep a family's unsaved value. */
export type DraftState = "kept" | "no-space" | "not-kept";

export interface DraftOffer {
  found: FoundDraft;
  /** This version cannot send it: it holds a refused value, or another version wrote it. */
  unreadable: boolean;
  /** Past its lifetime: closing the offer deletes it (T-528). */
  expired: boolean;
}

export interface ServerVersions {
  get(family: DocumentFamily): unknown;
  set(family: DocumentFamily, value: unknown): void;
}

/**
 * What a text goes on from: the version below it, and the last save it contains. Both are taken
 * at one moment and stay together -- a mark of another line of work, or of a later moment, would
 * make the server store the text over one it does not contain (F-427-7).
 */
interface Ground {
  baseRevision: number | undefined;
  mark: SaveMark | undefined;
}

interface SentSave {
  /** Of the text that was sent; undefined for a decision about a conflict. */
  ground: Ground | undefined;
  decision: boolean;
  underway: boolean;
}

/** A ground, and whether the save that did not get through was the author's decision. */
type Origin = Ground & { decision: boolean };

const LEAVING: UnsavedCause = { kind: "leaving" };

interface Gateway {
  revision(): number | undefined;
  saveMark(): SaveMark | undefined;
}

function gateway(family: DocumentFamily): Gateway {
  const { application } = quiltorClient;
  return family === "manuscript"
    ? application.manuscript
    : family === "figures"
      ? application.storyWorld
      : application.storyboards;
}

/** Where the text on the page stands right now. */
function groundOf(family: DocumentFamily): Ground {
  const of = gateway(family);
  return { baseRevision: of.revision(), mark: of.saveMark() };
}

const UNKNOWN: Ground = { baseRevision: undefined, mark: undefined };

const sameText = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * What the last look for drafts found, on the document element, for the diagnosis of an offer
 * that does not come (D-CI-47914924309-a). Ids and states only, never a text.
 */
function noteLook(note: Record<string, string>): void {
  const data = globalThis.document?.documentElement?.dataset;
  if (!data) return;
  for (const [name, value] of Object.entries(note)) data[name] = value;
  data.draftAt = String(Math.round(performance.now()));
}

export function useDrafts({
  holder,
  worldId,
  worldTitle,
  appVersion,
  ready,
  isHeld,
  unsaved,
  serverVersion,
  onConfirmed,
  keeps = true,
}: {
  /** Null while the server has not said whose work this is: nothing is kept or offered. */
  holder: DraftHolder | null;
  worldId: string | undefined;
  worldTitle: string | undefined;
  appVersion: string;
  /** The documents of `worldId` are loaded and no decision about them is open. */
  ready: boolean;
  /** A newer version of the family waits for the author's decision. */
  isHeld: (family: DocumentFamily) => boolean;
  /** Families with unsaved work of this very page. */
  unsaved: Record<DocumentFamily, boolean>;
  /** The version of each family the server confirmed last, as this page holds it. */
  serverVersion: ServerVersions;
  onConfirmed: () => void;
  /**
   * Whether this device keeps what is put down beyond this window. The desktop app says no on
   * another port or with a disposable folder (T-458): nothing is kept there, so the author is
   * told to keep the window open instead of being told a draft stays.
   */
  keeps?: boolean;
}) {
  const [page] = useState(newPageId);
  const liveRef = useLatest({
    holder,
    worldId,
    worldTitle,
    appVersion,
    isHeld,
    onConfirmed,
    keeps,
  });
  // Null until asked: then every other page counts as open, so that nothing of it is removed.
  const openRef = useRef<ReadonlySet<string> | null>(null);
  const isAlive = useCallback(
    (other: string) => other === page || (openRef.current?.has(other) ?? true),
    [page],
  );
  const sent = useRef<Partial<Record<DocumentFamily, SentSave | undefined>>>({});
  // Drafts of earlier pages that this page goes on with: they go once their text is saved.
  const [continued] = useState(() => new Map<string, FoundDraft>());
  const [states, setStates] = useState<Partial<Record<DocumentFamily, DraftState>>>({});
  // Only while this page has unsaved work put down: a held lock keeps a page out of the
  // back/forward cache in Firefox, and an example preview would be discarded on leaving (T-430).
  const [putDown] = useState(() => new Set<DocumentFamily>());
  const holdRef = useRef<(() => void) | undefined>(undefined);
  const letGo = useCallback(() => {
    holdRef.current?.();
    holdRef.current = undefined;
  }, []);
  useEffect(() => letGo, [letGo]);
  // A page that is left lets go of its lock itself, at once (T-484): the browser may hold the
  // document of a reloaded page for seconds, and until then the new page could not offer its
  // draft. A switch to another tab is no leaving: the page stays open, and so does its lock.
  // The autosave puts the draft down on leaving; `goneRef` keeps that from asking for the lock
  // again. This listener is a capturing one: on the window as target, Chromium 89+, Safari and
  // Firefox 116+ run it before the other pagehide listeners, wherever they were added; Firefox
  // 114/115 keep the order of adding, and this one is added before the autosave's. The page also
  // stops waiting for other pages' locks
  // (a waiting request may keep it out of the back/forward cache, F-484-2). Back from that
  // cache, it holds its lock again if it still has work put down, and looks for drafts anew.
  const goneRef = useRef(false);
  const waitStop = useRef<AbortController | null>(null);
  const [shown, setShown] = useState(0);
  useEffect(() => {
    const leave = () => {
      goneRef.current = true;
      letGo();
      waitStop.current?.abort();
    };
    const back = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      goneRef.current = false;
      if (putDown.size > 0) holdRef.current ??= holdPage(page);
      setShown((count) => count + 1);
    };
    window.addEventListener("pagehide", leave, { capture: true });
    window.addEventListener("pageshow", back);
    return () => {
      window.removeEventListener("pagehide", leave, { capture: true });
      window.removeEventListener("pageshow", back);
    };
  }, [letGo, page, putDown]);
  const [decisions, setDecisions] = useState(0);
  const [postponed, setPostponed] = useState<readonly string[]>([]);
  // The session was ended and the page left; the author stayed. Nothing is sent any more, and
  // everything typed goes into the draft (D-359).
  const leftRef = useRef(false);

  const pace = useRef<
    Partial<
      Record<
        DocumentFamily,
        { at: number; slow: boolean; timer?: number; waiting?: { value: unknown; from: Origin } }
      >
    >
  >({});

  const slotOf = useCallback(
    (family: DocumentFamily) => {
      const { holder, worldId } = liveRef.current;
      return holder && worldId ? { holder, worldId, family, page } : null;
    },
    [page],
  );

  const setState = useCallback((family: DocumentFamily, state: DraftState | undefined) => {
    setStates((current) => (current[family] === state ? current : { ...current, [family]: state }));
  }, []);

  /** What the value of this very moment goes on from (plan 2.6a). */
  const origin = useCallback((family: DocumentFamily, cause: UnsavedCause): Origin => {
    const last = sent.current[family];
    const put = last && (cause.kind === "failed" || last.underway) ? last : undefined;
    if (put) return { ...(put.ground ?? UNKNOWN), decision: put.decision };
    if (liveRef.current.isHeld(family)) return { ...UNKNOWN, decision: false };
    return { ...groundOf(family), decision: false };
  }, []);

  /** Keeps the value now, with what it goes on from since it was reported. */
  const keepNow = useCallback(
    (family: DocumentFamily, value: unknown, from: Origin): boolean => {
      const slot = slotOf(family);
      if (!slot || !liveRef.current.keeps) {
        setState(family, "not-kept");
        return false;
      }
      const { baseRevision, mark, decision } = from;
      // The offered draft, or this page's own, holds this very text with the version it was
      // really written on. Only where it still lies there: another tab may have removed it.
      if ((decision || liveRef.current.isHeld(family)) && alreadyHeld(slot, value)) {
        setState(family, "kept");
        return true;
      }
      // Asked for before the draft lies there for another page to find (F-427-9).
      putDown.add(family);
      if (!goneRef.current) holdRef.current ??= holdPage(page);
      const started = Date.now();
      let characters = 0;
      const kept = keepPageDraft(
        slot,
        {
          value,
          baseRevision,
          ...(mark ? { saves: withSaveMark(undefined, mark) } : {}),
          worldTitle: liveRef.current.worldTitle,
          ...(liveRef.current.appVersion ? { appVersion: liveRef.current.appVersion } : {}),
        },
        {
          isAlive,
          loaded: serverVersion.get(family),
          measured: (length) => {
            characters = length;
          },
        },
      );
      clearTimeout(pace.current[family]?.timer);
      pace.current[family] = { at: started, slow: !kept || characters > SLOW_CHARACTERS };
      setState(family, kept ? "kept" : storeIsOpen() ? "no-space" : "not-kept");
      // Who is open now decides what may make room at the next try.
      if (!kept)
        void openPages().then((open) => {
          openRef.current = open;
        });
      return kept;

      function alreadyHeld(own: DraftSlot, text: unknown) {
        return listDrafts(own.holder).some(
          (found) =>
            (found.key === pageDraftKey(own) || continued.has(found.key)) &&
            found.worldId === own.worldId &&
            found.family === own.family &&
            sameText(found.draft.value, text),
        );
      }
    },
    [continued, isAlive, page, putDown, serverVersion, setState, slotOf],
  );

  /** Keeps the value, or the newest one a little later where that costs too much time. */
  const keep = useCallback(
    (family: DocumentFamily, value: unknown, cause: UnsavedCause): void => {
      if (cause.kind === "failed" && !keepsDraft(cause.reason) && !leftRef.current) return;
      const paced = pace.current[family];
      const wait = paced?.slow ? paced.at + SLOW_EVERY_MS - Date.now() : 0;
      if (cause.kind === "leaving" || wait <= 0) {
        keepNow(family, value, origin(family, cause));
        return;
      }
      if (!paced) return;
      const { worldId } = liveRef.current;
      paced.waiting = { value, from: origin(family, cause) };
      paced.timer ??= window.setTimeout(() => {
        paced.timer = undefined;
        if (paced.waiting && pace.current[family] === paced && liveRef.current.worldId === worldId)
          keepNow(family, paced.waiting.value, paced.waiting.from);
      }, wait);
    },
    [keepNow, origin],
  );

  const forgetContinued = useCallback(
    (family: DocumentFamily) => {
      for (const [key, found] of continued) {
        if (found.family !== family || found.worldId !== liveRef.current.worldId) continue;
        removeFoundDraft(found);
        continued.delete(key);
      }
    },
    [continued],
  );

  /** The unsaved work of this page is saved, or given up for the server's version. */
  const release = useCallback(
    (family: DocumentFamily, value?: unknown) => {
      clearTimeout(pace.current[family]?.timer);
      pace.current[family] = undefined;
      if (value !== undefined) serverVersion.set(family, value);
      const slot = slotOf(family);
      if (slot) removeStoredDraft(pageDraftKey(slot));
      putDown.delete(family);
      if (putDown.size === 0) letGo();
      // Only what this page goes on with. A draft from an earlier visit stays until the author
      // decides about it, and so does one whose taking over was never answered (F-428-1).
      forgetContinued(family);
      setState(family, undefined);
    },
    [forgetContinued, letGo, putDown, serverVersion, setState, slotOf],
  );

  const confirmed = useCallback(
    (family: DocumentFamily, value: unknown) => {
      release(family, value);
      liveRef.current.onConfirmed();
    },
    [release],
  );
  const options = useMemo(
    () => ({
      manuscript: {
        onUnsaved: (value: unknown, cause: UnsavedCause) => keep("manuscript", value, cause),
        onSaved: (value: unknown) => confirmed("manuscript", value),
      },
      figures: {
        onUnsaved: (value: unknown, cause: UnsavedCause) => keep("figures", value, cause),
        onSaved: (value: unknown) => confirmed("figures", value),
      },
      storyboards: {
        onUnsaved: (value: unknown, cause: UnsavedCause) => keep("storyboards", value, cause),
        onSaved: (value: unknown) => confirmed("storyboards", value),
      },
    }),
    [confirmed, keep],
  );

  /** A save begins; nothing of it has been sent yet. */
  const begin = useCallback((family: DocumentFamily) => {
    sent.current[family] = undefined;
  }, []);
  /** Sends a save, remembering what it expected: a newer version may load before it fails. */
  const send = useCallback(
    <R>(family: DocumentFamily, run: () => Promise<R>, decision = false): Promise<R> => {
      const put: SentSave = { ground: undefined, decision, underway: true };
      sent.current[family] = put;
      const answer = run();
      // Sent by now and not answered yet: the mark is this save's, the revision what it expects.
      if (!decision) put.ground = groundOf(family);
      return answer.finally(() => {
        put.underway = false;
      });
    },
    [],
  );

  const loaded = useCallback(
    (family: DocumentFamily, value: unknown) => {
      serverVersion.set(family, value);
    },
    [serverVersion],
  );

  // -- The offer -----------------------------------------------------------------------------

  const [offer, setOffer] = useState<DraftOffer | null>(null);
  const holderKey = holder ? (holder.kind === "local" ? "local" : `user:${holder.sub}`) : "";
  // biome-ignore lint/correctness/useExhaustiveDependencies: `decisions` re-reads the device's store after a decision; the holder is compared by value.
  useEffect(() => {
    let current = true;
    const stop = new AbortController();
    waitStop.current = stop;
    const look = async () => {
      const open = await openPages();
      if (!current) return;
      openRef.current = open;
      noteLook({
        draftPage: page,
        draftReady: String(ready),
        draftUnsaved: Object.entries(unsaved)
          .filter(([, value]) => value)
          .map(([family]) => family)
          .join(","),
        draftOpen: [...open].join(","),
        draftLook: "looking",
      });
      // Other pages whose drafts wait until they are closed; never this one.
      const waitFor = new Set<string>();
      if (!holder || !worldId || !ready) {
        noteLook({ draftLook: `not-ready holder=${Boolean(holder)} world=${Boolean(worldId)}` });
        setOffer(null);
        return;
      }
      // An expired draft is offered as well, one last time (T-528): it goes once it is answered.
      const seen: string[] = [];
      for (const found of listDrafts(holder)) {
        if (found.worldId !== worldId) continue;
        if (isAlive(found.page)) {
          seen.push(`${found.page === page ? "own" : "open"}:${found.page}`);
          if (found.page !== page) waitFor.add(found.page);
          continue;
        }
        // Unsaved work of this very page comes first.
        if (unsaved[found.family] || postponed.includes(found.key) || continued.has(found.key)) {
          seen.push(`skipped:${found.page}`);
          continue;
        }
        const server = serverVersion.get(found.family);
        // Only its answer was lost: the server has this text.
        if (isSameDocumentV1(found.family, found.draft.value, server)) {
          seen.push(`same-as-server:${found.page}`);
          removeFoundDraft(found);
          continue;
        }
        noteLook({ draftLook: `offered:${found.page}` });
        setOffer({
          found,
          unreadable: !isDocumentV1(found.family, found.draft.value),
          expired: isExpired(found),
        });
        return;
      }
      noteLook({ draftLook: `none ${seen.join(" ")} waiting=${[...waitFor].join(",")}` });
      setOffer(null);
      // A page that was just reloaded may be let go of by the browser long after this one is
      // there (T-484): look again when the first of them is closed, however late that is.
      if (waitFor.size === 0) return;
      try {
        await Promise.race([...waitFor].map((other) => whenClosed(other, stop.signal)));
      } catch (error) {
        if (current) noteLook({ draftLook: `wait-ended ${String(error).slice(0, 80)}` });
        return; // aborted with this effect or on leaving, or refused: nothing to look at
      }
      if (current) void look();
    };
    void look();
    return () => {
      current = false;
      stop.abort();
    };
  }, [
    holderKey,
    worldId,
    ready,
    postponed,
    decisions,
    unsaved.manuscript,
    unsaved.figures,
    unsaved.storyboards,
    isAlive,
    continued,
    serverVersion,
    page,
    shown,
  ]);

  const decided = useCallback(() => {
    setOffer(null);
    setDecisions((count) => count + 1);
  }, []);
  /**
   * Closing the offer decides nothing; it returns at the next visit. An expired draft was offered
   * one last time: closing answers it, and it goes (T-528) -- unless its taking over is still
   * under way (`answered` false), which may yet fail and must not cost the text. Expired is what
   * the offer said when it came, not what the clock says now: the offer told the author so
   * (F-528-2).
   */
  const postpone = useCallback(
    ({ found, expired }: DraftOffer, answered = true) => {
      if (answered && expired) {
        removeFoundDraft(found);
        decided();
        return;
      }
      setOffer(null);
      setPostponed((current) => [...current, found.key]);
    },
    [decided],
  );
  /** The offer is on the screen: from now on the draft counts as offered (T-528). */
  const offered = useCallback(
    (found: FoundDraft) => markSeen(found.holder, [found.key], page, "offer"),
    [page],
  );
  /** A newer state was loaded into the page: that is such a visit (T-447). */
  const offerAgain = useCallback(() => setPostponed([]), []);
  const discard = useCallback(
    (found: FoundDraft) => {
      removeFoundDraft(found);
      decided();
    },
    [decided],
  );
  /** The draft stands as this page's unsaved version until the author has decided. */
  const goOnWith = useCallback(
    (found: FoundDraft) => {
      continued.set(found.key, found);
      setOffer(null);
    },
    [continued],
  );
  /**
   * The save that takes the draft over has been sent: its mark goes into the draft, in the same
   * step, so that a lost answer is no conflict after the next reload (plan 2.6b).
   */
  const takenOver = useCallback((found: FoundDraft, mark: SaveMark) => {
    const saves = withSaveMark(found.draft.saves, mark);
    rewriteDraft(found, saves);
    // Taken over once more from the same offer, it names this save as well.
    setOffer((current) =>
      current?.found.key === found.key
        ? { ...current, found: { ...found, draft: { ...found.draft, saves } } }
        : current,
    );
  }, []);

  // -- Leaving -------------------------------------------------------------------------------

  /**
   * Puts down every unsaved family before anything is forgotten (T-425). The keys that are to
   * stay, or null where the device refused one: then nothing may be forgotten.
   */
  const keepForLeaving = useCallback(
    (values: readonly (readonly [DocumentFamily, unknown])[]): string[] | null => {
      leftRef.current = true;
      const keys: string[] = [];
      for (const [family, value] of values) {
        const slot = slotOf(family);
        if (!slot || !keepNow(family, value, origin(family, LEAVING))) return null;
        // Where it was no longer written, another draft holds this text; that one stays.
        const holding = listDrafts(slot.holder).filter(
          (found) =>
            found.worldId === slot.worldId &&
            found.family === family &&
            sameText(found.draft.value, value),
        );
        const own = holding.find((found) => found.key === pageDraftKey(slot)) ?? holding[0];
        if (!own) return null;
        keys.push(own.key);
        continued.set(own.key, own);
      }
      return keys;
    },
    [continued, keepNow, origin, slotOf],
  );

  const forgetWorld = useCallback((id: string) => {
    if (liveRef.current.holder) removeWorldDrafts(liveRef.current.holder, id);
  }, []);

  /** Tries again at once, after the author or another tab has made room. True if all is kept. */
  const retry = useCallback(
    (values: readonly (readonly [DocumentFamily, unknown])[]): boolean => {
      const kept = values.map(([family, value]) => keepNow(family, value, origin(family, LEAVING)));
      setDecisions((count) => count + 1);
      return kept.every(Boolean);
    },
    [keepNow, origin],
  );
  // Only while it matters: there is no room, and older drafts may be what takes it up.
  const full = Object.values(states).includes("no-space");
  // biome-ignore lint/correctness/useExhaustiveDependencies: `decisions` re-reads the device's store; the holder is compared by value.
  const othersKept = useMemo(
    () => full && holder !== null && hasOtherDrafts(holder, page),
    [full, holderKey, page, decisions],
  );

  return {
    options,
    begin,
    send,
    loaded,
    release,
    states,
    offer,
    postpone,
    offered,
    offerAgain,
    discard,
    decided,
    goOnWith,
    takenOver,
    keepForLeaving,
    forgetWorld,
    retry,
    othersKept,
    page,
  };
}
