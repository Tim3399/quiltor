import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import {
  ApplicationGatewayError,
  type OutcomeTracking,
  quiltorClient,
  type StoredRevisions,
} from "../../platform";
import { useLatest } from "../../shared/hooks/useLatest";
import type { DocumentFamily } from "../workspace/draftStore";
import { leaveField } from "./fields";
import { readStoredDocuments, type StoredDocuments } from "./loadStored";
import { OutcomeCheck, outcomeView } from "./OutcomeCheck";
import { OutcomeAnnouncement, OutcomeNotice, type OutcomeTrouble } from "./OutcomeNotice";

const FAMILIES = ["manuscript", "figures", "storyboards"] as const;

function ownRevisions(): StoredRevisions {
  const { manuscript, storyWorld, storyboards } = quiltorClient.application;
  return {
    manuscript: manuscript.revision() ?? 0,
    figures: storyWorld.revision() ?? 0,
    storyboards: storyboards.revision() ?? 0,
  };
}

/** Focus for an area that takes none of its own; a click into it must not focus it later. */
function focusOnce(area: HTMLElement) {
  if (area.tabIndex < 0 && !area.hasAttribute("tabindex")) {
    area.tabIndex = -1;
    area.addEventListener("blur", () => area.removeAttribute("tabindex"), { once: true });
  }
  area.focus({ preventScroll: true });
}

interface OutcomePage {
  /** The open world; another one, or none, ends the look. */
  worldId: string | undefined;
  unsaved: boolean;
  /** Kept from the first render on, so it must read a ref. */
  saving: () => boolean;
  saves: Record<DocumentFamily, { flush: () => Promise<void>; isDirty: () => boolean }>;
  /** What the page shows and what it belongs to; the same objects mean nothing changed. */
  shown: () => readonly unknown[];
  onConflict: (family: DocumentFamily) => void;
  /** Shows the documents in this very step. */
  adopt: (documents: StoredDocuments) => void;
}

/** Saves everything; names the family whose save met another version (a 409), if one did. */
async function saveAll(saves: OutcomePage["saves"]): Promise<DocumentFamily | "failed" | "saved"> {
  do {
    const results = await Promise.allSettled(FAMILIES.map((family) => saves[family].flush()));
    const conflict = results.findIndex(
      (result) =>
        result.status === "rejected" &&
        result.reason instanceof ApplicationGatewayError &&
        result.reason.category === "conflict",
    );
    if (conflict >= 0) return FAMILIES[conflict];
    // The save status says why; here it only means that nothing is loaded.
    if (results.some((result) => result.status === "rejected")) return "failed";
  } while (FAMILIES.some((family) => saves[family].isDirty()));
  return "saved";
}

/**
 * After a restore or sync without a confirmation: looks at what is stored, says what is known,
 * and loads the stored state when the author asks for it, never on its own (T-447, D-368).
 */
export function useOutcome(page: OutcomePage): OutcomeTracking {
  const pageRef = useLatest(page);
  const [check] = useState(
    () =>
      new OutcomeCheck({
        stored: () => quiltorClient.application.documents.storedRevisions(),
        own: ownRevisions,
        saving: page.saving,
        syncStatus: () => quiltorClient.application.synchronization.status(),
      }),
  );
  const state = useSyncExternalStore(check.subscribe, check.current);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [trouble, setTrouble] = useState<OutcomeTrouble | null>(null);
  const [loads, setLoads] = useState(0);
  const [loaded, setLoaded] = useState(false);

  const { worldId } = page;
  // biome-ignore lint/correctness/useExhaustiveDependencies: another world ends the look at this one.
  useEffect(() => () => check.end(), [check, worldId]);
  useEffect(() => {
    const shown = () => {
      if (document.visibilityState === "visible") check.nudge();
    };
    window.addEventListener("focus", check.nudge);
    window.addEventListener("online", check.nudge);
    document.addEventListener("visibilitychange", shown);
    return () => {
      window.removeEventListener("focus", check.nudge);
      window.removeEventListener("online", check.nudge);
      document.removeEventListener("visibilitychange", shown);
    };
  }, [check]);

  const view = state && outcomeView(state, ownRevisions(), page.unsaved);
  // What went wrong belongs to the button it was pressed on.
  const [troubleView, setTroubleView] = useState(view);
  if (troubleView !== view) {
    setTroubleView(view);
    setTrouble(null);
  }

  // The pressed button is gone: on to the work, not to the top of the page.
  const pressedIn = useRef<Element | null>(null);
  useEffect(() => {
    const pressed = pressedIn.current;
    if (!pressed || pressed.isConnected) return;
    pressedIn.current = null;
    if (document.activeElement && document.activeElement !== document.body) return;
    const dialog = document.querySelector<HTMLElement>("[role='dialog'][aria-modal='true']");
    const next = dialog ?? document.querySelector<HTMLElement>(".app-workspace");
    if (next) focusOnce(next);
  });

  const stopAt = useCallback((field: HTMLElement) => {
    field.focus();
    setTrouble("outcomeFieldUnfinished");
  }, []);

  const run = useCallback(
    async (load: boolean) => {
      if (busyRef.current) return;
      pressedIn.current = document.activeElement?.closest(".outcome-actions")
        ? document.activeElement
        : null;
      setTrouble(null);
      const unfinished = leaveField();
      if (unfinished) {
        stopAt(unfinished);
        return;
      }
      busyRef.current = true;
      setBusy(true);
      try {
        const saved = await saveAll(pageRef.current.saves);
        if (saved !== "saved") {
          if (saved !== "failed") pageRef.current.onConflict(saved);
          return;
        }
        if (!load) return;
        const shown = pageRef.current.shown();
        const documents = await readStoredDocuments().catch(() => null);
        // Somebody may have gone into a field while the documents were on their way.
        const entered = leaveField();
        const now = pageRef.current;
        const untouched =
          !now.saving() &&
          FAMILIES.every((family) => !now.saves[family].isDirty()) &&
          now.shown().every((value, index) => value === shown[index]);
        if (entered) {
          stopAt(entered);
          return;
        }
        if (!untouched) return;
        if (!documents) {
          setTrouble("outcomeLoadFailed");
          return;
        }
        // In one step: no key may land between the new revision and the new text.
        flushSync(() => {
          now.adopt(documents);
          check.loaded();
          setLoads((count) => count + 1);
          setLoaded(true);
        });
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    },
    [check, stopAt],
  );

  const failed = useCallback<OutcomeTracking["failed"]>(
    (attempt, reason) => {
      setLoaded(false);
      return check.failed(attempt, reason);
    },
    [check],
  );
  const notice = state && view && (
    <OutcomeNotice
      state={state}
      view={view}
      busy={busy}
      trouble={trouble}
      onCheck={check.ask}
      onLoad={() => void run(true)}
      onCompare={() => void run(false)}
      onClose={check.close}
    />
  );
  return {
    notice,
    announcement: state && <OutcomeAnnouncement loaded={loaded} />,
    unclear: state?.unclear ? state.attempt.kind : null,
    syncStatus: state?.syncStatus ?? null,
    loads,
    failed,
    succeeded: check.end,
  };
}
