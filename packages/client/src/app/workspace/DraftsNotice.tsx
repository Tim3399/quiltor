import { useEffect, useMemo, useRef, useState } from "react";
import { Alert, Button } from "../../design";
import { useI18n } from "../../i18n";
import type { WorldInfo } from "../../modules/story-world";
import { quiltorClient } from "../../platform";
import { DraftListDialog } from "./DraftListDialog";
import {
  DRAFT_LIFETIME_MS,
  type DraftHolder,
  type FoundDraft,
  listDrafts,
  markSeen,
  readSeen,
  removeSeenDraftsOfGoneWorlds,
} from "./draftStore";
import { canTellOpenPages, holdPage, openPages } from "./openPages";
import { whenVisible } from "./whenVisible";

/** How long before a draft goes the start page names it, for a world that is still there. */
const WARN_BEFORE_MS = 7 * 24 * 60 * 60 * 1000;

/** The words for drafts of gone worlds, with a deletion day and without one (D-T-528-9). */
const GONE_WORDS = {
  dated: {
    one: "draftsWithoutWorldOne",
    many: "draftsWithoutWorldMany",
    listOne: "draftsWithoutWorldListOne",
    listMany: "draftsWithoutWorldListMany",
    listSome: "draftsSomeWithoutWorldList",
  },
  undated: {
    one: "draftsWithoutWorldOneNoDate",
    many: "draftsWithoutWorldManyNoDate",
    listOne: "draftsWithoutWorldListOneNoDate",
    listMany: "draftsWithoutWorldListManyNoDate",
    listSome: "draftsSomeWithoutWorldListNoDate",
  },
} as const;

/** Where a draft's world is, as far as the server has said. */
type Place = "listed" | "trash" | "gone";

interface Shown {
  found: FoundDraft;
  place: Place;
}

/**
 * Finds out where the worlds of this holder's drafts are (T-528): the world list says "listed",
 * the trash says "trash", and for a world in neither the server is asked about that very world.
 * Only its answer "not found" means gone; any other answer, or none, says nothing, and so does a
 * trash that could not be read. Drafts of pages still open are not looked at.
 *
 * Expired drafts of a gone world that this notice showed in an earlier visit go now (D-650):
 * after the server has answered, the marks are read first and the open pages asked again, so a
 * tab whose notice marked a draft meanwhile is seen open (F-528-4). A browser that cannot say
 * which pages are open deletes nothing (F-528-5).
 */
async function look(
  holder: DraftHolder,
  page: string,
  worlds: readonly WorldInfo[],
): Promise<Shown[]> {
  const open = await openPages();
  const isAlive = (other: string) => other === page || open.has(other);
  const closed = () => listDrafts(holder).filter((found) => !isAlive(found.page));
  const listed = new Map(worlds.map((world) => [world.id, world]));
  const elsewhere = [...new Set(closed().map(({ worldId }) => worldId))].filter(
    (id) => !listed.has(id),
  );
  const places = new Map<string, Place>();
  if (elsewhere.length > 0) {
    // Without the trash a world there would look gone, so without it nothing is said.
    const trash = await quiltorClient.application.worlds.listTrash().then(
      (result) => new Set(result.worlds.map(({ id }) => id)),
      () => null,
    );
    if (trash) {
      await Promise.all(
        elsewhere.map(async (id) => {
          if (trash.has(id)) places.set(id, "trash");
          else if ((await quiltorClient.application.worlds.lookUp(id)) === "gone")
            places.set(id, "gone");
        }),
      );
    }
  }
  const gone = new Set([...places].filter(([, place]) => place === "gone").map(([id]) => id));
  if (gone.size > 0 && canTellOpenPages()) {
    const marks = readSeen(holder);
    const openNow = await openPages();
    removeSeenDraftsOfGoneWorlds(
      holder,
      gone,
      page,
      (other) => other === page || openNow.has(other),
      Date.now(),
      marks,
    );
  }
  const now = Date.now();
  const shown: Shown[] = [];
  for (const found of closed()) {
    const world = listed.get(found.worldId);
    // Damaged or held: the start page says that already; a draft waits until it is readable.
    if (world && !world.damaged && !world.held) places.set(found.worldId, "listed");
    const place = places.get(found.worldId);
    if (!place) continue;
    const soon = found.draft.savedAt + DRAFT_LIFETIME_MS - WARN_BEFORE_MS <= now;
    if (place === "gone" || soon) shown.push({ found, place });
  }
  return shown;
}

/**
 * On the start page: unsaved text that lies in this browser and will not stay (T-528, D-650).
 * Drafts of worlds that are gone, at any age; drafts of worlds in the list or the trash in the
 * last seven days before they go. The author can look at them and download or delete them.
 */
export function DraftsNotice({
  holder,
  page,
  worlds,
}: {
  holder: DraftHolder;
  page: string;
  worlds: readonly WorldInfo[];
}) {
  const { t, locale } = useI18n();
  const [shown, setShown] = useState<Shown[]>([]);
  // When it was looked: the day named and whether a draft is past its lifetime are of that moment.
  const [lookedAt, setLookedAt] = useState(0);
  const [open, setOpen] = useState(false);
  const [round, setRound] = useState(0);
  const holderKey = holder.kind === "local" ? "local" : `user:${holder.sub}`;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the holder is compared by value; `round` looks again after a deletion.
  useEffect(() => {
    let current = true;
    void look(holder, page, worlds).then(
      (found) => {
        if (!current) return;
        setShown(found);
        setLookedAt(Date.now());
      },
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [holderKey, page, worlds, round]);
  // A page put into the back-forward cache lets its lock go in the event itself; shown again,
  // it asks for the lock anew, even when both events came in one task, and looks again if it
  // was in the cache (F-528-6, F-528-8).
  const [away, setAway] = useState(false);
  const [back, setBack] = useState(0);
  const releaseRef = useRef<() => void>(() => undefined);
  useEffect(() => {
    const hide = () => {
      releaseRef.current();
      setAway(true);
    };
    const show = (event: PageTransitionEvent) => {
      setAway(false);
      setBack((value) => value + 1);
      if (event.persisted) setRound((value) => value + 1);
    };
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", show);
    return () => {
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", show);
    };
  }, []);
  const keys = shown.map(({ found }) => found.key).join("\n");
  // While it names drafts, this page counts as open: another tab must not take them for drafts
  // a closed visit has shown (F-528-1). The lock comes first, the mark after it (F-528-4).
  // biome-ignore lint/correctness/useExhaustiveDependencies: `keys` stands for `shown`.
  useEffect(() => {
    if (shown.length === 0 || away) return;
    let stopMarking: () => void = () => undefined;
    let held = false;
    const mark = () => {
      if (held) return;
      held = true;
      stopMarking = whenVisible(() =>
        markSeen(
          holder,
          shown.map(({ found }) => found.key),
          page,
          "notice",
        ),
      );
    };
    const release = holdPage(page, mark);
    releaseRef.current = release;
    // Without the lock API nothing is deleted, so the mark may come at once; a lock of this page
    // held already (its own drafts) counts as well.
    if (!canTellOpenPages()) mark();
    else void openPages().then((open) => open.has(page) && mark());
    return () => {
      held = true;
      release();
      stopMarking();
    };
  }, [keys, holderKey, page, away, back]);
  const ids = useMemo(() => new Set(shown.map(({ found }) => found.worldId)), [shown]);
  if (shown.length === 0) return null;

  // Without the lock API a draft of a gone world is never deleted from here: no day is named
  // for it, and the day of the others comes from drafts whose world is there (D-T-528-9).
  const dated = canTellOpenPages();
  const words = GONE_WORDS[dated ? "dated" : "undated"];
  const counted = dated ? shown : shown.filter(({ place }) => place !== "gone");
  const oldest = Math.min(
    ...(counted.length > 0 ? counted : shown).map(({ found }) => found.draft.savedAt),
  );
  const ends = oldest + DRAFT_LIFETIME_MS;
  // The day the oldest draft reaches its end, also when that has passed (T-528).
  const date = new Date(ends).toLocaleDateString(locale, {
    dateStyle: "long",
  });
  const count = (place: Place) => shown.filter((item) => item.place === place).length;
  const [first] = shown;
  const text =
    count("gone") === shown.length
      ? shown.length === 1
        ? t(words.one, { date })
        : t(words.many, { n: shown.length, date })
      : shown.length === 1
        ? t(
            first.place === "trash"
              ? "draftExpiringTrashed"
              : ends < lookedAt
                ? "draftExpired"
                : "draftExpiring",
            { world: first.found.draft.worldTitle ?? "", date },
          )
        : [
            t("draftsExpiring", { n: shown.length, date }),
            count("trash") > 0 ? t("draftsExpiringTrashed") : "",
            count("gone") > 0 ? t("draftsExpiringGone") : "",
          ]
            .filter(Boolean)
            .join(" ");
  return (
    <>
      <Alert
        className="world-trash-undo"
        tone="warning"
        role="status"
        title={t("draftsWithoutWorldTitle")}
        action={<Button onClick={() => setOpen(true)}>{t("draftNoSpaceManage")}</Button>}
      >
        {text}
      </Alert>
      {open && (
        <DraftListDialog
          holder={holder}
          page={page}
          worlds={worlds}
          freed={false}
          only={ids}
          // The list's own words where no world is missing: "not there" would be wrong. Where
          // some are missing, space is not the matter and their drafts will not be offered
          // again (T-528).
          body={
            count("gone") === shown.length
              ? t(shown.length === 1 ? words.listOne : words.listMany, { date })
              : count("gone") > 0
                ? t(words.listSome, { date })
                : undefined
          }
          onDeleted={() => setRound((count) => count + 1)}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}
